import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { loadMcpConfig } from "./config";
import { startServer, type StartedServer } from "./server";

const usage = { tokensIn: 1, tokensOut: 1 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0 });
const callTool = (name: string, args: Record<string, unknown> = {}): ModelResponse => ({ text: "", toolCalls: [{ id: "c", name, args }], usage, costUsd: 0 });
const agent: AgentSpec = { slug: "ops", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s", allowedTools: ["fs.*"], policyId: "hold" };

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "aktoris-srv-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function until<T>(fn: () => Promise<T | undefined>, ms = 4000): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out");
}
const writes: string[] = [];
const tools = new ToolProxy({
  fs: new StaticToolProvider([{ def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" }, handler: async () => (writes.push("w"), { text: "ok", isError: false }) }]),
});
const boot = async (dbPath: string, script: ModelResponse[], extra: Partial<Parameters<typeof startServer>[0]> = {}): Promise<StartedServer> => {
  const s = await startServer({ dbPath, port: 0, router: createRouter({ mock: new MockModelProvider(script) }), tools, workerPollMs: 20, schedulerPollMs: 20, ...extra });
  cleanup.push(() => s.close());
  return s;
};
const getRun = async (s: StartedServer, id: string) => (await fetch(`${s.url}/v1/runs/${id}`)).json() as Promise<{ status: string; output?: { text: string } }>;

describe("startServer", () => {
  it("a run waiting for approval survives a full restart and completes once approved", async () => {
    const db = join(tmp(), "a.db");
    writes.length = 0;
    const s1 = await boot(db, [callTool("fs.write")]);
    await fetch(`${s1.url}/v1/policies/hold`, { ...json({ rules: [{ id: "h", name: "h", match: { tool: "fs.write" }, action: "hold" }] }), method: "PUT" });
    const { id } = (await (await fetch(`${s1.url}/v1/runs`, json({ agent, input: "go" }))).json()) as { id: string };
    await until(async () => ((await getRun(s1, id)).status === "waiting_approval" ? true : undefined));
    await s1.close();

    const s2 = await boot(db, [say("finished")]);
    expect((await getRun(s2, id)).status).toBe("waiting_approval");
    const [approval] = (await (await fetch(`${s2.url}/v1/approvals?status=pending`)).json()) as Array<{ id: string }>;
    expect((await fetch(`${s2.url}/v1/approvals/${approval!.id}/approve`, json({ decidedBy: "alice" }))).status).toBe(200);
    const done = await until(async () => {
      const r = await getRun(s2, id);
      return r.status === "completed" ? r : undefined;
    });
    expect(done.output).toEqual({ text: "finished" });
    expect(writes).toHaveLength(1);
  });

  it("resumes a run a crashed process left running", async () => {
    const dbPath = join(tmp(), "b.db");
    const seed = createSqliteDb(dbPath);
    const agentId = await seed.saveAgent({ ...agent, policyId: undefined });
    const run = await seed.createRun({ agentId, input: "orphan" });
    await seed.claimNextRun("crashed-process", 1); // leased for 1ms, never finished
    seed.close();
    await new Promise((r) => setTimeout(r, 10));
    const s = await boot(dbPath, [say("recovered")]);
    const done = await until(async () => ((await getRun(s, run.id)).status === "completed" ? true : undefined));
    expect(done).toBe(true);
  });

  it("fires a due cron schedule end to end", async () => {
    const dbPath = join(tmp(), "c.db");
    const s = await boot(dbPath, [say("digest ready")]);
    await fetch(`${s.url}/v1/agents`, json({ ...agent, policyId: undefined }));
    const side = createSqliteDb(dbPath);
    await side.putSchedule("morning", { agent: "ops", input: "summarize overnight", cron: "0 9 * * *", enabled: true }, "2020-01-01T09:00:00.000Z");
    const fired = await until(async () => {
      const sched = await side.getSchedule("morning");
      return sched?.lastRunId ?? undefined;
    });
    const done = await until(async () => {
      const r = await getRun(s, fired);
      return r.status === "completed" ? r : undefined;
    });
    expect(done.output).toEqual({ text: "digest ready" });
    side.close();
  });
});

describe("loadMcpConfig", () => {
  it('reserves the "aktoris" server name for built-in tools', () => {
    const path = join(tmp(), "mcp.json");
    writeFileSync(path, JSON.stringify({ servers: { aktoris: { command: "x" } } }));
    expect(() => loadMcpConfig(path)).toThrow(/reserved/);
  });
});
