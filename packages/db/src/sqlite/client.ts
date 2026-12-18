import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { and, asc, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { AgentSpec, PolicyRule, type Approval, type ApprovalStatus, type Run, type RunStatus, type RunStep, type StepStatus, type StepType } from "@aktoris/core";
import type { AppendStepInput, CreateApprovalInput, CreateRunInput, Db, RunPatch, StepPatch } from "../adapter";
import { migrate } from "../migrate";
import { agents, approvals, policies, runs, runSteps } from "./schema";

const json = (v: unknown): string => JSON.stringify(v ?? null);

function toRun(r: typeof runs.$inferSelect): Run {
  return {
    id: r.id,
    agentId: r.agentId,
    parentRunId: r.parentRunId,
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
      const id = randomUUID();
      d.insert(agents).values({ id, slug: spec.slug, version: spec.version, specJson: json(spec) }).run();
      return id;
    },
    async getAgent(id) {
      const row = d.select().from(agents).where(eq(agents.id, id)).get();
      return row ? AgentSpec.parse(JSON.parse(row.specJson)) : null;
    },
    async createRun(input: CreateRunInput) {
      const id = randomUUID();
      d.insert(runs)
        .values({
          id,
          agentId: input.agentId,
          parentRunId: input.parentRunId ?? null,
          threadId: input.threadId ?? null,
          status: "queued",
          inputJson: json(input.input),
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
