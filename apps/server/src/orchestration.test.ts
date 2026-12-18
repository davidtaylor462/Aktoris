import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelRequest, ModelResponse, PolicyRule } from "@aktoris/core";
import { createSqliteDb, type Db } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { HashEmbedder, MemoryService } from "@aktoris/memory";
import { MockModelProvider, type ModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";

const usage = { tokensIn: 10, tokensOut: 5 };
const say = (text: string, cost = 0.01): ModelResponse => ({ text, toolCalls: [], usage, costUsd: cost });
const call = (name: string, args: Record<string, unknown>, cost = 0.01, id = `c-${name}`): ModelResponse => ({
  text: "",
  toolCalls: [{ id, name, args }],
  usage,
  costUsd: cost,
});
const agentSpec = (slug: string, over: Partial<AgentSpec> = {}): AgentSpec => ({
  slug,
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: `you are ${slug}`,
  allowedTools: [],
  ...over,
});
const rule = (r: Partial<PolicyRule> & Pick<PolicyRule, "id" | "action">): PolicyRule => ({ name: r.id, match: {}, ...r });

type Script = Array<ModelResponse | Error>;
function world(scripts: Record<string, Script>, opts: { maxDepth?: number; maxFanout?: number; providers?: Record<string, ModelProvider> } = {}) {
  const db = createSqliteDb(":memory:");
  const providers: Record<string, ModelProvider> = { ...opts.providers };
  for (const [slug, script] of Object.entries(scripts)) providers[slug] ??= new MockModelProvider(script);
  const writes: string[] = [];
  const tools = new ToolProxy({
    fs: new StaticToolProvider([
      {
        def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" },
        handler: async (a) => {
          writes.push(JSON.stringify(a));
          return { text: "written", isError: false };
        },
      },
    ]),
  });
  const memory = new MemoryService({ db, embedder: new HashEmbedder() });
  const mkExecutor = (database: Db = db) =>
    new RunExecutor({ db: database, provider: (s) => providers[s.slug] as ModelProvider, tools, memory, maxDepth: opts.maxDepth, maxFanout: opts.maxFanout });
  const start = async (spec: AgentSpec, input: string, extra: { threadId?: string; policy?: PolicyRule[] } = {}) => {
    if (extra.policy) await db.putPolicy("pol", extra.policy);
    const full = extra.policy ? { ...spec, policyId: "pol" } : spec;
    const id = await db.saveAgent(full);
    return db.createRun({ agentId: id, input, threadId: extra.threadId });
  };
  const register = (spec: AgentSpec) => db.saveAgent(spec);
  return { db, providers, writes, memory, mkExecutor, start, register, mock: (slug: string) => providers[slug] as MockModelProvider };
}

async function waitStatus(db: Db, runId: string, status: string) {
  for (let i = 0; i < 300; i++) {
    const r = await db.getRun(runId);
    if (r?.status === status) return r;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error(`run ${runId} never reached ${status} (is ${(await db.getRun(runId))?.status})`);
}

const lead = (over: Partial<AgentSpec> = {}) => agentSpec("lead", { allowedTools: ["aktoris.*"], ...over });

describe("handoff", () => {
  it("runs a sub-agent as a child run and returns its answer to the parent", async () => {
    const w = world({
      lead: [call("aktoris.handoff", { agent: "researcher", input: "find X" }), say("lead done")],
      researcher: [say("X is 42", 0.05)],
    });
    await w.register(agentSpec("researcher"));
    const run = await w.start(lead(), "go");
    const out = await w.mkExecutor().execute(run.id);

    expect(out.status).toBe("completed");
    expect(w.mock("lead").calls[1]!.messages.at(-1)).toMatchObject({ role: "tool", content: "X is 42" });
    const steps = await w.db.listSteps(run.id);
    expect(steps.map((s) => s.type)).toEqual(["llm_call", "handoff", "llm_call"]);
    const child = await w.db.findChildRun(run.id, `${run.id}:1:tool_call:0`);
    expect(child).toMatchObject({ parentRunId: run.id, status: "completed", output: { text: "X is 42" } });
    expect(w.mock("researcher").calls[0]!.messages[0]!.content).toBe("you are researcher");
    expect(w.mock("researcher").calls[0]!.messages[1]!.content).toBe("find X");
  });

  it("rolls the child's cost and tokens up into the parent", async () => {
    const w = world({ lead: [call("aktoris.handoff", { agent: "r", input: "i" }, 0.01), say("ok", 0.01)], r: [say("x", 0.05)] });
    await w.register(agentSpec("r"));
    const run = await w.start(lead(), "go");
    const out = await w.mkExecutor().execute(run.id);
    expect(out.costUsd).toBeCloseTo(0.07);
    expect(out.tokensIn).toBe(30);
  });

  it("makes the parent's budget account for child spend", async () => {
    const w = world({ lead: [call("aktoris.handoff", { agent: "r", input: "i" }, 0.01), say("never")], r: [say("x", 0.05)] });
    await w.register(agentSpec("r"));
    const run = await w.start(lead({ budget: { maxUsd: 0.05 } }), "go");
    const out = await w.mkExecutor().execute(run.id);
    expect(out.status).toBe("budget_exceeded");
    expect(w.mock("lead").calls).toHaveLength(1);
  });

  it("does not create a second child when resumed after a crash mid-handoff", async () => {
    const w = world({
      lead: [call("aktoris.handoff", { agent: "r", input: "i" }), say("lead done")],
      r: [say("answer")],
    });
    await w.register(agentSpec("r"));
    const run = await w.start(lead(), "go");
    let updates = 0;
    const dying = new Proxy(w.db, {
      get(t, p, rcv) {
        const v = Reflect.get(t, p, rcv);
        if (typeof v !== "function") return v;
        return (...a: unknown[]) => {
          // updateStep order: lead llm0 (#1), child llm (#2), lead handoff completion (#3) -> die here
          if (p === "updateStep" && ++updates === 3) throw new Error("SIMULATED_CRASH");
          return v.apply(t, a);
        };
      },
    });
    await expect(w.mkExecutor(dying).execute(run.id)).rejects.toThrow("SIMULATED_CRASH");
    expect(w.mock("r").calls).toHaveLength(1);

    const out = await w.mkExecutor().execute(run.id); // researcher's script has no second entry: a re-run would throw
    expect(out.status).toBe("completed");
    expect(w.mock("r").calls).toHaveLength(1);
    expect(w.mock("lead").calls).toHaveLength(2);
    expect(await w.db.listRunsByStatus(["completed"])).toHaveLength(2); // parent + exactly one child
  });

  it.each([
    ["an unknown agent", { agent: "ghost", input: "i" }, undefined, /unknown agent/i],
    ["an agent outside the handoffs allowlist", { agent: "r", input: "i" }, ["other"], /not in this agent's handoffs/i],
  ])("returns an error result for %s", async (_n, args, handoffs, msg) => {
    const w = world({ lead: [call("aktoris.handoff", args), say("recovered")], r: [] });
    await w.register(agentSpec("r"));
    const run = await w.start(lead({ handoffs }), "go");
    const out = await w.mkExecutor().execute(run.id);
    expect(out.status).toBe("completed");
    expect(w.mock("lead").calls[1]!.messages.at(-1)!.content).toMatch(msg);
  });

  it("stops runaway recursion at maxDepth", async () => {
    // "loop" hands off to itself forever; depth limit 2 must cut it off. One provider serves every depth, so
    // the script is consumed in call order: d0 hands off, d1 hands off, d2 tries (refused), then each answers.
    const handoff = (): ModelResponse => call("aktoris.handoff", { agent: "loop", input: "again" });
    const w = world({ loop: [handoff(), handoff(), handoff(), say("d2 done"), say("d1 done"), say("d0 done")] }, { maxDepth: 2 });
    const spec = agentSpec("loop", { allowedTools: ["aktoris.*"] });
    const run = await w.start(spec, "go");
    const out = await w.mkExecutor().execute(run.id);
    expect(out.status).toBe("completed");
    const all = await w.db.listRunsByStatus(["completed", "failed"]);
    expect(all).toHaveLength(3); // depths 0, 1, 2 — the depth-3 handoff was refused
    const deepest = w.mock("loop").calls.flatMap((c) => c.messages).filter((m) => m.role === "tool" && /depth/i.test(m.content));
    expect(deepest.length).toBeGreaterThan(0);
  });

  it("is subject to the policy gate like any tool", async () => {
    const w = world({ lead: [call("aktoris.handoff", { agent: "r", input: "i" }), say("ok")], r: [] });
    await w.register(agentSpec("r"));
    const run = await w.start(lead(), "go", { policy: [rule({ id: "no", action: "deny", match: { tool: "aktoris.handoff" } })] });
    await w.mkExecutor().execute(run.id);
    expect(w.mock("lead").calls[1]!.messages.at(-1)!.content).toMatch(/denied by policy/);
    expect(w.mock("r").calls).toHaveLength(0);
  });
});

describe("fan-out", () => {
  it("runs children in parallel and returns results in task order", async () => {
    let active = 0;
    let peak = 0;
    const slow = (text: string): ModelProvider => ({
      name: "slow",
      async complete(_req: ModelRequest) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return say(text);
      },
    });
    const w = world(
      { lead: [call("aktoris.fanout", { tasks: [{ agent: "a", input: "1" }, { agent: "b", input: "2" }, { agent: "c", input: "3" }] }), say("merged")] },
      { providers: { a: slow("A"), b: slow("B"), c: slow("C") } },
    );
    for (const s of ["a", "b", "c"]) await w.register(agentSpec(s));
    const run = await w.start(lead(), "go");
    const out = await w.mkExecutor().execute(run.id);
    expect(out.status).toBe("completed");
    expect(peak).toBe(3);
    const toolMsg = w.mock("lead").calls[1]!.messages.at(-1)!.content;
    expect(JSON.parse(toolMsg)).toEqual([
      { agent: "a", ok: true, text: "A" },
      { agent: "b", ok: true, text: "B" },
      { agent: "c", ok: true, text: "C" },
    ]);
  });

  it("isolates failures: one bad task does not fail the others", async () => {
    const w = world({ lead: [call("aktoris.fanout", { tasks: [{ agent: "a", input: "1" }, { agent: "ghost", input: "2" }] }), say("ok")], a: [say("A")] });
    await w.register(agentSpec("a"));
    const run = await w.start(lead(), "go");
    await w.mkExecutor().execute(run.id);
    const res = JSON.parse(w.mock("lead").calls[1]!.messages.at(-1)!.content) as Array<{ ok: boolean; text: string }>;
    expect(res.map((r) => r.ok)).toEqual([true, false]);
    expect(res[1]!.text).toMatch(/unknown agent/i);
  });

  it("rejects fan-out wider than maxFanout", async () => {
    const tasks = [1, 2, 3].map((i) => ({ agent: "a", input: String(i) }));
    const w = world({ lead: [call("aktoris.fanout", { tasks }), say("ok")], a: [] }, { maxFanout: 2 });
    await w.register(agentSpec("a"));
    const run = await w.start(lead(), "go");
    await w.mkExecutor().execute(run.id);
    expect(w.mock("lead").calls[1]!.messages.at(-1)!.content).toMatch(/at most 2/);
    expect(w.mock("a").calls).toHaveLength(0);
  });

  it("resumes without re-running children that already finished", async () => {
    const w = world({
      lead: [call("aktoris.fanout", { tasks: [{ agent: "a", input: "1" }, { agent: "b", input: "2" }] }), say("done")],
      a: [say("A")],
      b: [say("B")],
    });
    await w.register(agentSpec("a"));
    await w.register(agentSpec("b"));
    const run = await w.start(lead(), "go");
    let updates = 0;
    const dying = new Proxy(w.db, {
      get(t, p, rcv) {
        const v = Reflect.get(t, p, rcv);
        if (typeof v !== "function") return v;
        return (...x: unknown[]) => {
          if (p === "updateStep" && ++updates === 4) throw new Error("SIMULATED_CRASH"); // lead llm0, a, b, fan-out completion
          return v.apply(t, x);
        };
      },
    });
    await expect(w.mkExecutor(dying).execute(run.id)).rejects.toThrow("SIMULATED_CRASH");
    const out = await w.mkExecutor().execute(run.id);
    expect(out.status).toBe("completed");
    expect(w.mock("a").calls).toHaveLength(1);
    expect(w.mock("b").calls).toHaveLength(1);
  });
});

describe("approvals inside sub-agents", () => {
  it("pauses the parent while a child waits for approval and resumes it once approved", async () => {
    const w = world({
      lead: [call("aktoris.handoff", { agent: "ops", input: "write it" }), say("all finished")],
      ops: [call("fs.write", { p: "/x" }), say("child wrote")],
    });
    await w.register(agentSpec("ops", { allowedTools: ["fs.*"], policyId: "hold" }));
    await w.db.putPolicy("hold", [rule({ id: "h", action: "hold", match: { tool: "fs.write" } })]);
    const run = await w.start(lead(), "go");
    const ex = w.mkExecutor();

    const paused = await ex.execute(run.id);
    expect(paused.status).toBe("waiting_approval");
    const [approval] = await w.db.listApprovals("pending");
    expect(approval!.toolName).toBe("fs.write");
    expect(w.writes).toHaveLength(0);

    await ex.resolveApproval(approval!.id, "approved", "alice");
    const done = await waitStatus(w.db, run.id, "completed");
    expect(done.output).toEqual({ text: "all finished" });
    expect(w.writes).toHaveLength(1);
    expect(w.mock("ops").calls).toHaveLength(2);
    expect(w.mock("lead").calls).toHaveLength(2);
  });
});

describe("threads", () => {
  it("replays earlier completed runs of the thread as conversation history", async () => {
    const w = world({ a: [say("Nice to meet you, Sam"), say("Your name is Sam")] });
    const spec = agentSpec("a");
    const ex = w.mkExecutor();
    const r1 = await w.start(spec, "My name is Sam", { threadId: "t1" });
    await ex.execute(r1.id);
    const r2 = await w.start(spec, "What is my name?", { threadId: "t1" });
    await ex.execute(r2.id);
    const msgs = w.mock("a").calls[1]!.messages.map((m) => `${m.role}:${m.content}`);
    expect(msgs).toEqual(["system:you are a", "user:My name is Sam", "assistant:Nice to meet you, Sam", "user:What is my name?"]);
  });
  it("does not leak history across threads or into unthreaded runs", async () => {
    const w = world({ a: [say("one"), say("two")] });
    const ex = w.mkExecutor();
    await ex.execute((await w.start(agentSpec("a"), "secret", { threadId: "t1" })).id);
    await ex.execute((await w.start(agentSpec("a"), "hello", { threadId: "t2" })).id);
    expect(w.mock("a").calls[1]!.messages.map((m) => m.content)).toEqual(["you are a", "hello"]);
  });
});

describe("memory tools", () => {
  const mem = (over: Partial<AgentSpec> = {}) => agentSpec("a", { allowedTools: ["aktoris.memory_*"], ...over });

  it("persists across runs of the same agent, as memory_op steps", async () => {
    const w = world({
      a: [
        call("aktoris.memory_set", { key: "favorite", value: "teal" }), say("saved"),
        call("aktoris.memory_get", { key: "favorite" }), say("recalled"),
        call("aktoris.memory_search", { query: "what is their favorite colour" }), say("searched"),
      ],
    });
    const ex = w.mkExecutor();
    const r1 = await w.start(mem(), "remember");
    await ex.execute(r1.id);
    const r2 = await w.start(mem(), "recall");
    await ex.execute(r2.id);
    const r3 = await w.start(mem(), "search");
    await ex.execute(r3.id);
    expect((await w.db.listSteps(r1.id))[1]!.type).toBe("memory_op");
    const toolReplies = w.mock("a").calls.flatMap((c) => c.messages).filter((m) => m.role === "tool").map((m) => m.content);
    expect(toolReplies).toContain("teal");
    expect(toolReplies.some((t) => t.includes('"key":"favorite"'))).toBe(true);
  });

  it("isolates agents from each other's memory", async () => {
    const w = world({
      a: [call("aktoris.memory_set", { key: "k", value: "private to a" }), say("ok")],
      b: [call("aktoris.memory_get", { key: "k" }), say("ok")],
    });
    const ex = w.mkExecutor();
    await ex.execute((await w.start(agentSpec("a", { allowedTools: ["aktoris.memory_*"] }), "x")).id);
    await ex.execute((await w.start(agentSpec("b", { allowedTools: ["aktoris.memory_*"] }), "x")).id);
    expect(w.mock("b").calls[1]!.messages.at(-1)!.content).not.toContain("private to a");
  });

  it("supports thread scope, and errors on thread scope outside a thread", async () => {
    const w = world({
      a: [
        call("aktoris.memory_set", { key: "t", value: "thread fact", scope: "thread" }), say("ok"),
        call("aktoris.memory_get", { key: "t", scope: "thread" }), say("ok"),
        call("aktoris.memory_get", { key: "t", scope: "thread" }), say("ok"),
      ],
    });
    const ex = w.mkExecutor();
    await ex.execute((await w.start(mem(), "x", { threadId: "T" })).id);
    await ex.execute((await w.start(mem(), "y", { threadId: "T" })).id);
    await ex.execute((await w.start(mem(), "z")).id); // no thread
    const replies = w.mock("a").calls.flatMap((c) => c.messages).filter((m) => m.role === "tool").map((m) => m.content);
    expect(replies).toContain("thread fact");
    expect(replies.at(-1)).toMatch(/thread scope requires/);
  });

  it("gates writes through policy: deny blocks, redact scrubs before storing", async () => {
    const w = world({
      a: [
        call("aktoris.memory_set", { key: "pw", value: "password=hunter2" }), say("ok"),
        call("aktoris.memory_set", { key: "contact", value: "reach me at bob@example.com" }), say("ok"),
      ],
    });
    const policy = [
      rule({ id: "no-pw", action: "deny", match: { tool: "aktoris.memory_set", argsPattern: "password" } }),
      rule({ id: "scrub", action: "redact", match: { tool: "aktoris.memory_set" } }),
    ];
    const ex = w.mkExecutor();
    await ex.execute((await w.start(mem(), "x", { policy })).id);
    await ex.execute((await w.start(mem(), "y", { policy })).id);
    expect(await w.memory.get("agent:a", "pw")).toBeNull();
    expect((await w.memory.get("agent:a", "contact"))?.value).toBe("reach me at [REDACTED:email]");
  });

  it("returns an error result for oversize values instead of crashing", async () => {
    const w = world({ a: [call("aktoris.memory_set", { key: "big", value: "x".repeat(9000) }), say("ok")] });
    const out = await w.mkExecutor().execute((await w.start(mem(), "x")).id);
    expect(out.status).toBe("completed");
    expect(w.mock("a").calls[1]!.messages.at(-1)!.content).toMatch(/too large/);
  });
});

describe("sub-agents with several workers", () => {
  it("does not run an inline child twice when two workers share the database (sanity; the race itself needs separate processes, see the db inline-run tests)", async () => {
    const { Worker } = await import("./worker");
    const slowChild: ModelProvider = new (class implements ModelProvider {
      name = "slow-child";
      calls = 0;
      async complete(): Promise<ModelResponse> {
        this.calls++;
        await new Promise((r) => setTimeout(r, 120)); // long enough for the other worker to poll many times
        return say("child answer");
      }
    })();
    const w = world(
      { lead: [call("aktoris.handoff", { agent: "slowkid", input: "work" }), say("lead done")] },
      { providers: { slowkid: slowChild } },
    );
    await w.register(agentSpec("slowkid"));
    const run = await w.start(lead(), "go");
    // Two independent executors (separate in-flight maps, like two server processes) sharing one database.
    const workers = [1, 2].map((i) => new Worker({ db: w.db, executor: w.mkExecutor(), id: `w${i}`, pollMs: 5, concurrency: 2 }));
    workers.forEach((x) => x.start());
    const done = await waitStatus(w.db, run.id, "completed");
    await Promise.all(workers.map((x) => x.stop()));
    expect(done.output).toEqual({ text: "lead done" });
    expect((slowChild as unknown as { calls: number }).calls).toBe(1);
  });
});
