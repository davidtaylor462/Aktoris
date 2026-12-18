import { z } from "zod";

export const RunStatus = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
  "budget_exceeded",
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const StepType = z.enum(["llm_call", "tool_call", "policy_check", "approval_gate", "handoff", "memory_op"]);
export type StepType = z.infer<typeof StepType>;

export const StepStatus = z.enum(["pending", "running", "completed", "failed"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const Run = z.object({
  id: z.string(),
  agentId: z.string(),
  parentRunId: z.string().nullable(),
  /** Idempotency key of the parent step that spawned this run (null for top-level runs). */
  parentStepKey: z.string().nullable(),
  threadId: z.string().nullable(),
  status: RunStatus,
  input: z.unknown(),
  output: z.unknown().nullable(),
  error: z.string().nullable(),
  costUsd: z.number(),
  tokensIn: z.number().int(),
  tokensOut: z.number().int(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export type Run = z.infer<typeof Run>;

/** A run as the HTTP API returns it: the stored run plus the human-readable agent it ran. */
export const RunView = Run.extend({ agentSlug: z.string().nullable().default(null) });
export type RunView = z.infer<typeof RunView>;

export const RunStep = z.object({
  id: z.string(),
  runId: z.string(),
  seq: z.number().int().nonnegative(),
  type: StepType,
  idempotencyKey: z.string(),
  input: z.unknown(),
  output: z.unknown().nullable(),
  status: StepStatus,
  latencyMs: z.number().int().nullable(),
  costUsd: z.number(),
  createdAt: z.string(),
});
export type RunStep = z.infer<typeof RunStep>;

export const ApprovalStatus = z.enum(["pending", "approved", "rejected", "expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const Approval = z.object({
  id: z.string(),
  runId: z.string(),
  stepId: z.string(),
  toolName: z.string(),
  args: z.unknown(),
  reason: z.string().nullable(),
  status: ApprovalStatus,
  decidedBy: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type Approval = z.infer<typeof Approval>;

/** Events emitted by the executor and streamed over SSE. */
export const RunEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("step_started"), runId: z.string(), step: RunStep }),
  z.object({ type: z.literal("step_completed"), runId: z.string(), step: RunStep }),
  z.object({ type: z.literal("approval_requested"), runId: z.string(), approval: Approval }),
  z.object({ type: z.literal("approval_decided"), runId: z.string(), approval: Approval }),
  z.object({ type: z.literal("run_completed"), runId: z.string(), run: Run }),
  z.object({ type: z.literal("run_failed"), runId: z.string(), run: Run }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
