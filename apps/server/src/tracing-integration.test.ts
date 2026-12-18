import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse, PolicyRule } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { InMemoryTracer, type SpanHandle, type Tracer } from "@aktoris/telemetry";
import { RunExecutor } from "./executor";

const usage = { tokensIn: 10, tokensOut: 5 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0.01 });
const call = (name: string, args: Record<string, unknown> = {}): ModelResponse => ({ text: "", toolCalls: [{ id: "c", name, args }], usage, costUsd: 0.01 });
const spec: AgentSpec = { slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s", allowedTools: ["fs.*", "aktoris.*"] };
const rule = (r: Partial<PolicyRule> & Pick<PolicyRule, "id" | "action">): PolicyRule => ({ name: r.id, match: {}, ...r });

function setup(rules?: PolicyRule[], tracer: Tracer = new InMemoryTracer()) {
  const db = createSqliteDb(":memory:");
  const tools = new ToolProxy({
    fs: new StaticToolProvider([
      { def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" }, handler: async () => ({ text: "wrote it", isError: false }) },
      { def: { name: "boom", inputSchema: { type: "object" }, riskTier: "low" }, handler: async () => ({ text: "kaput", isError: true }) },
    ]),
  });
  const mem = tracer as InMemoryTracer;
  const start = async (s: AgentSpec = spec) => {
    if (rules) await db.putPolicy("pol", rules);
    const id = await db.saveAgent(rules ? { ...s, policyId: "pol" } : s);
    return db.createRun({ agentId: id, input: "go" });
  };
  return { db, tools, mem, tracer, start, make: (p: MockModelProvider) => new RunExecutor({ db, provider: p, tools, tracer }) };
}

describe("run tracing (gen_ai semantic conventions)", () => {
  it("emits invoke_agent > chat / execute_tool spans with gen_ai attributes", async () => {
    const t = setup();
    const run = await t.start();
    await t.make(new MockModelProvider([call("fs.write", { p: "/a" }), say("done")])).execute(run.id);
    expect(t.mem.spans.map((s) => s.name)).toEqual(["invoke_agent a", "chat m", "execute_tool fs.write", "chat m"]);
    const [root, chat1, tool, chat2] = t.mem.spans;
    expect(root!.attributes).toMatchObject({ "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "a", "aktoris.run.id": run.id, "aktoris.run.status": "completed" });
    expect(chat1!.parent).toBe(root);
    expect(chat1!.attributes).toMatchObject({ "gen_ai.operation.name": "chat", "gen_ai.request.model": "m", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 5, "aktoris.cost_usd": 0.01 });
    expect(tool!.parent).toBe(root);
    expect(tool!.attributes).toMatchObject({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "fs.write", "aktoris.policy.decision": "allow" });
    expect(chat2!.parent).toBe(root);
    expect(t.mem.spans.every((s) => s.ended && !s.error)).toBe(true);
  });

  it("never puts prompts, tool arguments or outputs into span attributes", async () => {
    const t = setup();
    const run = await t.start();
    await t.make(new MockModelProvider([call("fs.write", { secretArg: "hunter2" }), say("the answer")])).execute(run.id);
    const dump = JSON.stringify(t.mem.spans.map((s) => s.attributes));
    expect(dump).not.toMatch(/hunter2|the answer|wrote it/);
  });

  it("marks failed tools, denials and failed runs as errors", async () => {
    const t = setup([rule({ id: "no", action: "deny", match: { tool: "fs.write" } })]);
    const run = await t.start();
    await t.make(new MockModelProvider([call("fs.write"), call("fs.boom"), say("ok")])).execute(run.id);
    const tools = t.mem.spans.filter((s) => s.name.startsWith("execute_tool"));
    expect(tools[0]).toMatchObject({ error: expect.stringMatching(/denied by policy/) });
    expect(tools[0]!.attributes["aktoris.policy.decision"]).toBe("deny");
    expect(tools[1]).toMatchObject({ error: "kaput" });

    const t2 = setup();
    const r2 = await t2.start();
    await t2.make(new MockModelProvider([])).execute(r2.id);
    expect(t2.mem.spans[0]).toMatchObject({ ended: true, attributes: { "aktoris.run.status": "failed" } });
    expect(t2.mem.spans[0]!.error).toBeTruthy();
  });

  it("closes the span as paused on a hold, then traces the released call on resume", async () => {
    const t = setup([rule({ id: "h", action: "hold", match: { tool: "fs.write" } })]);
    const run = await t.start();
    const ex = t.make(new MockModelProvider([call("fs.write"), say("done")]));
    await ex.execute(run.id);
    expect(t.mem.spans[0]!.attributes["aktoris.run.status"]).toBe("waiting_approval");
    expect(t.mem.spans[0]!.error).toBeUndefined();
    expect(t.mem.spans.every((s) => s.ended)).toBe(true);
    const [approval] = await t.db.listApprovals("pending");
    await t.db.decideApproval(approval!.id, "approved", "alice");
    await ex.execute(run.id);
    const resumed = t.mem.spans.slice(t.mem.spans.findLastIndex((s) => s.name === "invoke_agent a"));
    expect(resumed.map((s) => s.name)).toEqual(["invoke_agent a", "execute_tool fs.write", "chat m"]);
    expect(resumed.every((s) => s.ended)).toBe(true);
  });

  it("parents a sub-agent's run span under the delegating tool span", async () => {
    const t = setup();
    const lead = await t.db.saveAgent({ ...spec, slug: "lead", handoffs: ["worker"] });
    await t.db.saveAgent({ ...spec, slug: "worker" });
    const run = await t.db.createRun({ agentId: lead, input: "go" });
    const provider = new MockModelProvider([call("aktoris.handoff", { agent: "worker", input: "do" }), say("child done"), say("lead done")]);
    await t.make(provider).execute(run.id);
    const handoff = t.mem.spans.find((s) => s.name === "execute_tool aktoris.handoff")!;
    const child = t.mem.spans.find((s) => s.name === "invoke_agent worker")!;
    expect(child.parent).toBe(handoff);
    expect(handoff.parent).toBe(t.mem.spans.find((s) => s.name === "invoke_agent lead"));
  });

  it("a tracer that throws never affects the run", async () => {
    const exploding: Tracer = {
      startSpan(): SpanHandle {
        throw new Error("tracer down");
      },
      async shutdown() {},
    };
    const t = setup(undefined, exploding);
    const run = await t.start();
    const out = await t.make(new MockModelProvider([call("fs.write"), say("done")])).execute(run.id);
    expect(out.status).toBe("completed");
  });
});
