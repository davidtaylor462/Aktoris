import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";
import { buildApp } from "./app";
import { resumeUnfinished } from "./recovery";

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

describe("startup recovery", () => {
  it("resumes runs left queued or running", async () => {
    const { db, provider, executor } = make([final("recovered")]);
    const agentId = await db.saveAgent(agent);
    const run = await db.createRun({ agentId, input: "x" });
    await db.updateRun(run.id, { status: "running" });
    const resumed = await resumeUnfinished(db, executor);
    expect(resumed).toBe(1);
    await waitFor(async () => ((await db.getRun(run.id))?.status === "completed" ? true : undefined));
    expect(provider.calls).toHaveLength(1);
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
