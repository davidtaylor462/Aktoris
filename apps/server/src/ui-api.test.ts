import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse, PolicyRule, Run, RunStep } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { AuditLog } from "@aktoris/telemetry";
import { buildApp } from "./app";
import { RunExecutor } from "./executor";

const usage = { tokensIn: 10, tokensOut: 5 };
const say = (text: string, costUsd = 0.01): ModelResponse => ({ text, toolCalls: [], usage, costUsd });
const call = (name: string, args: Record<string, unknown> = {}): ModelResponse => ({ text: "", toolCalls: [{ id: "c", name, args }], usage, costUsd: 0.01 });
const agent: AgentSpec = { slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "sys", allowedTools: ["fs.*"] };

function make(script: ModelResponse[] | (() => MockModelProvider)) {
  const db = createSqliteDb(":memory:");
  const provider = typeof script === "function" ? script() : new MockModelProvider(script);
  const calls: string[] = [];
  const tools = new ToolProxy({
    fs: new StaticToolProvider([{ def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" }, handler: async (a) => (calls.push(JSON.stringify(a)), { text: "wrote", isError: false }) }]),
  });
  const audit = new AuditLog(db);
  const executor = new RunExecutor({ db, provider: () => provider, tools, audit });
  const app = buildApp({ db, executor, audit });
  const run = async (input = "go", a: AgentSpec = agent) => {
    const id = await db.saveAgent(a);
    const r = await db.createRun({ agentId: id, input });
    await executor.execute(r.id);
    return r.id;
  };
  return { db, provider, executor, app, calls, run };
}
const get = async <T>(app: ReturnType<typeof make>["app"], url: string) => (await app.inject({ method: "GET", url })).json<T>();
const post = (app: ReturnType<typeof make>["app"], url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as object });

describe("run listing", () => {
  it("lists runs newest first, filters by status, pages, and hides sub-agent runs on request", async () => {
    const t = make([say("1"), say("2"), say("3")]);
    const a = await t.run("one");
    const b = await t.run("two");
    const agentId = (await t.db.findAgentBySlug("a"))!.id;
    const child = await t.db.createRun({ agentId, input: "kid", parentRunId: a, parentStepKey: "k", inline: true });
    await t.db.updateRun(child.id, { status: "completed" });
    expect((await get<Run[]>(t.app, "/v1/runs")).map((r) => r.id)).toEqual([child.id, b, a]);
    expect((await get<Run[]>(t.app, "/v1/runs?topLevel=true")).map((r) => r.id)).toEqual([b, a]);
    expect((await get<Run[]>(t.app, "/v1/runs?status=failed")).length).toBe(0);
    expect((await get<Run[]>(t.app, "/v1/runs?status=completed,failed&limit=1&offset=1&topLevel=true")).map((r) => r.id)).toEqual([a]);
    expect((await get<Run[]>(t.app, `/v1/runs/${a}/children`)).map((r) => r.id)).toEqual([child.id]);
    expect((await t.app.inject({ method: "GET", url: "/v1/runs?status=bogus" })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "GET", url: "/v1/runs/nope/children" })).statusCode).toBe(404);
  });
});

describe("usage stats", () => {
  it("totals runs, tokens and cost, and breaks them down by day and by agent", async () => {
    const t = make([say("1", 0.5), say("2", 0.25)]);
    await t.run("x");
    await t.run("y", { ...agent, slug: "b" });
    const stats = await get<{
      totals: { runs: number; costUsd: number; tokensIn: number; tokensOut: number };
      byDay: Array<{ day: string; runs: number; costUsd: number }>;
      byAgent: Array<{ agent: string; runs: number; costUsd: number }>;
      byStatus: Record<string, number>;
    }>(t.app, "/v1/stats");
    expect(stats.totals).toMatchObject({ runs: 2, costUsd: 0.75, tokensIn: 20, tokensOut: 10 });
    expect(stats.byDay).toHaveLength(1);
    expect(stats.byDay[0]).toMatchObject({ day: new Date().toISOString().slice(0, 10), runs: 2, costUsd: 0.75 });
    expect(stats.byAgent.map((a) => [a.agent, a.runs, a.costUsd]).sort()).toEqual([["a", 1, 0.5], ["b", 1, 0.25]]);
    expect(stats.byStatus).toEqual({ completed: 2 });
  });

  it("returns empty stats for an empty server", async () => {
    const stats = await get<{ totals: { runs: number }; byDay: unknown[] }>(make([]).app, "/v1/stats");
    expect(stats.totals.runs).toBe(0);
    expect(stats.byDay).toEqual([]);
  });
});

describe("policies API", () => {
  const rules: PolicyRule[] = [
    { id: "block-rm", name: "block rm", action: "deny", match: { tool: "fs.write", argsPattern: "rm -rf" } },
    { id: "hold-high", name: "hold high", action: "hold", match: { riskTier: "high" } },
  ];

  it("lists and fetches stored policies", async () => {
    const t = make([]);
    await t.app.inject({ method: "PUT", url: "/v1/policies/prod", payload: { rules } });
    expect((await get<Array<{ id: string; rules: unknown[] }>>(t.app, "/v1/policies")).map((p) => [p.id, p.rules.length])).toEqual([["prod", 2]]);
    expect((await get<{ id: string; rules: PolicyRule[] }>(t.app, "/v1/policies/prod")).rules[0]!.id).toBe("block-rm");
    expect((await t.app.inject({ method: "GET", url: "/v1/policies/missing" })).statusCode).toBe(404);
  });

  it("evaluates a hypothetical tool call against inline rules without running anything", async () => {
    const t = make([]);
    const res = await post(t.app, "/v1/policies/test", { rules, call: { tool: "fs.write", args: { cmd: "rm -rf /" }, riskTier: "high" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ action: "deny", ruleId: "block-rm" });
    expect((await post(t.app, "/v1/policies/test", { rules, call: { tool: "fs.write", args: {}, riskTier: "high" } })).json()).toMatchObject({ action: "hold", ruleId: "hold-high" });
    expect((await post(t.app, "/v1/policies/test", { rules, call: { tool: "fs.read", args: {}, riskTier: "low" } })).json()).toMatchObject({ action: "allow" });
    expect(t.calls).toEqual([]);
  });

  it("evaluates against a stored policy, honours cumulative spend, and fails closed on unknown policy or bad input", async () => {
    const t = make([]);
    await t.app.inject({ method: "PUT", url: "/v1/policies/p", payload: { rules: [{ id: "spend", name: "spend", action: "hold", match: { maxCumulativeUsd: 1 } }] } });
    expect((await post(t.app, "/v1/policies/test", { policyId: "p", call: { tool: "x", cumulativeUsd: 2 } })).json()).toMatchObject({ action: "hold" });
    expect((await post(t.app, "/v1/policies/test", { policyId: "p", call: { tool: "x", cumulativeUsd: 0.5 } })).json()).toMatchObject({ action: "allow" });
    expect((await post(t.app, "/v1/policies/test", { policyId: "nope", call: { tool: "x" } })).statusCode).toBe(404);
    expect((await post(t.app, "/v1/policies/test", { call: { tool: "x" } })).statusCode).toBe(400);
    expect((await post(t.app, "/v1/policies/test", { rules: [], policyId: "p", call: { tool: "x" } })).statusCode).toBe(400);
    expect((await post(t.app, "/v1/policies/test", { rules: [], call: {} })).statusCode).toBe(400);
  });

  it("an invalid regex in a rule yields a deny, never an allow or a 500", async () => {
    const t = make([]);
    const res = await post(t.app, "/v1/policies/test", { rules: [{ id: "bad", name: "bad", action: "allow", match: { argsPattern: "(" } }], call: { tool: "x" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ action: "deny" });
  });
});

describe("fork / replay", () => {
  const script = () => new MockModelProvider([call("fs.write", { p: "/a" }), say("first"), say("second try")]);

  it("replays recorded steps from the journal and runs the rest live", async () => {
    const t = make(script);
    const src = await t.run("task");
    expect(t.calls).toHaveLength(1);
    const res = await post(t.app, `/v1/runs/${src}/fork`, { fromSeq: 2 });
    expect(res.statusCode).toBe(202);
    const { id } = res.json<{ id: string }>();
    expect(id).not.toBe(src);
    await t.executor.execute(id);
    const forked = await get<Run & { steps: RunStep[] }>(t.app, `/v1/runs/${id}`);
    expect(forked.status).toBe("completed");
    // Steps 0 (llm) and 1 (tool) were cached: the tool did not run again, the model was asked only for step 2.
    expect(t.calls).toHaveLength(1);
    expect(forked.steps.map((s) => s.seq)).toEqual([0, 1, 2]);
    // Step 2 ran live: the model's next scripted answer, not the source run's "first".
    expect(forked.output).toEqual({ text: "second try" });
    expect(t.provider.calls).toHaveLength(3);
  });

  it("fork from seq 0 with a new input re-runs everything under the same agent", async () => {
    const t = make(() => new MockModelProvider([say("a"), say("b")]));
    const src = await t.run("one");
    const { id } = (await post(t.app, `/v1/runs/${src}/fork`, { fromSeq: 0, input: "two" })).json<{ id: string }>();
    await t.executor.execute(id);
    const forked = await get<Run>(t.app, `/v1/runs/${id}`);
    expect(forked).toMatchObject({ input: "two", status: "completed", output: { text: "b" } });
    expect(t.provider.calls[1]!.messages.at(-1)).toMatchObject({ content: "two" });
  });

  it("agent overrides run under a derived slug and never replace the registered agent", async () => {
    const t = make(() => new MockModelProvider([say("a"), say("b")]));
    const src = await t.run("one");
    const { id } = (await post(t.app, `/v1/runs/${src}/fork`, { fromSeq: 0, systemPrompt: "be terse", model: "m2" })).json<{ id: string }>();
    await t.executor.execute(id);
    expect(t.provider.calls[1]!.messages[0]).toMatchObject({ role: "system", content: "be terse" });
    expect(t.provider.calls[1]!.model).toBe("m2");
    const agents = await t.db.listAgents();
    expect(agents.map((a) => a.spec.slug)).toEqual(["a", expect.stringMatching(/^a~fork-/)]);
    expect((await t.db.findAgentBySlug("a"))!.spec.systemPrompt).toBe("sys");
  });

  it("records the fork in the audit ledger", async () => {
    const t = make(() => new MockModelProvider([say("a"), say("b")]));
    const src = await t.run("one");
    const { id } = (await post(t.app, `/v1/runs/${src}/fork`, { fromSeq: 0, input: "x" })).json<{ id: string }>();
    const ev = (await t.db.listAudit({ runId: id })).find((e) => e.eventType === "run.forked");
    expect(ev).toMatchObject({ actor: "api", payload: { sourceRunId: src, fromSeq: 0, overrides: ["input"] } });
  });

  it("rejects bad requests: unknown run, bad fromSeq, fromSeq past the journal, unfinished step", async () => {
    const t = make(script);
    const src = await t.run("task");
    expect((await post(t.app, "/v1/runs/nope/fork", { fromSeq: 0 })).statusCode).toBe(404);
    expect((await post(t.app, `/v1/runs/${src}/fork`, { fromSeq: -1 })).statusCode).toBe(400);
    expect((await post(t.app, `/v1/runs/${src}/fork`, {})).statusCode).toBe(400);
    expect((await post(t.app, `/v1/runs/${src}/fork`, { fromSeq: 99 })).statusCode).toBe(409);
    const agentId = (await t.db.findAgentBySlug("a"))!.id;
    const held = await t.db.createRun({ agentId, input: "h" });
    await t.db.appendStep({ runId: held.id, seq: 0, type: "llm_call", idempotencyKey: "k", input: {}, status: "running" });
    expect((await post(t.app, `/v1/runs/${held.id}/fork`, { fromSeq: 1 })).statusCode).toBe(409);
  });
});
