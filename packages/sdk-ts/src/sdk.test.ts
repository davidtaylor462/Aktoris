import { afterEach, describe, expect, it } from "vitest";
import type { ModelResponse } from "@aktoris/core";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { startServer, type StartedServer } from "@aktoris/server";
import { AktorisClient, AktorisError } from "./index";

const usage = { tokensIn: 1, tokensOut: 1 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0 });
const agent = { slug: "helper", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "be helpful" };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
async function setup(script: Array<ModelResponse | Error>, extra: Partial<Parameters<typeof startServer>[0]> = {}) {
  const s: StartedServer = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({ mock: new MockModelProvider(script) }), workerPollMs: 20, ...extra });
  cleanup.push(() => s.close());
  return { s, client: new AktorisClient({ baseUrl: s.url }) };
}

describe("AktorisClient", () => {
  it("registers an agent, runs it by slug, and waits for the result", async () => {
    const { client } = await setup([say("hello sdk")]);
    const reg = await client.agents.register(agent); // allowedTools omitted: defaults apply
    expect(reg).toMatchObject({ slug: "helper", version: 1 });
    expect((await client.agents.list()).map((a) => a.slug)).toEqual(["helper"]);
    const { id } = await client.runs.create({ agent: "helper", input: "hi" });
    const run = await client.runs.wait(id, { timeoutMs: 3000 });
    expect(run).toMatchObject({ status: "completed", output: { text: "hello sdk" } });
    const full = await client.runs.get(id);
    expect(full.steps).toHaveLength(1);
  });

  it("accepts an inline spec and has a run() shortcut", async () => {
    const { client } = await setup([say("inline")]);
    const run = await client.runs.run({ agent, input: "x" });
    expect(run.output).toEqual({ text: "inline" });
  });

  it("streams typed events until the run ends", async () => {
    const { client } = await setup([say("streamed")]);
    const { id } = await client.runs.create({ agent, input: "x" });
    const types: string[] = [];
    for await (const ev of client.runs.stream(id)) types.push(ev.type);
    expect(types.at(-1)).toBe("run_completed");
    expect(types).toContain("step_completed");
  });

  it("threads group runs", async () => {
    const { client } = await setup([say("a"), say("b")]);
    await client.runs.run({ agent, input: "one", threadId: "T" });
    await client.runs.run({ agent, input: "two", threadId: "T" });
    const t = await client.threads.get("T");
    expect(t.runs.map((r) => r.input)).toEqual(["one", "two"]);
  });

  it("manages schedules", async () => {
    const { client } = await setup([]);
    const s = await client.schedules.put("nightly", { agent: "helper", input: "go", cron: "0 2 * * *" });
    expect(s).toMatchObject({ id: "nightly", enabled: true });
    expect(s.nextRunAt).toBeTruthy();
    expect((await client.schedules.list()).map((x) => x.id)).toEqual(["nightly"]);
    await client.schedules.delete("nightly");
    expect(await client.schedules.list()).toEqual([]);
    await expect(client.schedules.put("bad", { agent: "helper", input: "go", cron: "nope" })).rejects.toMatchObject({ status: 400 });
  });

  it("drives the approval workflow", async () => {
    const callTool: ModelResponse = { text: "", toolCalls: [{ id: "c", name: "aktoris.memory_set", args: { key: "k", value: "v" } }], usage, costUsd: 0 };
    const { client } = await setup([callTool, say("done")]);
    await client.policies.put("hold-memory", [{ id: "h", name: "h", match: { tool: "aktoris.memory_set" }, action: "hold" }]);
    const { id } = await client.runs.create({ agent: { ...agent, allowedTools: ["aktoris.*"], policyId: "hold-memory" }, input: "x" });
    let pending: Awaited<ReturnType<typeof client.approvals.list>> = [];
    for (let i = 0; i < 200 && pending.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      pending = await client.approvals.list("pending");
    }
    expect(pending[0]).toMatchObject({ runId: id, toolName: "aktoris.memory_set" });
    const approved = await client.approvals.approve(pending[0]!.id, "alice");
    expect(approved).toMatchObject({ status: "approved", decidedBy: "alice" });
    await expect(client.approvals.reject(pending[0]!.id)).rejects.toMatchObject({ status: 409 });
    expect((await client.runs.wait(id, { timeoutMs: 3000 })).status).toBe("completed");
  });

  it("raises AktorisError with status and body on HTTP errors", async () => {
    const { client } = await setup([]);
    const err = await client.runs.get("nope").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AktorisError);
    expect(err).toMatchObject({ status: 404 });
    await expect(client.runs.create({ agent: "ghost", input: "x" })).rejects.toMatchObject({ status: 404, body: { error: "unknown_agent" } });
  });

  it("wraps connection failures and honours wait timeouts", async () => {
    const dead = new AktorisClient({ baseUrl: "http://127.0.0.1:1" });
    await expect(dead.agents.list()).rejects.toThrow(/cannot connect to server at http:\/\/127\.0\.0\.1:1/);
    // a run that never reaches a terminal state
    const mockless = new AktorisClient({ baseUrl: "http://localhost:1", fetch: (async () => new Response(JSON.stringify({ id: "r", agentId: "a", parentRunId: null, parentStepKey: null, threadId: null, status: "running", input: "x", output: null, error: null, costUsd: 0, tokensIn: 0, tokensOut: 0, startedAt: null, endedAt: null, steps: [] }))) as unknown as typeof fetch });
    await expect(mockless.runs.wait("r", { timeoutMs: 80, pollMs: 20 })).rejects.toThrow(/timed out/);
  });

  it("tolerates a trailing slash in baseUrl", async () => {
    const { s } = await setup([]);
    expect(await new AktorisClient({ baseUrl: `${s.url}/` }).agents.list()).toEqual([]);
  });
});

describe("audit", () => {
  it("lists events and verifies the chain, including an anchored head", async () => {
    const { client } = await setup([say("audited")]);
    const run = await client.runs.run({ agent, input: "x" });
    const events = await client.audit.list({ runId: run.id });
    expect(events.map((e) => e.eventType)).toEqual(["run.started", "llm.call", "run.finished"]);
    expect(await client.audit.head()).toMatchObject({ count: 3, head: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const v = await client.audit.verify();
    expect(v).toMatchObject({ ok: true, count: 3 });
    if (v.ok) {
      expect(await client.audit.verify({ expectedHead: v.head! })).toMatchObject({ ok: true });
      expect(await client.audit.verify({ expectedHead: "f".repeat(64) })).toMatchObject({ ok: false });
    }
  });
});

describe("dashboard APIs", () => {
  it("lists runs, reports stats, previews policy decisions, and forks a run", async () => {
    const { client } = await setup([say("one"), say("two")]);
    const first = await client.runs.run({ agent, input: "a" });
    expect((await client.runs.list({ topLevel: true })).map((r) => r.id)).toEqual([first.id]);
    expect(await client.runs.list({ status: ["failed"] })).toEqual([]);
    expect(await client.runs.children(first.id)).toEqual([]);

    const stats = await client.stats.get();
    expect(stats.totals).toMatchObject({ runs: 1 });
    expect(stats.byAgent[0]).toMatchObject({ agent: "helper", runs: 1 });

    await client.policies.put("p", [{ id: "d", name: "d", action: "deny", match: { tool: "fs.*" } }]);
    expect((await client.policies.list()).map((p) => p.id)).toEqual(["p"]);
    expect((await client.policies.get("p")).rules).toHaveLength(1);
    expect(await client.policies.test({ policyId: "p", call: { tool: "fs.write" } })).toMatchObject({ action: "deny", ruleId: "d" });
    expect(await client.policies.test({ rules: [], call: { tool: "fs.write" } })).toMatchObject({ action: "allow" });

    const { id } = await client.runs.fork(first.id, { fromSeq: 0, input: "b" });
    const forked = await client.runs.wait(id, { timeoutMs: 3000 });
    expect(forked).toMatchObject({ status: "completed", input: "b", output: { text: "two" } });
    await expect(client.runs.fork(first.id, { fromSeq: 50 })).rejects.toMatchObject({ status: 409 });
  });
});

describe("compatibility", () => {
  it("reads runs from a server that predates agentSlug", async () => {
    const run = { id: "r", agentId: "a", parentRunId: null, parentStepKey: null, threadId: null, status: "completed", input: "x", output: null, error: null, costUsd: 0, tokensIn: 0, tokensOut: 0, startedAt: null, endedAt: null };
    const client = new AktorisClient({ baseUrl: "http://x", fetch: (async () => new Response(JSON.stringify([run]))) as typeof fetch });
    expect((await client.runs.list())[0]).toMatchObject({ id: "r", agentSlug: null });
  });
});

describe("stream cancellation", () => {
  it("stops reading when the caller aborts", async () => {
    const { client } = await setup([say("x")]);
    const agentId = await client.runs.create({ agent, input: "go" });
    await client.runs.wait(agentId.id);
    const ctl = new AbortController();
    const it = client.runs.stream(agentId.id, { signal: ctl.signal });
    ctl.abort();
    await expect(it.next()).rejects.toBeDefined();
  });
});

describe("fetch binding", () => {
  it("calls the global fetch as a plain function (browsers reject fetch called with another `this`)", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response("[]"));
    } as typeof fetch;
    try {
      expect(await new AktorisClient({ baseUrl: "http://x" }).runs.list()).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
