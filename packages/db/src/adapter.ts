import type { AgentSpec, Approval, ApprovalStatus, PolicyRule, Run, RunStatus, RunStep, StepStatus, StepType } from "@aktoris/core";

export interface CreateRunInput {
  agentId: string;
  input: unknown;
  parentRunId?: string;
  threadId?: string;
}

export type RunPatch = Partial<
  Pick<Run, "status" | "output" | "error" | "costUsd" | "tokensIn" | "tokensOut" | "startedAt" | "endedAt">
>;

export interface AppendStepInput {
  runId: string;
  seq: number;
  type: StepType;
  idempotencyKey: string;
  input: unknown;
  status: StepStatus;
}

export type StepPatch = Partial<{
  status: StepStatus;
  output: unknown;
  latencyMs: number;
  costUsd: number;
}>;

export interface CreateApprovalInput {
  runId: string;
  stepId: string;
  toolName: string;
  args: unknown;
  reason: string | null;
}

/** Storage contract. SQLite today; a PostgreSQL implementation can satisfy the same interface. */
export interface Db {
  saveAgent(spec: AgentSpec): Promise<string>;
  getAgent(id: string): Promise<AgentSpec | null>;
  createRun(input: CreateRunInput): Promise<Run>;
  getRun(id: string): Promise<Run | null>;
  updateRun(id: string, patch: RunPatch): Promise<Run>;
  listRunsByStatus(statuses: RunStatus[]): Promise<Run[]>;
  /** Rejects on duplicate (runId, seq) or duplicate (runId, idempotencyKey). */
  appendStep(input: AppendStepInput): Promise<RunStep>;
  updateStep(id: string, patch: StepPatch): Promise<RunStep>;
  listSteps(runId: string): Promise<RunStep[]>;
  getStepByKey(runId: string, idempotencyKey: string): Promise<RunStep | null>;
  putPolicy(id: string, rules: PolicyRule[]): Promise<void>;
  getPolicy(id: string): Promise<PolicyRule[] | null>;
  createApproval(input: CreateApprovalInput): Promise<Approval>;
  getApproval(id: string): Promise<Approval | null>;
  getApprovalByStep(stepId: string): Promise<Approval | null>;
  listApprovals(status?: ApprovalStatus): Promise<Approval[]>;
  /** Moves a pending approval to a final status. Rejects if it was already decided. */
  decideApproval(id: string, status: Exclude<ApprovalStatus, "pending">, decidedBy: string): Promise<Approval>;
  close(): void;
}
