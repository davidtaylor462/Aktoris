import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";
import { buildApp } from "./app";

const agent: AgentSpec = {
  slug: "a",
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: "sys",
  allowedTools: [],
};
const final = (text: string): ModelResponse => ({ text, toolCalls: [], usage: { tokensIn: 1, tokensOut: 1 }, costUsd: 0 });

function make(script: Array<ModelResponse | Error>) {
  const db = createSqliteDb(":memory:");
  const provider = new MockModelProvider(script);
  const executor = new RunExecutor({ db, provider });
  const app = buildApp({ db, executor });
  return { db, provider, executor, app };
}

async function waitFor<T>(fn: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timeout");
}

describe("runs API", () => {
  it("rejects an invalid POST body with 400", async () => {
    const { app } = make([]);
    const res = await app.inject({ method: "POST", url: "/v1/runs", payload: { agent: {}, input: 1 } });
    expect(res.statusCode).toBe(400);
  });

  it("creates a run, executes it, and exposes it via GET", async () => {
    const { app } = make([final("done")]);
    const post = await app.inject({ method: "POST", url: "/v1/runs", payload: { agent, input: "hi" } });
    expect(post.statusCode).toBe(202);
    const { id } = post.json<{ id: string }>();
    const body = await waitFor(async () => {
      const r = await app.inject({ method: "GET", url: `/v1/runs/${id}` });
      const j = r.json<{ status: string; output: { text: string }; steps: unknown[] }>();
      return j.status === "completed" ? j : undefined;
    });
    expect(body.output).toEqual({ text: "done" });
    expect(body.steps).toHaveLength(1);
  });

  it("returns 404 for unknown run on GET and stream", async () => {
    const { app } = make([]);
    expect((await app.inject({ method: "GET", url: "/v1/runs/nope" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/runs/nope/stream" })).statusCode).toBe(404);
  });

  it("streams a finished run's steps then closes", async () => {
    const { app, db, executor } = make([final("done")]);
    const agentId = await db.saveAgent(agent);
    const run = await db.createRun({ agentId, input: "hi" });
    await executor.execute(run.id);
    const res = await app.inject({ method: "GET", url: `/v1/runs/${run.id}/stream` });
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const events = res.body
      .split("\n\n")
      .filter(Boolean)
      .map((chunk) => chunk.split("\n").find((l) => l.startsWith("event: "))?.slice(7));
    expect(events).toEqual(["step_completed", "run_completed"]);
  });

  it("streams live events for a run in progress", async () => {
    const { app } = make([final("live")]);
    const post = await app.inject({ method: "POST", url: "/v1/runs", payload: { agent, input: "hi" } });
    const { id } = post.json<{ id: string }>();
    const res = await app.inject({ method: "GET", url: `/v1/runs/${id}/stream` });
    expect(res.body).toContain("event: run_completed");
  });
});

describe("policy + approval endpoints", () => {
  const writeCall: ModelResponse = {
    text: "",
    toolCalls: [{ id: "c1", name: "fs.write", args: { p: "/x" } }],
    usage: { tokensIn: 1, tokensOut: 1 },
    costUsd: 0,
  };
  function governed() {
    const db = createSqliteDb(":memory:");
    const proxy = new ToolProxy({
      fs: new StaticToolProvider([
        { def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" }, handler: async () => ({ text: "written", isError: false }) },
      ]),
    });
    const executor = new RunExecutor({ db, provider: new MockModelProvider([writeCall, final("all done")]), tools: proxy });
    return { db, app: buildApp({ db, executor }) };
  }
  const governedAgent: AgentSpec = { ...agent, allowedTools: ["fs.*"], policyId: "strict" };

  it("rejects an invalid policy body and accepts a valid one", async () => {
    const { app } = governed();
    expect((await app.inject({ method: "PUT", url: "/v1/policies/strict", payload: { rules: [{ nope: 1 }] } })).statusCode).toBe(400);
    const ok = await app.inject({
      method: "PUT",
      url: "/v1/policies/strict",
      payload: { rules: [{ id: "h", name: "h", match: { tool: "fs.write" }, action: "hold" }] },
    });
    expect(ok.statusCode).toBe(204);
  });

  it("holds a risky call, lists it, and resumes the run when approved over HTTP", async () => {
    const { app } = governed();
    await app.inject({
      method: "PUT",
      url: "/v1/policies/strict",
      payload: { rules: [{ id: "h", name: "h", match: { tool: "fs.write" }, action: "hold" }] },
    });
    const { id } = (await app.inject({ method: "POST", url: "/v1/runs", payload: { agent: governedAgent, input: "go" } })).json<{ id: string }>();
    const pending = await waitFor(async () => {
      const r = (await app.inject({ method: "GET", url: "/v1/approvals?status=pending" })).json<Array<{ id: string; runId: string; toolName: string }>>();
      return r.length ? r : undefined;
    });
    expect(pending[0]).toMatchObject({ runId: id, toolName: "fs.write" });
    expect((await app.inject({ method: "GET", url: `/v1/runs/${id}` })).json<{ status: string }>().status).toBe("waiting_approval");

    const res = await app.inject({ method: "POST", url: `/v1/approvals/${pending[0]!.id}/approve`, payload: { decidedBy: "alice" } });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string; decidedBy: string }>()).toMatchObject({ status: "approved", decidedBy: "alice" });
    await waitFor(async () => ((await app.inject({ method: "GET", url: `/v1/runs/${id}` })).json<{ status: string }>().status === "completed" ? true : undefined));

    const again = await app.inject({ method: "POST", url: `/v1/approvals/${pending[0]!.id}/reject`, payload: {} });
    expect(again.statusCode).toBe(409);
  });

  it("returns 404 for an unknown approval and 400 for a bad status filter", async () => {
    const { app } = governed();
    expect((await app.inject({ method: "POST", url: "/v1/approvals/nope/approve", payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/approvals?status=bogus" })).statusCode).toBe(400);
  });

  it("streams approval_requested for a waiting run", async () => {
    const { app, db } = governed();
    await db.putPolicy("strict", [{ id: "h", name: "h", match: { tool: "fs.write" }, action: "hold" }]);
    const { id } = (await app.inject({ method: "POST", url: "/v1/runs", payload: { agent: governedAgent, input: "go" } })).json<{ id: string }>();
    await waitFor(async () => ((await db.listApprovals("pending")).length ? true : undefined));
    // Stream stays open for a waiting run: approve from another task so the response can finish.
    const stream = app.inject({ method: "GET", url: `/v1/runs/${id}/stream` });
    const [approval] = await db.listApprovals("pending");
    await new Promise((r) => setTimeout(r, 50));
    await app.inject({ method: "POST", url: `/v1/approvals/${approval!.id}/approve`, payload: {} });
    const body = (await stream).body;
    expect(body).toContain("event: approval_requested");
    expect(body).toContain("event: approval_decided");
    expect(body).toContain("event: run_completed");
  });
});

describe("agents, threads, schedules", () => {
  function plain(script: Array<ModelResponse | Error> = []) {
    const db = createSqliteDb(":memory:");
    const provider = new MockModelProvider(script);
    const executor = new RunExecutor({ db, provider });
    const now = () => new Date("2026-01-01T00:00:30Z");
    return { db, provider, app: buildApp({ db, executor, now }) };
  }

  it("registers agents, lists them, and runs one by slug", async () => {
    const { app, provider } = plain([final("hi from slug")]);
    expect((await app.inject({ method: "POST", url: "/v1/agents", payload: { slug: "x" } })).statusCode).toBe(400);
    const reg = await app.inject({ method: "POST", url: "/v1/agents", payload: agent });
    expect(reg.statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: "/v1/agents" })).json<AgentSpec[]>().map((a) => a.slug)).toEqual(["a"]);
    const post = await app.inject({ method: "POST", url: "/v1/runs", payload: { agent: "a", input: "hello" } });
    expect(post.statusCode).toBe(202);
    const { id } = post.json<{ id: string }>();
    await waitFor(async () => ((await app.inject({ method: "GET", url: `/v1/runs/${id}` })).json<{ status: string }>().status === "completed" ? true : undefined));
    expect(provider.calls).toHaveLength(1);
  });

  it("returns 404 when running an unregistered slug", async () => {
    const { app } = plain();
    const res = await app.inject({ method: "POST", url: "/v1/runs", payload: { agent: "ghost", input: "x" } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: "unknown_agent" });
  });

  it("groups runs into threads", async () => {
    const { app } = plain([final("one"), final("two")]);
    expect((await app.inject({ method: "GET", url: "/v1/threads/T" })).statusCode).toBe(404);
    for (const input of ["first", "second"]) {
      const { id } = (await app.inject({ method: "POST", url: "/v1/runs", payload: { agent, input, threadId: "T" } })).json<{ id: string }>();
      await waitFor(async () => ((await app.inject({ method: "GET", url: `/v1/runs/${id}` })).json<{ status: string }>().status === "completed" ? true : undefined));
    }
    const thread = (await app.inject({ method: "GET", url: "/v1/threads/T" })).json<{ runs: Array<{ input: string }> }>();
    expect(thread.runs.map((r) => r.input)).toEqual(["first", "second"]);
  });

  it("creates, lists and deletes schedules, validating the cron expression", async () => {
    const { app } = plain();
    const bad = await app.inject({ method: "PUT", url: "/v1/schedules/s", payload: { agent: "a", input: "x", cron: "nope" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: "invalid_cron" });
    expect((await app.inject({ method: "PUT", url: "/v1/schedules/s", payload: { agent: "a" } })).statusCode).toBe(400);

    const ok = await app.inject({ method: "PUT", url: "/v1/schedules/s", payload: { agent: "a", input: "x", cron: "*/5 * * * *" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: "s", enabled: true, nextRunAt: "2026-01-01T00:05:00.000Z" });
    const off = await app.inject({ method: "PUT", url: "/v1/schedules/s", payload: { agent: "a", input: "x", cron: "*/5 * * * *", enabled: false } });
    expect(off.json()).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await app.inject({ method: "GET", url: "/v1/schedules" })).json<unknown[]>()).toHaveLength(1);
    expect((await app.inject({ method: "DELETE", url: "/v1/schedules/s" })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: "/v1/schedules/s" })).statusCode).toBe(404);
  });
});

describe("audit endpoints", () => {
  it("lists events and verifies the chain; 404 when auditing is disabled", async () => {
    const { AuditLog } = await import("@aktoris/telemetry");
    const db = createSqliteDb(":memory:");
    const audit = new AuditLog(db);
    const executor = new RunExecutor({ db, provider: new MockModelProvider([final("x")]), audit });
    const app = buildApp({ db, executor, audit });
    const { id } = (await app.inject({ method: "POST", url: "/v1/runs", payload: { agent, input: "hi" } })).json<{ id: string }>();
    await waitFor(async () => ((await app.inject({ method: "GET", url: `/v1/runs/${id}` })).json<{ status: string }>().status === "completed" ? true : undefined));
    const events = (await app.inject({ method: "GET", url: `/v1/audit?runId=${id}` })).json<Array<{ eventType: string }>>();
    expect(events.map((e) => e.eventType)).toEqual(["run.started", "llm.call", "run.finished"]);
    const head = (await app.inject({ method: "GET", url: "/v1/audit/head" })).json<{ count: number; head: string }>();
    expect(head.count).toBe(3);
    expect(head.head).toMatch(/^[0-9a-f]{64}$/);
    const ok = (await app.inject({ method: "GET", url: "/v1/audit/verify" })).json<{ ok: boolean; count: number; head: string }>();
    expect(ok).toMatchObject({ ok: true, count: 3 });
    const bad = (await app.inject({ method: "GET", url: `/v1/audit/verify?expectedHead=${"0".repeat(64)}` })).json<{ ok: boolean }>();
    expect(bad.ok).toBe(false);
    expect((await app.inject({ method: "GET", url: "/v1/audit/verify?expectedCount=99" })).json<{ ok: boolean }>().ok).toBe(false);

    const plain = buildApp({ db, executor });
    expect((await plain.inject({ method: "GET", url: "/v1/audit/verify" })).statusCode).toBe(404);
    expect((await plain.inject({ method: "GET", url: "/v1/audit/head" })).statusCode).toBe(404);
  });
});
