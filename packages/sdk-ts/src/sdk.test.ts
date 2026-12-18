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
