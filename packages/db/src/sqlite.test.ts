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

describe("policies and approvals", () => {
  it("upserts and reads policy rules", async () => {
    const db = createSqliteDb(":memory:");
    expect(await db.getPolicy("p")).toBeNull();
    const rules = [{ id: "r", name: "r", match: { tool: "x" }, action: "hold" as const }];
    await db.putPolicy("p", rules);
    await db.putPolicy("p", [...rules, { id: "s", name: "s", match: {}, action: "deny" as const }]);
    expect((await db.getPolicy("p"))?.map((r) => r.id)).toEqual(["r", "s"]);
  });

  it("creates, lists, and decides approvals exactly once", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const run = await db.createRun({ agentId, input: "x" });
    const step = await db.appendStep({ runId: run.id, seq: 0, type: "tool_call", idempotencyKey: "k", input: {}, status: "pending" });
    const a = await db.createApproval({ runId: run.id, stepId: step.id, toolName: "fs.write", args: { p: 1 }, reason: "needs review" });
    expect(a.status).toBe("pending");
    expect((await db.getRun(run.id))?.status).toBe("waiting_approval");
    expect((await db.getApprovalByStep(step.id))?.id).toBe(a.id);
    expect((await db.listApprovals("pending")).map((x) => x.id)).toEqual([a.id]);
    const decided = await db.decideApproval(a.id, "approved", "alice");
    expect(decided).toMatchObject({ status: "approved", decidedBy: "alice" });
    await expect(db.decideApproval(a.id, "rejected", "bob")).rejects.toThrow(/already/i);
    expect((await db.getApproval(a.id))?.status).toBe("approved");
    expect(await db.listApprovals("pending")).toEqual([]);
    expect((await db.listApprovals()).length).toBe(1);
  });
});

describe("agent registry", () => {
  it("dedupes identical specs and finds the latest version by slug", async () => {
    const db = createSqliteDb(":memory:");
    const a = await db.saveAgent(spec);
    expect(await db.saveAgent(spec)).toBe(a);
    const v2 = await db.saveAgent({ ...spec, version: 2, systemPrompt: "v2" });
    expect(v2).not.toBe(a);
    expect((await db.findAgentBySlug("a"))?.id).toBe(v2);
    expect((await db.findAgentBySlug("a"))?.spec.version).toBe(2);
    expect(await db.findAgentBySlug("zzz")).toBeNull();
    expect((await db.listAgents()).map((x) => x.spec.version).sort()).toEqual([1, 2]);
  });
});

describe("run queue", () => {
  async function seed() {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    return { db, agentId };
  }
  const at = (ms: number) => new Date(1_700_000_000_000 + ms);

  it("claims queued runs once, oldest first, marking them running with a lease", async () => {
    const { db, agentId } = await seed();
    const r1 = await db.createRun({ agentId, input: "1" });
    const r2 = await db.createRun({ agentId, input: "2" });
    const c1 = await db.claimNextRun("w1", 1000, at(0));
    expect(c1?.id).toBe(r1.id);
    expect(c1?.status).toBe("running");
    expect((await db.claimNextRun("w2", 1000, at(0)))?.id).toBe(r2.id);
    expect(await db.claimNextRun("w3", 1000, at(0))).toBeNull();
  });

  it("re-claims a running run only after its lease expires; renewing extends it", async () => {
    const { db, agentId } = await seed();
    const r = await db.createRun({ agentId, input: "x" });
    await db.claimNextRun("w1", 1000, at(0));
    expect(await db.claimNextRun("w2", 1000, at(999))).toBeNull();
    expect(await db.renewLease(r.id, "w1", 1000, at(900))).toBe(true);
    expect(await db.renewLease(r.id, "someone-else", 1000, at(900))).toBe(false);
    expect(await db.claimNextRun("w2", 1000, at(1500))).toBeNull(); // renewed to 1900
    expect((await db.claimNextRun("w2", 1000, at(2000)))?.id).toBe(r.id);
  });

  it("treats a running run with no lease (pre-queue data) as claimable, but never terminal or waiting runs", async () => {
    const { db, agentId } = await seed();
    const a = await db.createRun({ agentId, input: "a" });
    await db.updateRun(a.id, { status: "running" });
    const b = await db.createRun({ agentId, input: "b" });
    await db.updateRun(b.id, { status: "waiting_approval" });
    const c = await db.createRun({ agentId, input: "c" });
    await db.updateRun(c.id, { status: "completed" });
    expect((await db.claimNextRun("w", 1000, at(0)))?.id).toBe(a.id);
    expect(await db.claimNextRun("w", 1000, at(0))).toBeNull();
  });

  it("requeueRun only moves waiting_approval runs, and clears the lease", async () => {
    const { db, agentId } = await seed();
    const r = await db.createRun({ agentId, input: "x" });
    await db.claimNextRun("w1", 1000, at(0));
    expect(await db.requeueRun(r.id)).toBe(false); // running
    await db.updateRun(r.id, { status: "waiting_approval" });
    expect(await db.requeueRun(r.id)).toBe(true);
    expect(await db.requeueRun(r.id)).toBe(false);
    expect((await db.claimNextRun("w2", 1000, at(1)))?.id).toBe(r.id);
  });
});

describe("child runs and threads", () => {
  it("finds a child by (parent, step key) and refuses duplicates", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const parent = await db.createRun({ agentId, input: "p" });
    const child = await db.createRun({ agentId, input: "c", parentRunId: parent.id, parentStepKey: "k1" });
    expect(child.parentStepKey).toBe("k1");
    expect((await db.findChildRun(parent.id, "k1"))?.id).toBe(child.id);
    expect(await db.findChildRun(parent.id, "other")).toBeNull();
    await expect(db.createRun({ agentId, input: "dup", parentRunId: parent.id, parentStepKey: "k1" })).rejects.toThrow();
  });
  it("lists thread runs in creation order", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const a = await db.createRun({ agentId, input: "1", threadId: "t" });
    await db.createRun({ agentId, input: "other", threadId: "u" });
    const b = await db.createRun({ agentId, input: "2", threadId: "t" });
    expect((await db.listRunsByThread("t")).map((r) => r.id)).toEqual([a.id, b.id]);
  });
});

describe("schedules", () => {
  const sched = { agent: "a", input: "tick", cron: "* * * * *", enabled: true };
  it("upserts, lists, and deletes", async () => {
    const db = createSqliteDb(":memory:");
    const s = await db.putSchedule("s1", sched, "2026-01-01T00:01:00.000Z");
    expect(s).toMatchObject({ id: "s1", nextRunAt: "2026-01-01T00:01:00.000Z", lastRunAt: null });
    await db.putSchedule("s1", { ...sched, input: "changed" }, "2026-01-01T00:02:00.000Z");
    expect((await db.getSchedule("s1"))?.input).toBe("changed");
    expect(await db.listSchedules()).toHaveLength(1);
    expect(await db.deleteSchedule("s1")).toBe(true);
    expect(await db.deleteSchedule("s1")).toBe(false);
  });
  it("claimSchedule is compare-and-set: only one caller wins a given tick", async () => {
    const db = createSqliteDb(":memory:");
    await db.putSchedule("s", sched, "2026-01-01T00:01:00.000Z");
    const win = await db.claimSchedule("s", "2026-01-01T00:01:00.000Z", "2026-01-01T00:02:00.000Z", "2026-01-01T00:01:05.000Z");
    const lose = await db.claimSchedule("s", "2026-01-01T00:01:00.000Z", "2026-01-01T00:02:00.000Z", "2026-01-01T00:01:05.000Z");
    expect([win, lose]).toEqual([true, false]);
    expect(await db.getSchedule("s")).toMatchObject({ nextRunAt: "2026-01-01T00:02:00.000Z", lastRunAt: "2026-01-01T00:01:05.000Z" });
    await db.setScheduleLastRun("s", "run-1");
    expect((await db.getSchedule("s"))?.lastRunId).toBe("run-1");
  });
  it("does not claim a disabled schedule", async () => {
    const db = createSqliteDb(":memory:");
    await db.putSchedule("s", { ...sched, enabled: false }, "2026-01-01T00:01:00.000Z");
    expect(await db.claimSchedule("s", "2026-01-01T00:01:00.000Z", null, "x")).toBe(false);
  });
});

describe("memory entries", () => {
  it("upserts per (namespace, key), isolates namespaces, and round-trips embeddings", async () => {
    const db = createSqliteDb(":memory:");
    await db.memoryPut("ns1", "k", "v1", [0.1, 0.2], "t1");
    await db.memoryPut("ns1", "k", "v2", [0.3, 0.4], "t2");
    await db.memoryPut("ns2", "k", "other", null, "t3");
    expect(await db.memoryGet("ns1", "k")).toEqual({ namespace: "ns1", key: "k", value: "v2", updatedAt: "t2" });
    expect(await db.memoryGet("ns2", "k")).toMatchObject({ value: "other" });
    expect(await db.memoryGet("ns3", "k")).toBeNull();
    const list = await db.memoryList("ns1");
    expect(list).toHaveLength(1);
    expect(list[0]?.embedding).toEqual([0.3, 0.4]);
    expect((await db.memoryList("ns2"))[0]?.embedding).toBeNull();
    expect(await db.memoryDelete("ns1", "k")).toBe(true);
    expect(await db.memoryDelete("ns1", "k")).toBe(false);
  });
});

describe("inline child runs", () => {
  it("are created running under a non-expiring parent lease, so no worker can claim them", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const parent = await db.createRun({ agentId, input: "p" });
    const child = await db.createRun({ agentId, input: "c", parentRunId: parent.id, parentStepKey: "k", inline: true });
    expect(child.status).toBe("running");
    expect(await db.claimNextRun("w", 1000, new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000))).toMatchObject({ id: parent.id });
    expect(await db.claimNextRun("w", 1000, new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000))).toBeNull();
  });
  it("become claimable again once requeued after waiting for approval", async () => {
    const db = createSqliteDb(":memory:");
    const agentId = await db.saveAgent(spec);
    const child = await db.createRun({ agentId, input: "c", inline: true });
    await db.updateRun(child.id, { status: "waiting_approval" });
    expect(await db.requeueRun(child.id)).toBe(true);
    expect((await db.claimNextRun("w", 1000))?.id).toBe(child.id);
  });
});
