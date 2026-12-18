import type { AgentSpec, Approval, AuditEvent, ApprovalStatus, MemoryEntry, PolicyRule, Run, Schedule, ScheduleSpec, RunStatus, RunStep, StepStatus, StepType } from "@aktoris/core";

export interface CreateRunInput {
  agentId: string;
  input: unknown;
  parentRunId?: string;
  threadId?: string;
  /** Idempotency key of the spawning step; (parentRunId, parentStepKey) is unique. */
  parentStepKey?: string;
  /**
   * The parent executes this run itself (sub-agent). It is created running under a non-expiring lease so no
   * worker can claim it concurrently; it becomes claimable only if it later pauses and is requeued.
   */
  inline?: boolean;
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

export interface StoredAgent {
  id: string;
  spec: AgentSpec;
}

export interface StoredMemory extends MemoryEntry {
  embedding: number[] | null;
}

export interface AuditDraft {
  id: string;
  runId: string | null;
  actor: string;
  eventType: string;
  payload: unknown;
  timestamp: string;
}

export interface CreateApprovalInput {
  runId: string;
  stepId: string;
  toolName: string;
  args: unknown;
  reason: string | null;
}

/** Storage contract. SQLite today; a PostgreSQL implementation can satisfy the same interface. */
export interface Db {
  /** Returns the existing id when an identical (slug, version, spec) is already stored. */
  saveAgent(spec: AgentSpec): Promise<string>;
  /** Highest version for the slug (ties: most recently stored). */
  findAgentBySlug(slug: string): Promise<StoredAgent | null>;
  listAgents(): Promise<StoredAgent[]>;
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
  /** Inserts the approval and atomically sets the run to waiting_approval. */
  createApproval(input: CreateApprovalInput): Promise<Approval>;
  getApproval(id: string): Promise<Approval | null>;
  getApprovalByStep(stepId: string): Promise<Approval | null>;
  listApprovals(status?: ApprovalStatus): Promise<Approval[]>;
  /** Moves a pending approval to a final status. Rejects if it was already decided. */
  decideApproval(id: string, status: Exclude<ApprovalStatus, "pending">, decidedBy: string): Promise<Approval>;
  findChildRun(parentRunId: string, parentStepKey: string): Promise<Run | null>;
  /** Newest first. `topLevelOnly` excludes sub-agent runs. */
  listRuns(opts?: { statuses?: RunStatus[]; limit?: number; offset?: number; topLevelOnly?: boolean }): Promise<Run[]>;
  /** Sub-agent runs spawned by `parentRunId`, oldest first. */
  listChildRuns(parentRunId: string): Promise<Run[]>;
  /**
   * Time-travel: creates a queued run under `agentId` with `input`, pre-loaded (in one transaction, so no worker
   * can claim it half-built) with copies of the source run's steps below `fromSeq`, re-keyed to the new run. The
   * executor then replays those from the journal and runs everything from `fromSeq` live. Rejects if the source is
   * missing, `fromSeq` is beyond its recorded steps, or any step below `fromSeq` is not completed.
   */
  forkRun(input: { sourceRunId: string; fromSeq: number; agentId: string; input: unknown }): Promise<Run>;
  listPolicies(): Promise<Array<{ id: string; rules: PolicyRule[] }>>;
  /** Runs of a thread in creation order. */
  listRunsByThread(threadId: string): Promise<Run[]>;
  /**
   * Atomically claims the oldest runnable run (queued, or running with an expired/missing lease), marks it
   * running and leases it to `owner` until now + leaseMs.
   */
  claimNextRun(owner: string, leaseMs: number, now?: Date): Promise<Run | null>;
  renewLease(runId: string, owner: string, leaseMs: number, now?: Date): Promise<boolean>;
  /** waiting_approval -> queued. False if the run was not waiting. */
  requeueRun(runId: string): Promise<boolean>;
  putSchedule(id: string, spec: ScheduleSpec, nextRunAt: string | null): Promise<Schedule>;
  getSchedule(id: string): Promise<Schedule | null>;
  listSchedules(): Promise<Schedule[]>;
  deleteSchedule(id: string): Promise<boolean>;
  /** Compare-and-set on next_run_at: true for exactly one caller per tick. Disabled schedules never claim. */
  claimSchedule(id: string, expectedNextRunAt: string, newNextRunAt: string | null, firedAt: string): Promise<boolean>;
  setScheduleLastRun(id: string, runId: string): Promise<void>;
  memoryPut(namespace: string, key: string, value: string, embedding: number[] | null, updatedAt: string): Promise<void>;
  memoryGet(namespace: string, key: string): Promise<MemoryEntry | null>;
  memoryDelete(namespace: string, key: string): Promise<boolean>;
  memoryList(namespace: string): Promise<StoredMemory[]>;
  /**
   * Appends to the single global audit chain. Reads the current head hash and inserts in one atomic step,
   * calling `hash(prevHash)` in between, so concurrent writers can never fork the chain.
   */
  appendAudit(draft: AuditDraft, hash: (prevHash: string | null) => string): Promise<AuditEvent>;
  /** Events in chain (insertion) order. */
  listAudit(opts?: { runId?: string; offset?: number; limit?: number }): Promise<AuditEvent[]>;
  auditHead(): Promise<{ count: number; hash: string } | null>;
  /** Releases the connection(s). Postgres drivers close asynchronously. */
  close(): void | Promise<void>;
}
