import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse, PolicyRule } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import type { ExecRequest, ExecResult, SandboxDriver } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";

const usage = { tokensIn: 1, tokensOut: 1 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0 });
const exec = (args: Record<string, unknown>): ModelResponse => ({ text: "", toolCalls: [{ id: "c", name: "aktoris.exec", args }], usage, costUsd: 0 });
const spec: AgentSpec = { slug: "coder", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s", allowedTools: ["aktoris.exec"] };
const ran: ExecResult = { exitCode: 0, stdout: "42\n", stderr: "", timedOut: false, truncated: false };

function setup(opts: { rules?: PolicyRule[]; result?: ExecResult | Error; withSandbox?: boolean } = {}) {
  const db = createSqliteDb(":memory:");
  const requests: ExecRequest[] = [];
  const sandbox: SandboxDriver = {
    name: "fake",
    async exec(req) {
      requests.push(req);
      if (opts.result instanceof Error) throw opts.result;
      return opts.result ?? ran;
    },
  };
  const make = (provider: MockModelProvider) => new RunExecutor({ db, provider, ...(opts.withSandbox === false ? {} : { sandbox }) });
  const start = async () => {
    if (opts.rules) await db.putPolicy("pol", opts.rules);
    const id = await db.saveAgent(opts.rules ? { ...spec, policyId: "pol" } : spec);
    return db.createRun({ agentId: id, input: "go" });
  };
  return { db, requests, make, start };
}
const toolText = async (db: ReturnType<typeof setup>["db"], runId: string) => {
  const step = (await db.listSteps(runId)).find((s) => s.type === "tool_call")!;
  return (step.output as { result: { text: string; isError: boolean } }).result;
};

describe("aktoris.exec", () => {
  it("is offered to the model only when a sandbox is configured", async () => {
    const withBox = setup();
    const p1 = new MockModelProvider([say("x")]);
    await withBox.make(p1).execute((await withBox.start()).id);
    expect(p1.calls[0]!.tools?.map((t) => t.name)).toContain("aktoris.exec");
    expect(p1.calls[0]!.tools?.find((t) => t.name === "aktoris.exec")?.riskTier).toBe("high");

    const without = setup({ withSandbox: false });
    const p2 = new MockModelProvider([say("x")]);
    await without.make(p2).execute((await without.start()).id);
    expect(p2.calls[0]!.tools ?? []).toEqual([]);
  });

  it("runs code in the sandbox and returns its output to the model", async () => {
    const t = setup();
    const run = await t.start();
    const provider = new MockModelProvider([exec({ language: "python", code: "print(42)", timeoutMs: 500 }), say("done")]);
    await t.make(provider).execute(run.id);
    expect(t.requests).toEqual([{ language: "python", code: "print(42)", timeoutMs: 500 }]);
    expect(await toolText(t.db, run.id)).toEqual({ text: "exit code 0\nstdout:\n42\n", isError: false });
    expect(JSON.stringify(provider.calls[1]!.messages)).toContain("exit code 0");
  });

  it("reports failures and timeouts as tool errors the model can react to", async () => {
    const t = setup({ result: { ...ran, exitCode: null, timedOut: true, stdout: "" } });
    const run = await t.start();
    await t.make(new MockModelProvider([exec({ language: "sh", code: "sleep 99" }), say("ok")])).execute(run.id);
    expect(await toolText(t.db, run.id)).toMatchObject({ isError: true, text: expect.stringContaining("timed out") });
  });

  it("a crashing driver becomes an error result, not a crashed run", async () => {
    const t = setup({ result: new Error("docker daemon unreachable") });
    const run = await t.start();
    const out = await t.make(new MockModelProvider([exec({ language: "sh", code: "true" }), say("ok")])).execute(run.id);
    expect(out.status).toBe("completed");
    expect(await toolText(t.db, run.id)).toMatchObject({ isError: true, text: expect.stringContaining("docker daemon unreachable") });
  });

  it("rejects malformed arguments before touching the sandbox", async () => {
    const t = setup();
    const run = await t.start();
    await t.make(new MockModelProvider([exec({ language: "ruby", code: "puts 1" }), exec({ language: "sh" }), exec({ language: "sh", code: "" }), say("ok")])).execute(run.id);
    expect(t.requests).toEqual([]);
    const steps = (await t.db.listSteps(run.id)).filter((s) => s.type === "tool_call");
    expect(steps).toHaveLength(3);
    for (const s of steps) expect((s.output as { result: { isError: boolean } }).result.isError).toBe(true);
  });

  it("is governed by policy: a deny never reaches the sandbox, and a hold waits for a human", async () => {
    const denied = setup({ rules: [{ id: "no", name: "no", action: "deny", match: { tool: "aktoris.exec" } }] });
    const r1 = await denied.start();
    await denied.make(new MockModelProvider([exec({ language: "sh", code: "rm -rf /" }), say("ok")])).execute(r1.id);
    expect(denied.requests).toEqual([]);
    expect((await toolText(denied.db, r1.id)).text).toMatch(/denied by policy/);

    const held = setup({ rules: [{ id: "h", name: "h", action: "hold", match: { tool: "aktoris.exec" } }] });
    const r2 = await held.start();
    const ex = held.make(new MockModelProvider([exec({ language: "sh", code: "echo hi" }), say("done")]));
    expect((await ex.execute(r2.id)).status).toBe("waiting_approval");
    expect(held.requests).toEqual([]);
    const [approval] = await held.db.listApprovals("pending");
    await held.db.decideApproval(approval!.id, "approved", "alice");
    expect((await ex.execute(r2.id)).status).toBe("completed");
    expect(held.requests).toHaveLength(1);
  });

  it("is not callable by an agent that does not list it in allowedTools", async () => {
    const t = setup();
    const id = await t.db.saveAgent({ ...spec, slug: "plain", allowedTools: [] });
    const run = await t.db.createRun({ agentId: id, input: "go" });
    await t.make(new MockModelProvider([exec({ language: "sh", code: "id" }), say("ok")])).execute(run.id);
    expect(t.requests).toEqual([]);
  });

  it("never re-runs code on replay of a completed step", async () => {
    const t = setup();
    const run = await t.start();
    const ex = t.make(new MockModelProvider([exec({ language: "sh", code: "echo once" }), say("done")]));
    await ex.execute(run.id);
    await t.db.updateRun(run.id, { status: "running", endedAt: null as unknown as undefined });
    await t.make(new MockModelProvider([say("never used")])).execute(run.id);
    expect(t.requests).toHaveLength(1);
  });
});

describe("tool step timing", () => {
  it("journals how long a tool took (0 for a call that never executed)", async () => {
    const slow = setup();
    const run = await slow.start();
    const sandbox: SandboxDriver = { name: "slow", exec: async () => (await new Promise((r) => setTimeout(r, 40)), ran) };
    const ex = new RunExecutor({ db: slow.db, provider: new MockModelProvider([exec({ language: "sh", code: "x" }), say("ok")]), sandbox });
    await ex.execute(run.id);
    const step = (await slow.db.listSteps(run.id)).find((s) => s.type === "tool_call")!;
    expect(step.latencyMs).toBeGreaterThanOrEqual(35);

    const denied = setup({ rules: [{ id: "no", name: "no", action: "deny", match: { tool: "aktoris.exec" } }] });
    const r2 = await denied.start();
    await denied.make(new MockModelProvider([exec({ language: "sh", code: "x" }), say("ok")])).execute(r2.id);
    expect((await denied.db.listSteps(r2.id)).find((s) => s.type === "tool_call")!.latencyMs).toBe(0);
  });
});
