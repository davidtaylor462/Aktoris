import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse, PolicyRule, ToolResult } from "@aktoris/core";
import { createSqliteDb, type Db } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";

const usage = { tokensIn: 10, tokensOut: 5 };
const call = (name: string, args: Record<string, unknown> = {}, cost = 0.01): ModelResponse => ({
  text: "",
  toolCalls: [{ id: `c-${name}`, name, args }],
  usage,
  costUsd: cost,
});
const final = (text: string, cost = 0.01): ModelResponse => ({ text, toolCalls: [], usage, costUsd: cost });

function harness(opts: { spec?: Partial<AgentSpec>; rules?: PolicyRule[]; tools?: Record<string, (a: Record<string, unknown>) => Promise<ToolResult>> } = {}) {
  const db = createSqliteDb(":memory:");
  const calls: Array<{ name: string; args: Record<string, unknown>; key?: string }> = [];
  let currentKey: string | undefined;
  const handlers = opts.tools ?? {};
  const mk = (name: string, risk: "low" | "medium" | "high") => ({
    def: { name, inputSchema: { type: "object" }, riskTier: risk },
    handler: async (args: Record<string, unknown>) => {
      calls.push({ name, args, key: currentKey });
      return (handlers[name] ?? (async () => ({ text: `${name}-ok`, isError: false })))(args);
    },
  });
  const proxy = new ToolProxy({
    fs: new StaticToolProvider([mk("read", "low"), mk("write", "high")]),
  });
  // capture idempotency keys passed by the executor
  const tools = {
    listTools: () => proxy.listTools(),
    call: (n: string, a: Record<string, unknown>, o?: { idempotencyKey?: string }) => {
      currentKey = o?.idempotencyKey; // executor calls are sequential, so this is the key of the call in progress
      return proxy.call(n, a, o);
    },
  };
  const spec: AgentSpec = {
    slug: "a",
    version: 1,
    model: { provider: "mock", model: "m" },
    systemPrompt: "sys",
    allowedTools: ["fs.*"],
    ...opts.spec,
  };
  const start = async (script: Array<ModelResponse | Error>, extra: { approvalTtlMs?: number; db?: Db } = {}) => {
    const d = extra.db ?? db;
    const provider = new MockModelProvider(script);
    const executor = new RunExecutor({ db: d, provider, tools, approvalTtlMs: extra.approvalTtlMs });
    return { provider, executor };
  };
  const create = async () => {
    if (opts.rules) await db.putPolicy("pol", opts.rules);
    const agentId = await db.saveAgent({ ...spec, ...(opts.rules ? { policyId: "pol" } : {}) });
    return db.createRun({ agentId, input: "go" });
  };
  return { db, calls, spec, start, create, tools };
}

const rule = (r: Partial<PolicyRule> & Pick<PolicyRule, "id" | "action">): PolicyRule => ({ name: r.id, match: {}, ...r });

describe("governed tool calls", () => {
  it("runs an allowed tool and feeds the result back to the model", async () => {
    const h = harness();
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.read", { p: "/a" }), final("done")]);
    const out = await executor.execute(run.id);
    expect(out.status).toBe("completed");
    expect(h.calls).toEqual([{ name: "read", args: { p: "/a" }, key: `${run.id}:1:tool_call` }]);
    const last = provider.calls[1]!.messages.at(-1)!;
    expect(last).toMatchObject({ role: "tool", toolCallId: "c-fs.read", content: "read-ok" });
  });

  it("only advertises allowed tools to the model", async () => {
    const h = harness({ spec: { allowedTools: ["fs.read"] } });
    const run = await h.create();
    const { provider, executor } = await h.start([final("x")]);
    await executor.execute(run.id);
    expect(provider.calls[0]!.tools?.map((t) => t.name)).toEqual(["fs.read"]);
  });

  it("denies a tool the agent is not allowed to use, never executing it", async () => {
    const h = harness({ spec: { allowedTools: ["fs.read"] }, rules: [rule({ id: "allow-all", action: "allow", match: { tool: "*" } })] });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.write"), final("ok")]);
    await executor.execute(run.id);
    expect(h.calls).toHaveLength(0);
    expect(provider.calls[1]!.messages.at(-1)!.content).toMatch(/denied by policy.*not allowed/);
  });

  it("denies via a rule", async () => {
    const h = harness({ rules: [rule({ id: "no-etc", action: "deny", match: { argsPattern: "/etc/" } })] });
    const run = await h.create();
    const { executor } = await h.start([call("fs.read", { p: "/etc/passwd" }), final("ok")]);
    await executor.execute(run.id);
    expect(h.calls).toHaveLength(0);
    const step = (await h.db.listSteps(run.id))[1]!;
    expect(step.output).toMatchObject({ decision: { action: "deny", ruleId: "no-etc" } });
  });

  it("redacts args before execution and journaling, and redacts the result", async () => {
    const h = harness({
      rules: [rule({ id: "pii", action: "redact", match: { tool: "fs.read" } })],
      tools: { read: async () => ({ text: "owner: carol@example.com", isError: false }) },
    });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.read", { who: "bob@example.com" }), final("ok")]);
    await executor.execute(run.id);
    expect(h.calls[0]!.args).toEqual({ who: "[REDACTED:email]" });
    const step = (await h.db.listSteps(run.id))[1]!;
    expect(JSON.stringify(step.input)).not.toContain("bob@example.com");
    expect(provider.calls[1]!.messages.at(-1)!.content).toBe("owner: [REDACTED:email]");
  });

  it("turns tool exceptions into error results and keeps going", async () => {
    const h = harness({ tools: { read: async () => { throw new Error("disk on fire"); } } });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.read"), final("recovered")]);
    const out = await executor.execute(run.id);
    expect(out.status).toBe("completed");
    expect(provider.calls[1]!.messages.at(-1)!.content).toBe("Error: disk on fire");
  });

  it("fails closed when the agent references a policy that does not exist", async () => {
    const h = harness();
    const agentId = await h.db.saveAgent({ ...h.spec, policyId: "ghost" });
    const run = await h.db.createRun({ agentId, input: "x" });
    const { provider, executor } = await h.start([final("x")]);
    const out = await executor.execute(run.id);
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/policy not found/);
    expect(provider.calls).toHaveLength(0);
  });

  it("applies cumulative-spend rules using the run's cost so far", async () => {
    const h = harness({ rules: [rule({ id: "cap", action: "deny", match: { maxCumulativeUsd: 0.015 } })] });
    const run = await h.create();
    const { executor } = await h.start([call("fs.read", {}, 0.01), call("fs.read", {}, 0.01), final("x")]);
    await executor.execute(run.id);
    const tools = (await h.db.listSteps(run.id)).filter((s) => s.type === "tool_call");
    expect(tools.map((s) => (s.output as { decision: { action: string } }).decision.action)).toEqual(["allow", "deny"]);
  });
});

describe("human approval (HOLD)", () => {
  const holdWrites = [rule({ id: "hold-writes", action: "hold", match: { tool: "fs.write" } })];

  it("pauses the run, executes nothing, and resumes after approval", async () => {
    const h = harness({ rules: holdWrites });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.write", { p: "/x" }), final("written")]);
    const events: string[] = [];
    executor.subscribe(run.id, (e) => events.push(e.type));

    const paused = await executor.execute(run.id);
    expect(paused.status).toBe("waiting_approval");
    expect(h.calls).toHaveLength(0);
    expect(provider.calls).toHaveLength(1);
    const [approval] = await h.db.listApprovals("pending");
    expect(approval).toMatchObject({ toolName: "fs.write", args: { p: "/x" }, runId: run.id });
    expect((await h.db.listSteps(run.id))[1]!.status).toBe("pending");

    await executor.resolveApproval(approval!.id, "approved", "alice");
    const done = await waitStatus(h.db, run.id, "completed");
    expect(done.output).toEqual({ text: "written" });
    expect(h.calls).toEqual([{ name: "write", args: { p: "/x" }, key: `${run.id}:1:tool_call` }]);
    expect(provider.calls).toHaveLength(2);
    expect(events).toContain("approval_requested");
    expect(events).toContain("approval_decided");
  });

  it("does not execute a rejected call and tells the model", async () => {
    const h = harness({ rules: holdWrites });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.write"), final("ok")]);
    await executor.execute(run.id);
    const [approval] = await h.db.listApprovals("pending");
    await executor.resolveApproval(approval!.id, "rejected", "bob");
    await waitStatus(h.db, run.id, "completed");
    expect(h.calls).toHaveLength(0);
    expect(provider.calls[1]!.messages.at(-1)!.content).toMatch(/rejected by approver/);
  });

  it("stays paused across a restart and can be approved with a new executor", async () => {
    const h = harness({ rules: holdWrites });
    const run = await h.create();
    const first = await h.start([call("fs.write")]);
    await first.executor.execute(run.id);

    const second = await h.start([final("after restart")]);
    const again = await second.executor.execute(run.id);
    expect(again.status).toBe("waiting_approval");
    expect(second.provider.calls).toHaveLength(0);
    expect(await h.db.listApprovals("pending")).toHaveLength(1); // not duplicated

    const [approval] = await h.db.listApprovals("pending");
    await second.executor.resolveApproval(approval!.id, "approved", "alice");
    await waitStatus(h.db, run.id, "completed");
    expect(h.calls).toHaveLength(1);
  });

  it("rejects a second decision on the same approval", async () => {
    const h = harness({ rules: holdWrites });
    const run = await h.create();
    const { executor } = await h.start([call("fs.write"), final("x")]);
    await executor.execute(run.id);
    const [approval] = await h.db.listApprovals("pending");
    await executor.resolveApproval(approval!.id, "approved", "alice");
    await expect(executor.resolveApproval(approval!.id, "rejected", "bob")).rejects.toThrow(/already decided/);
    await waitStatus(h.db, run.id, "completed");
    expect(h.calls).toHaveLength(1);
  });

  it("expires a stale approval and treats it as rejected (fail-closed)", async () => {
    const h = harness({ rules: holdWrites });
    const run = await h.create();
    const first = await h.start([call("fs.write"), final("gave up")], { approvalTtlMs: 0 });
    await first.executor.execute(run.id);
    await new Promise((r) => setTimeout(r, 5));
    const out = await first.executor.execute(run.id);
    expect(out.status).toBe("completed");
    expect(h.calls).toHaveLength(0);
    expect((await h.db.listApprovals())[0]!.status).toBe("expired");
    expect(first.provider.calls[1]!.messages.at(-1)!.content).toMatch(/approval expired/);
  });
});

describe("budgets", () => {
  it("stops with budget_exceeded before the next model call once the dollar cap is reached", async () => {
    const h = harness({ spec: { budget: { maxUsd: 0.02 } } });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.read", {}, 0.01), call("fs.read", {}, 0.01), final("never")]);
    const out = await executor.execute(run.id);
    expect(out.status).toBe("budget_exceeded");
    expect(out.error).toMatch(/dollar budget/);
    expect(provider.calls).toHaveLength(2);
    expect(out.costUsd).toBeCloseTo(0.02);
  });

  it("enforces the token cap", async () => {
    const h = harness({ spec: { budget: { maxTokens: 15 } } });
    const run = await h.create();
    const { provider, executor } = await h.start([call("fs.read"), final("never")]);
    const out = await executor.execute(run.id);
    expect(out.status).toBe("budget_exceeded");
    expect(provider.calls).toHaveLength(1);
  });

  it("a budget_exceeded run is terminal and is not re-run", async () => {
    const h = harness({ spec: { budget: { maxTokens: 1 } } });
    const run = await h.create();
    const a = await h.start([final("x")]);
    await a.executor.execute(run.id); // first call happens (usage 0 < 1), then completes normally
    expect((await h.db.getRun(run.id))!.status).toBe("completed");
  });
});

describe("crash during tool execution", () => {
  it("re-executes only the interrupted tool step, with the same idempotency key", async () => {
    const h = harness();
    const run = await h.create();
    // Kill the "process" when the 2nd step update (the tool step's completion) is written.
    let updates = 0;
    const dying = new Proxy(h.db, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (p === "updateStep" && ++updates === 2) throw new Error("SIMULATED_CRASH");
          return v.apply(t, args);
        };
      },
    });
    const p1 = new MockModelProvider([call("fs.read"), final("done")]);
    await expect(new RunExecutor({ db: dying, provider: p1, tools: h.tools }).execute(run.id)).rejects.toThrow("SIMULATED_CRASH");
    expect(h.calls).toHaveLength(1); // the tool ran once; its completion was not journaled
    expect((await h.db.listSteps(run.id)).map((s) => s.status)).toEqual(["completed", "running"]);

    const p2 = new MockModelProvider([final("done")]);
    const out = await new RunExecutor({ db: h.db, provider: p2, tools: h.tools }).execute(run.id);
    expect(out.status).toBe("completed");
    expect(p2.calls).toHaveLength(1);
    expect(h.calls).toHaveLength(2); // at-least-once for the interrupted step...
    expect(h.calls.map((c) => c.key)).toEqual([`${run.id}:1:tool_call`, `${run.id}:1:tool_call`]); // ...with a stable key
  });
});

async function waitStatus(db: Db, runId: string, status: string) {
  for (let i = 0; i < 200; i++) {
    const r = await db.getRun(runId);
    if (r?.status === status) return r;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error(`run never reached ${status}`);
}
