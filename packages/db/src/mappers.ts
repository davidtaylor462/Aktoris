import type { Approval, AuditEvent, Run, RunStatus, RunStep, Schedule, StepStatus, StepType } from "@aktoris/core";
import type { approvals, auditEvents, runs, runSteps, schedules } from "./sqlite/schema";

// Row mappers shared by every Db implementation. The Postgres tables have the same columns as the SQLite ones
// (plus bookkeeping columns, which structural typing ignores), so one mapper serves both.
export function toRun(r: typeof runs.$inferSelect): Run {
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

export function toStep(s: typeof runSteps.$inferSelect): RunStep {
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

export function toSchedule(s: typeof schedules.$inferSelect): Schedule {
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

export function toAudit(a: typeof auditEvents.$inferSelect): AuditEvent {
  return {
    id: a.id,
    runId: a.runId,
    actor: a.actor,
    eventType: a.eventType,
    payload: JSON.parse(a.payloadJson),
    prevHash: a.prevHash,
    hash: a.hash,
    timestamp: a.timestamp,
  };
}

export function toApproval(a: typeof approvals.$inferSelect): Approval {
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

