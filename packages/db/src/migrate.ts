import type Database from "better-sqlite3";

/** Idempotent DDL applied on every open. Keep in sync with sqlite/schema.ts. */
export function migrate(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL, version INTEGER NOT NULL,
      spec_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, parent_run_id TEXT, thread_id TEXT,
      status TEXT NOT NULL, input_json TEXT NOT NULL, output_json TEXT, error TEXT,
      cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0, started_at TEXT, ended_at TEXT
    );
    CREATE TABLE IF NOT EXISTS run_steps (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, input_json TEXT NOT NULL, output_json TEXT,
      status TEXT NOT NULL, latency_ms INTEGER, cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS run_steps_run_seq ON run_steps (run_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS run_steps_run_key ON run_steps (run_id, idempotency_key);
    CREATE INDEX IF NOT EXISTS run_steps_run ON run_steps (run_id);
    CREATE TABLE IF NOT EXISTS policies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, rules_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_id TEXT NOT NULL, tool_name TEXT NOT NULL,
      args_json TEXT NOT NULL, reason TEXT, status TEXT NOT NULL DEFAULT 'pending',
      decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY, run_id TEXT, actor TEXT NOT NULL, event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL, prev_hash TEXT, hash TEXT NOT NULL, timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY, agent TEXT NOT NULL, input TEXT NOT NULL, cron TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, thread_id TEXT, next_run_at TEXT, last_run_at TEXT, last_run_id TEXT
    );
    CREATE TABLE IF NOT EXISTS memory_entries (
      namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      embedding_json TEXT, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_ns_key ON memory_entries (namespace, key);
  `);
  addColumnIfMissing(sqlite, "runs", "parent_step_key", "TEXT");
  addColumnIfMissing(sqlite, "runs", "lease_owner", "TEXT");
  addColumnIfMissing(sqlite, "runs", "lease_expires_at", "INTEGER");
  sqlite.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS runs_parent_step ON runs (parent_run_id, parent_step_key) WHERE parent_step_key IS NOT NULL",
  );
  sqlite.exec("CREATE INDEX IF NOT EXISTS runs_thread ON runs (thread_id)");
  // Databases created by Milestone 1 lack approvals.created_at.
  const cols = sqlite.prepare("PRAGMA table_info(approvals)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "created_at")) {
    sqlite.exec("ALTER TABLE approvals ADD COLUMN created_at TEXT NOT NULL DEFAULT ''");
  }
}

function addColumnIfMissing(sqlite: Database.Database, table: string, column: string, type: string): void {
  const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
