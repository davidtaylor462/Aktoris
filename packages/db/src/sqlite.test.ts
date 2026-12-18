import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSpec } from "@aktoris/core";
import { createSqliteDb } from "./index";

const spec: AgentSpec = {
  slug: "a",
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: "hi",
  allowedTools: [],
};

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("sqlite Db", () => {
  it("roundtrips agent and run", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    expect(await db.getAgent(agentId)).toEqual(spec);
    const run = await db.createRun({ agentId, input: "hello" });
    expect(run.status).toBe("queued");
    expect(await db.getRun(run.id)).toEqual(run);
    const updated = await db.updateRun(run.id, { status: "running", tokensIn: 5 });
    expect(updated.status).toBe("running");
    expect(updated.tokensIn).toBe(5);
    expect((await db.listRunsByStatus(["running"])).map((r) => r.id)).toEqual([run.id]);
    expect(await db.getRun("nope")).toBeNull();
  });

  it("returns steps in seq order and finds by key", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const run = await db.createRun({ agentId, input: "x" });
    await db.appendStep({ runId: run.id, seq: 1, type: "llm_call", idempotencyKey: "k1", input: {}, status: "running" });
    await db.appendStep({ runId: run.id, seq: 0, type: "llm_call", idempotencyKey: "k0", input: {}, status: "completed" });
    expect((await db.listSteps(run.id)).map((s) => s.seq)).toEqual([0, 1]);
    expect((await db.getStepByKey(run.id, "k1"))?.seq).toBe(1);
    expect(await db.getStepByKey(run.id, "zzz")).toBeNull();
    const s = (await db.getStepByKey(run.id, "k1"))!;
    const done = await db.updateStep(s.id, { status: "completed", output: { a: 1 }, latencyMs: 3, costUsd: 0.5 });
    expect(done.output).toEqual({ a: 1 });
    expect(done.costUsd).toBe(0.5);
  });

  it("rejects duplicate (runId, seq) and duplicate idempotency key", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const run = await db.createRun({ agentId, input: "x" });
    const base = { runId: run.id, type: "llm_call" as const, input: {}, status: "running" as const };
    await db.appendStep({ ...base, seq: 0, idempotencyKey: "a" });
    await expect(db.appendStep({ ...base, seq: 0, idempotencyKey: "b" })).rejects.toThrow();
    await expect(db.appendStep({ ...base, seq: 1, idempotencyKey: "a" })).rejects.toThrow();
  });

  it("persists across reopen of a file database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aktoris-db-"));
    dirs.push(dir);
    const path = join(dir, "t.db");
    const db1 = createSqliteDb(path);
    const agentId = await db1.saveAgent(spec);
    const run = await db1.createRun({ agentId, input: "persist" });
    db1.close();
    const db2 = createSqliteDb(path);
    expect((await db2.getRun(run.id))?.input).toBe("persist");
    db2.close();
  });
});
