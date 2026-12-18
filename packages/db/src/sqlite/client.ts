import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { AgentSpec, PolicyRule, type MemoryEntry, type Schedule, type ScheduleSpec, type Approval, type ApprovalStatus, type Run, type RunStatus, type RunStep, type StepStatus, type StepType } from "@aktoris/core";
import type { StoredAgent, StoredMemory, AppendStepInput, CreateApprovalInput, CreateRunInput, Db, RunPatch, StepPatch } from "../adapter";
import { migrate } from "../migrate";
import { agents, approvals, memoryEntries, policies, runs, runSteps, schedules } from "./schema";

const json = (v: unknown): string => JSON.stringify(v ?? null);

function toRun(r: typeof runs.$inferSelect): Run {
  return {
    id: r.id,
    agentId: r.agentId,
    parentRunId: r.parentRunId,
    parentStepKey: r.parentStepKey,
    threadId: r.threadId,
    status: r.status as RunStatus,
    input: JSON.parse(r.inputJson),
    output: r.outputJson === null ? null : JSON.parse(r.outputJson),
    error: r.error,
    costUsd: r.costUsd,
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
  };
}

function toStep(s: typeof runSteps.$inferSelect): RunStep {
  return {
    id: s.id,
    runId: s.runId,
    seq: s.seq,
    type: s.type as StepType,
    idempotencyKey: s.idempotencyKey,
    input: JSON.parse(s.inputJson),
    output: s.outputJson === null ? null : JSON.parse(s.outputJson),
    status: s.status as StepStatus,
    latencyMs: s.latencyMs,
    costUsd: s.costUsd,
    createdAt: s.createdAt,
  };
}

function toSchedule(s: typeof schedules.$inferSelect): Schedule {
  return {
    id: s.id,
    agent: s.agent,
    input: s.input,
    cron: s.cron,
    enabled: s.enabled,
    threadId: s.threadId ?? undefined,
    nextRunAt: s.nextRunAt,
    lastRunAt: s.lastRunAt,
    lastRunId: s.lastRunId,
  };
}

function toApproval(a: typeof approvals.$inferSelect): Approval {
  return {
    id: a.id,
    runId: a.runId,
    stepId: a.stepId,
    toolName: a.toolName,
    args: JSON.parse(a.argsJson),
    reason: a.reason,
    status: a.status,
    decidedBy: a.decidedBy,
    decidedAt: a.decidedAt,
    createdAt: a.createdAt,
  };
}

export function createSqliteDb(path: string): Db {
  const sqlite = new Database(path);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = FULL");
  migrate(sqlite);
  const d = drizzle(sqlite);

  const getRun = async (id: string): Promise<Run | null> => {
    const row = d.select().from(runs).where(eq(runs.id, id)).get();
    return row ? toRun(row) : null;
  };
  const getSchedule = async (id: string): Promise<Schedule | null> => {
    const row = d.select().from(schedules).where(eq(schedules.id, id)).get();
    return row ? toSchedule(row) : null;
  };
  const getApproval = async (id: string): Promise<Approval | null> => {
    const row = d.select().from(approvals).where(eq(approvals.id, id)).get();
    return row ? toApproval(row) : null;
  };
  const getStep = (id: string): RunStep => {
    const row = d.select().from(runSteps).where(eq(runSteps.id, id)).get();
    if (!row) throw new Error(`step not found: ${id}`);
    return toStep(row);
  };

  return {
    async saveAgent(spec) {
      const specJson = json(spec);
      const same = d
        .select()
        .from(agents)
        .where(and(eq(agents.slug, spec.slug), eq(agents.version, spec.version), eq(agents.specJson, specJson)))
        .get();
      if (same) return same.id;
      const id = randomUUID();
      d.insert(agents).values({ id, slug: spec.slug, version: spec.version, specJson: json(spec) }).run();
      return id;
    },
    async getAgent(id) {
      const row = d.select().from(agents).where(eq(agents.id, id)).get();
      return row ? AgentSpec.parse(JSON.parse(row.specJson)) : null;
    },
    async findAgentBySlug(slug) {
      const row = d.select().from(agents).where(eq(agents.slug, slug)).orderBy(desc(agents.version), sql`rowid DESC`).get();
      return row ? { id: row.id, spec: AgentSpec.parse(JSON.parse(row.specJson)) } : null;
    },
    async listAgents(): Promise<StoredAgent[]> {
      return d
        .select()
        .from(agents)
        .orderBy(sql`rowid`)
        .all()
        .map((row) => ({ id: row.id, spec: AgentSpec.parse(JSON.parse(row.specJson)) }));
    },
    async createRun(input: CreateRunInput) {
      const id = randomUUID();
      d.insert(runs)
        .values({
          id,
          agentId: input.agentId,
          parentRunId: input.parentRunId ?? null,
          parentStepKey: input.parentStepKey ?? null,
          threadId: input.threadId ?? null,
          status: input.inline ? "running" : "queued",
          inputJson: json(input.input),
          ...(input.inline ? { leaseOwner: "inline", leaseExpiresAt: Number.MAX_SAFE_INTEGER } : {}),
        })
        .run();
      return (await getRun(id))!;
    },
    getRun,
    async updateRun(id: string, patch: RunPatch) {
      const { output, ...rest } = patch;
      const set: Partial<typeof runs.$inferInsert> = { ...rest };
      if ("output" in patch) set.outputJson = output === null || output === undefined ? null : json(output);
      if (Object.keys(set).length > 0) d.update(runs).set(set).where(eq(runs.id, id)).run();
      const run = await getRun(id);
      if (!run) throw new Error(`run not found: ${id}`);
      return run;
    },
    async listRunsByStatus(statuses) {
      if (statuses.length === 0) return [];
      return d.select().from(runs).where(inArray(runs.status, statuses)).all().map(toRun);
    },
    async appendStep(input: AppendStepInput) {
      const id = randomUUID();
      d.insert(runSteps)
        .values({
          id,
          runId: input.runId,
          seq: input.seq,
          type: input.type,
          idempotencyKey: input.idempotencyKey,
          inputJson: json(input.input),
          status: input.status,
          createdAt: new Date().toISOString(),
        })
        .run();
      return getStep(id);
    },
    async updateStep(id: string, patch: StepPatch) {
      const set: Partial<typeof runSteps.$inferInsert> = {};
      if (patch.status !== undefined) set.status = patch.status;
      if ("output" in patch) set.outputJson = json(patch.output);
      if (patch.latencyMs !== undefined) set.latencyMs = patch.latencyMs;
      if (patch.costUsd !== undefined) set.costUsd = patch.costUsd;
      if (Object.keys(set).length > 0) d.update(runSteps).set(set).where(eq(runSteps.id, id)).run();
      return getStep(id);
    },
    async listSteps(runId) {
      return d.select().from(runSteps).where(eq(runSteps.runId, runId)).orderBy(asc(runSteps.seq)).all().map(toStep);
    },
    async getStepByKey(runId, key) {
      const row = d
        .select()
        .from(runSteps)
        .where(and(eq(runSteps.runId, runId), eq(runSteps.idempotencyKey, key)))
        .get();
      return row ? toStep(row) : null;
    },
    async findChildRun(parentRunId, parentStepKey) {
      const row = d
        .select()
        .from(runs)
        .where(and(eq(runs.parentRunId, parentRunId), eq(runs.parentStepKey, parentStepKey)))
        .get();
      return row ? toRun(row) : null;
    },
    async listRunsByThread(threadId) {
      return d.select().from(runs).where(eq(runs.threadId, threadId)).orderBy(sql`rowid`).all().map(toRun);
    },
    async claimNextRun(owner, leaseMs, now = new Date()) {
      const t = now.getTime();
      const claim = sqlite.transaction((): string | null => {
        const row = sqlite
          .prepare(
            `SELECT id FROM runs
             WHERE status = 'queued' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < ?))
             ORDER BY rowid LIMIT 1`,
          )
          .get(t) as { id: string } | undefined;
        if (!row) return null;
        sqlite
          .prepare("UPDATE runs SET status = 'running', lease_owner = ?, lease_expires_at = ? WHERE id = ?")
          .run(owner, t + leaseMs, row.id);
        return row.id;
      });
      const id = claim.immediate();
      return id ? getRun(id) : null;
    },
    async renewLease(runId, owner, leaseMs, now = new Date()) {
      const res = sqlite
        .prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'")
        .run(now.getTime() + leaseMs, runId, owner);
      return res.changes > 0;
    },
    async requeueRun(runId) {
      const res = sqlite
        .prepare("UPDATE runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'waiting_approval'")
        .run(runId);
      return res.changes > 0;
    },
    async putSchedule(id, spec: ScheduleSpec, nextRunAt) {
      const values = { agent: spec.agent, input: spec.input, cron: spec.cron, enabled: spec.enabled, threadId: spec.threadId ?? null, nextRunAt };
      d.insert(schedules).values({ id, ...values }).onConflictDoUpdate({ target: schedules.id, set: values }).run();
      return (await getSchedule(id)) as Schedule;
    },
    getSchedule,
    async listSchedules() {
      return d.select().from(schedules).orderBy(sql`rowid`).all().map(toSchedule);
    },
    async deleteSchedule(id) {
      return d.delete(schedules).where(eq(schedules.id, id)).run().changes > 0;
    },
    async claimSchedule(id, expected, next, firedAt) {
      const res = d
        .update(schedules)
        .set({ nextRunAt: next, lastRunAt: firedAt })
        .where(and(eq(schedules.id, id), eq(schedules.nextRunAt, expected), eq(schedules.enabled, true)))
        .run();
      return res.changes > 0;
    },
    async setScheduleLastRun(id, runId) {
      d.update(schedules).set({ lastRunId: runId }).where(eq(schedules.id, id)).run();
    },
    async memoryPut(namespace, key, value, embedding, updatedAt) {
      const row = { value, embeddingJson: embedding ? JSON.stringify(embedding) : null, updatedAt };
      d.insert(memoryEntries)
        .values({ namespace, key, ...row })
        .onConflictDoUpdate({ target: [memoryEntries.namespace, memoryEntries.key], set: row })
        .run();
    },
    async memoryGet(namespace, key): Promise<MemoryEntry | null> {
      const r = d.select().from(memoryEntries).where(and(eq(memoryEntries.namespace, namespace), eq(memoryEntries.key, key))).get();
      return r ? { namespace: r.namespace, key: r.key, value: r.value, updatedAt: r.updatedAt } : null;
    },
    async memoryDelete(namespace, key) {
      return d.delete(memoryEntries).where(and(eq(memoryEntries.namespace, namespace), eq(memoryEntries.key, key))).run().changes > 0;
    },
    async memoryList(namespace): Promise<StoredMemory[]> {
      return d
        .select()
        .from(memoryEntries)
        .where(eq(memoryEntries.namespace, namespace))
        .orderBy(sql`rowid`)
        .all()
        .map((r) => ({
          namespace: r.namespace,
          key: r.key,
          value: r.value,
          updatedAt: r.updatedAt,
          embedding: r.embeddingJson ? (JSON.parse(r.embeddingJson) as number[]) : null,
        }));
    },
    async putPolicy(id, rules) {
      const rulesJson = json(rules);
      d.insert(policies).values({ id, name: id, rulesJson }).onConflictDoUpdate({ target: policies.id, set: { rulesJson } }).run();
    },
    async getPolicy(id) {
      const row = d.select().from(policies).where(eq(policies.id, id)).get();
      return row ? PolicyRule.array().parse(JSON.parse(row.rulesJson)) : null;
    },
    async createApproval(input: CreateApprovalInput) {
      const id = randomUUID();
      // One transaction: the run is marked waiting_approval in the same commit as the approval row, so a
      // fast approver can never requeue a run that has not yet been marked as waiting.
      sqlite.transaction(() => {
        d.insert(approvals)
          .values({
            id,
            runId: input.runId,
            stepId: input.stepId,
            toolName: input.toolName,
            argsJson: json(input.args),
            reason: input.reason,
            createdAt: new Date().toISOString(),
          })
          .run();
        d.update(runs).set({ status: "waiting_approval" }).where(eq(runs.id, input.runId)).run();
      }).immediate();
      return getApproval(id) as Promise<Approval>;
    },
    getApproval,
    async getApprovalByStep(stepId) {
      const row = d.select().from(approvals).where(eq(approvals.stepId, stepId)).get();
      return row ? toApproval(row) : null;
    },
    async listApprovals(status?: ApprovalStatus) {
      const q = d.select().from(approvals);
      const rows = status ? q.where(eq(approvals.status, status)).all() : q.all();
      return rows.map(toApproval).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async decideApproval(id, status, decidedBy) {
      // Conditional UPDATE makes the decision atomic: only one caller can move pending -> final.
      const res = d
        .update(approvals)
        .set({ status, decidedBy, decidedAt: new Date().toISOString() })
        .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
        .run();
      if (res.changes === 0) {
        if (!(await getApproval(id))) throw new Error(`approval not found: ${id}`);
        throw new Error(`approval already decided: ${id}`);
      }
      return (await getApproval(id)) as Approval;
    },
    close() {
      sqlite.close();
    },
  };
}
