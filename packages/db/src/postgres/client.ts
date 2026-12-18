import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { AgentSpec, PolicyRule, type Approval, type ApprovalStatus, type MemoryEntry, type Run, type RunStep, type Schedule, type ScheduleSpec } from "@aktoris/core";
import type { AppendStepInput, AuditDraft, CreateApprovalInput, CreateRunInput, Db, RunPatch, StepPatch, StoredAgent, StoredMemory } from "../adapter";
import { rekey, stepsToCopy } from "../fork";
import { toApproval, toAudit, toRun, toSchedule, toStep } from "../mappers";
import { POSTGRES_DDL } from "./migrate";
import { agents, approvals, auditEvents, memoryEntries, policies, runs, runSteps, schedules } from "./schema";

export type PgDb = PgDatabase<PgQueryResultHKT>;

const json = (v: unknown): string => JSON.stringify(v ?? null);
/** Arbitrary constants for pg_advisory_xact_lock: one serializes audit appends, one serializes migrations. */
const AUDIT_LOCK = 7_243_001;
const MIGRATE_LOCK = 7_243_002;

/**
 * The PostgreSQL implementation of `Db`, written against drizzle's driver-agnostic `PgDatabase` so the same
 * code runs on node-postgres in production and on PGlite in tests.
 */
export async function createPgDb(d: PgDb, close: () => Promise<void>): Promise<Db> {
  await d.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATE_LOCK})`);
    for (const stmt of POSTGRES_DDL) await tx.execute(sql.raw(stmt));
  });

  const getRun = async (id: string): Promise<Run | null> => {
    const [row] = await d.select().from(runs).where(eq(runs.id, id));
    return row ? toRun(row) : null;
  };
  const getSchedule = async (id: string): Promise<Schedule | null> => {
    const [row] = await d.select().from(schedules).where(eq(schedules.id, id));
    return row ? toSchedule(row) : null;
  };
  const getApproval = async (id: string): Promise<Approval | null> => {
    const [row] = await d.select().from(approvals).where(eq(approvals.id, id));
    return row ? toApproval(row) : null;
  };
  const getStep = async (id: string): Promise<RunStep> => {
    const [row] = await d.select().from(runSteps).where(eq(runSteps.id, id));
    if (!row) throw new Error(`step not found: ${id}`);
    return toStep(row);
  };

  return {
    async saveAgent(spec) {
      const specJson = json(spec);
      const [same] = await d
        .select()
        .from(agents)
        .where(and(eq(agents.slug, spec.slug), eq(agents.version, spec.version), eq(agents.specJson, specJson)));
      if (same) return same.id;
      const id = randomUUID();
      await d.insert(agents).values({ id, slug: spec.slug, version: spec.version, specJson });
      return id;
    },
    async getAgent(id) {
      const [row] = await d.select().from(agents).where(eq(agents.id, id));
      return row ? AgentSpec.parse(JSON.parse(row.specJson)) : null;
    },
    async findAgentBySlug(slug) {
      const [row] = await d.select().from(agents).where(eq(agents.slug, slug)).orderBy(desc(agents.version), desc(agents.ord)).limit(1);
      return row ? { id: row.id, spec: AgentSpec.parse(JSON.parse(row.specJson)) } : null;
    },
    async listAgents(): Promise<StoredAgent[]> {
      const rows = await d.select().from(agents).orderBy(asc(agents.ord));
      return rows.map((row) => ({ id: row.id, spec: AgentSpec.parse(JSON.parse(row.specJson)) }));
    },
    async createRun(input: CreateRunInput) {
      const id = randomUUID();
      const [row] = await d
        .insert(runs)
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
        .returning();
      return toRun(row!);
    },
    getRun,
    async updateRun(id: string, patch: RunPatch) {
      const { output, ...rest } = patch;
      const set: Partial<typeof runs.$inferInsert> = { ...rest };
      if ("output" in patch) set.outputJson = output === null || output === undefined ? null : json(output);
      if (Object.keys(set).length > 0) await d.update(runs).set(set).where(eq(runs.id, id));
      const run = await getRun(id);
      if (!run) throw new Error(`run not found: ${id}`);
      return run;
    },
    async listRunsByStatus(statuses) {
      if (statuses.length === 0) return [];
      const rows = await d.select().from(runs).where(inArray(runs.status, statuses)).orderBy(asc(runs.ord));
      return rows.map(toRun);
    },
    async appendStep(input: AppendStepInput) {
      const [row] = await d
        .insert(runSteps)
        .values({
          id: randomUUID(),
          runId: input.runId,
          seq: input.seq,
          type: input.type,
          idempotencyKey: input.idempotencyKey,
          inputJson: json(input.input),
          status: input.status,
          createdAt: new Date().toISOString(),
        })
        .returning();
      return toStep(row!);
    },
    async updateStep(id: string, patch: StepPatch) {
      const set: Partial<typeof runSteps.$inferInsert> = {};
      if (patch.status !== undefined) set.status = patch.status;
      if ("output" in patch) set.outputJson = json(patch.output);
      if (patch.latencyMs !== undefined) set.latencyMs = patch.latencyMs;
      if (patch.costUsd !== undefined) set.costUsd = patch.costUsd;
      if (Object.keys(set).length > 0) await d.update(runSteps).set(set).where(eq(runSteps.id, id));
      return getStep(id);
    },
    async listSteps(runId) {
      return (await d.select().from(runSteps).where(eq(runSteps.runId, runId)).orderBy(asc(runSteps.seq))).map(toStep);
    },
    async getStepByKey(runId, key) {
      const [row] = await d.select().from(runSteps).where(and(eq(runSteps.runId, runId), eq(runSteps.idempotencyKey, key)));
      return row ? toStep(row) : null;
    },
    async findChildRun(parentRunId, parentStepKey) {
      const [row] = await d.select().from(runs).where(and(eq(runs.parentRunId, parentRunId), eq(runs.parentStepKey, parentStepKey)));
      return row ? toRun(row) : null;
    },
    async listRunsByThread(threadId) {
      return (await d.select().from(runs).where(eq(runs.threadId, threadId)).orderBy(asc(runs.ord))).map(toRun);
    },
    async listRuns(opts = {}) {
      const conds = [
        ...(opts.statuses ? [inArray(runs.status, opts.statuses)] : []),
        ...(opts.topLevelOnly ? [isNull(runs.parentRunId)] : []),
      ];
      const q = d.select().from(runs);
      const filtered = conds.length > 0 ? q.where(and(...conds)) : q;
      const rows = await filtered.orderBy(desc(runs.ord)).limit(opts.limit ?? 1_000_000_000).offset(opts.offset ?? 0);
      return rows.map(toRun);
    },
    async listChildRuns(parentRunId) {
      return (await d.select().from(runs).where(eq(runs.parentRunId, parentRunId)).orderBy(asc(runs.ord))).map(toRun);
    },
    async forkRun(input) {
      const newId = randomUUID();
      await d.transaction(async (tx) => {
        const [source] = await tx.select().from(runs).where(eq(runs.id, input.sourceRunId));
        if (!source) throw new Error(`fork: run not found: ${input.sourceRunId}`);
        const steps = (await tx.select().from(runSteps).where(eq(runSteps.runId, source.id)).orderBy(asc(runSteps.seq))).map(toStep);
        const copy = stepsToCopy(steps, input.fromSeq);
        await tx.insert(runs).values({ id: newId, agentId: input.agentId, threadId: source.threadId, status: "queued", inputJson: json(input.input) });
        if (copy.length > 0) {
          await tx.insert(runSteps).values(
            copy.map((s) => ({
              id: randomUUID(),
              runId: newId,
              seq: s.seq,
              type: s.type,
              idempotencyKey: rekey(s.idempotencyKey, source.id, newId),
              inputJson: json(s.input),
              outputJson: s.output === null ? null : json(s.output),
              status: s.status,
              latencyMs: s.latencyMs,
              costUsd: s.costUsd,
              createdAt: s.createdAt,
            })),
          );
        }
      });
      return (await getRun(newId))!;
    },
    async listPolicies() {
      const rows = await d.select().from(policies).orderBy(asc(policies.id));
      return rows.map((row) => ({ id: row.id, rules: PolicyRule.array().parse(JSON.parse(row.rulesJson)) }));
    },
    async claimNextRun(owner, leaseMs, now = new Date()) {
      const t = now.getTime();
      // FOR UPDATE SKIP LOCKED: concurrent workers (even on other machines) each lock a different row.
      return d.transaction(async (tx) => {
        const [pick] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(or(eq(runs.status, "queued"), and(eq(runs.status, "running"), or(isNull(runs.leaseExpiresAt), lt(runs.leaseExpiresAt, t)))))
          .orderBy(asc(runs.ord))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!pick) return null;
        const [row] = await tx.update(runs).set({ status: "running", leaseOwner: owner, leaseExpiresAt: t + leaseMs }).where(eq(runs.id, pick.id)).returning();
        return toRun(row!);
      });
    },
    async renewLease(runId, owner, leaseMs, now = new Date()) {
      const res = await d
        .update(runs)
        .set({ leaseExpiresAt: now.getTime() + leaseMs })
        .where(and(eq(runs.id, runId), eq(runs.leaseOwner, owner), eq(runs.status, "running")))
        .returning({ id: runs.id });
      return res.length > 0;
    },
    async requeueRun(runId) {
      const res = await d
        .update(runs)
        .set({ status: "queued", leaseOwner: null, leaseExpiresAt: null })
        .where(and(eq(runs.id, runId), eq(runs.status, "waiting_approval")))
        .returning({ id: runs.id });
      return res.length > 0;
    },
    async putSchedule(id, spec: ScheduleSpec, nextRunAt) {
      const values = { agent: spec.agent, input: spec.input, cron: spec.cron, enabled: spec.enabled, threadId: spec.threadId ?? null, nextRunAt };
      await d.insert(schedules).values({ id, ...values }).onConflictDoUpdate({ target: schedules.id, set: values });
      return (await getSchedule(id)) as Schedule;
    },
    getSchedule,
    async listSchedules() {
      return (await d.select().from(schedules).orderBy(asc(schedules.ord))).map(toSchedule);
    },
    async deleteSchedule(id) {
      return (await d.delete(schedules).where(eq(schedules.id, id)).returning({ id: schedules.id })).length > 0;
    },
    async claimSchedule(id, expected, next, firedAt) {
      const res = await d
        .update(schedules)
        .set({ nextRunAt: next, lastRunAt: firedAt })
        .where(and(eq(schedules.id, id), eq(schedules.nextRunAt, expected), eq(schedules.enabled, true)))
        .returning({ id: schedules.id });
      return res.length > 0;
    },
    async setScheduleLastRun(id, runId) {
      await d.update(schedules).set({ lastRunId: runId }).where(eq(schedules.id, id));
    },
    async memoryPut(namespace, key, value, embedding, updatedAt) {
      const row = { value, embeddingJson: embedding ? JSON.stringify(embedding) : null, updatedAt };
      await d
        .insert(memoryEntries)
        .values({ namespace, key, ...row })
        .onConflictDoUpdate({ target: [memoryEntries.namespace, memoryEntries.key], set: row });
    },
    async memoryGet(namespace, key): Promise<MemoryEntry | null> {
      const [r] = await d.select().from(memoryEntries).where(and(eq(memoryEntries.namespace, namespace), eq(memoryEntries.key, key)));
      return r ? { namespace: r.namespace, key: r.key, value: r.value, updatedAt: r.updatedAt } : null;
    },
    async memoryDelete(namespace, key) {
      const res = await d
        .delete(memoryEntries)
        .where(and(eq(memoryEntries.namespace, namespace), eq(memoryEntries.key, key)))
        .returning({ key: memoryEntries.key });
      return res.length > 0;
    },
    async memoryList(namespace): Promise<StoredMemory[]> {
      const rows = await d.select().from(memoryEntries).where(eq(memoryEntries.namespace, namespace)).orderBy(asc(memoryEntries.ord));
      return rows.map((r) => ({
        namespace: r.namespace,
        key: r.key,
        value: r.value,
        updatedAt: r.updatedAt,
        embedding: r.embeddingJson ? (JSON.parse(r.embeddingJson) as number[]) : null,
      }));
    },
    async appendAudit(draft: AuditDraft, hash) {
      const payloadJson = json(draft.payload);
      // A transaction-scoped advisory lock serializes writers across every connection and process, so reading the
      // head and inserting behind it can never fork the chain. It is released on commit or rollback.
      return d.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${AUDIT_LOCK})`);
        const [head] = await tx.select({ hash: auditEvents.hash }).from(auditEvents).orderBy(desc(auditEvents.ord)).limit(1);
        const prevHash = head?.hash ?? null;
        const [row] = await tx
          .insert(auditEvents)
          .values({
            id: draft.id,
            runId: draft.runId,
            actor: draft.actor,
            eventType: draft.eventType,
            payloadJson,
            prevHash,
            hash: hash(prevHash),
            timestamp: draft.timestamp,
          })
          .returning();
        return toAudit(row!);
      });
    },
    async listAudit(opts = {}) {
      const q = d.select().from(auditEvents);
      const filtered = opts.runId ? q.where(eq(auditEvents.runId, opts.runId)) : q;
      const rows = await filtered
        .orderBy(asc(auditEvents.ord))
        .limit(opts.limit ?? 1_000_000_000)
        .offset(opts.offset ?? 0);
      return rows.map(toAudit);
    },
    async auditHead() {
      const [count] = await d.select({ n: sql<number>`count(*)::int` }).from(auditEvents);
      const [last] = await d.select({ hash: auditEvents.hash }).from(auditEvents).orderBy(desc(auditEvents.ord)).limit(1);
      return last ? { count: count?.n ?? 0, hash: last.hash } : null;
    },
    async putPolicy(id, rules) {
      const rulesJson = json(rules);
      await d.insert(policies).values({ id, name: id, rulesJson }).onConflictDoUpdate({ target: policies.id, set: { rulesJson } });
    },
    async getPolicy(id) {
      const [row] = await d.select().from(policies).where(eq(policies.id, id));
      return row ? PolicyRule.array().parse(JSON.parse(row.rulesJson)) : null;
    },
    async createApproval(input: CreateApprovalInput) {
      const id = randomUUID();
      // One transaction: the run is marked waiting_approval in the same commit as the approval row.
      await d.transaction(async (tx) => {
        await tx.insert(approvals).values({
          id,
          runId: input.runId,
          stepId: input.stepId,
          toolName: input.toolName,
          argsJson: json(input.args),
          reason: input.reason,
          createdAt: new Date().toISOString(),
        });
        await tx.update(runs).set({ status: "waiting_approval" }).where(eq(runs.id, input.runId));
      });
      return (await getApproval(id)) as Approval;
    },
    getApproval,
    async getApprovalByStep(stepId) {
      const [row] = await d.select().from(approvals).where(eq(approvals.stepId, stepId));
      return row ? toApproval(row) : null;
    },
    async listApprovals(status?: ApprovalStatus) {
      const q = d.select().from(approvals);
      const rows = await (status ? q.where(eq(approvals.status, status)) : q);
      return rows.map(toApproval).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async decideApproval(id, status, decidedBy) {
      // Conditional UPDATE: only one caller can move pending -> final.
      const res = await d
        .update(approvals)
        .set({ status, decidedBy, decidedAt: new Date().toISOString() })
        .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
        .returning({ id: approvals.id });
      if (res.length === 0) {
        if (!(await getApproval(id))) throw new Error(`approval not found: ${id}`);
        throw new Error(`approval already decided: ${id}`);
      }
      return (await getApproval(id)) as Approval;
    },
    close: close as unknown as Db["close"],
  };
}
