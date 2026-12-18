import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull(),
  version: integer("version").notNull(),
  specJson: text("spec_json").notNull(),
  status: text("status", { enum: ["active", "paused", "archived"] }).notNull().default("active"),
});

export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  parentRunId: text("parent_run_id"),
  parentStepKey: text("parent_step_key"),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: integer("lease_expires_at"),
  threadId: text("thread_id"),
  status: text("status").notNull(),
  inputJson: text("input_json").notNull(),
  outputJson: text("output_json"),
  error: text("error"),
  costUsd: real("cost_usd").notNull().default(0),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensOut: integer("tokens_out").notNull().default(0),
  startedAt: text("started_at"),
  endedAt: text("ended_at"),
});

export const runSteps = sqliteTable(
  "run_steps",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    inputJson: text("input_json").notNull(),
    outputJson: text("output_json"),
    status: text("status").notNull(),
    latencyMs: integer("latency_ms"),
    costUsd: real("cost_usd").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("run_steps_run_seq").on(t.runId, t.seq),
    uniqueIndex("run_steps_run_key").on(t.runId, t.idempotencyKey),
    index("run_steps_run").on(t.runId),
  ],
);

export const policies = sqliteTable("policies", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  rulesJson: text("rules_json").notNull(),
});

export const approvals = sqliteTable("approvals", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull(),
  stepId: text("step_id").notNull(),
  toolName: text("tool_name").notNull(),
  argsJson: text("args_json").notNull(),
  reason: text("reason"),
  status: text("status", { enum: ["pending", "approved", "rejected", "expired"] }).notNull().default("pending"),
  decidedBy: text("decided_by"),
  decidedAt: text("decided_at"),
  createdAt: text("created_at").notNull().default(""),
});

export const auditEvents = sqliteTable("audit_events", {
  id: text("id").primaryKey(),
  runId: text("run_id"),
  actor: text("actor").notNull(),
  eventType: text("event_type").notNull(),
  payloadJson: text("payload_json").notNull(),
  prevHash: text("prev_hash"),
  hash: text("hash").notNull(),
  timestamp: text("timestamp").notNull(),
});

export const schedules = sqliteTable("schedules", {
  id: text("id").primaryKey(),
  agent: text("agent").notNull(),
  input: text("input").notNull(),
  cron: text("cron").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  threadId: text("thread_id"),
  nextRunAt: text("next_run_at"),
  lastRunAt: text("last_run_at"),
  lastRunId: text("last_run_id"),
});

export const memoryEntries = sqliteTable(
  "memory_entries",
  {
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    embeddingJson: text("embedding_json"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("memory_ns_key").on(t.namespace, t.key)],
);
