import type { FastifyInstance } from "fastify";
import { createPostgresDb, createSqliteDb, type Db } from "@aktoris/db";
import { HashEmbedder, MemoryService, createOpenAICompatEmbedder, type Embedder } from "@aktoris/memory";
import { DockerSandboxDriver, LocalRestrictedDriver, McpToolProvider, ToolProxy, envVault, type SandboxDriver, type SecretVault } from "@aktoris/mcp-proxy";
import type { Router } from "@aktoris/model-router";
import { buildApp } from "./app";
import { loadMcpConfig } from "./config";
import { RunExecutor, type ToolRunner } from "./executor";
import { AuditLog, OtelTracer, type Tracer } from "@aktoris/telemetry";
import { Scheduler } from "./scheduler";
import { Worker } from "./worker";

export interface StartedServer {
  app: FastifyInstance;
  url: string;
  close(): Promise<void>;
}

/** Opens the DB, resumes interrupted runs, and listens. Used by `main.ts` and `aktoris dev`. */
export interface StartOptions {
  /** SQLite file (or ":memory:"). Ignored when `db` or `databaseUrl` is given. */
  dbPath: string;
  /** PostgreSQL connection string; takes precedence over `dbPath`. */
  databaseUrl?: string;
  /** A ready-made Db (tests, embedding). Takes precedence over everything else; the caller owns its lifetime. */
  db?: Db;
  /** Export traces over OTLP/HTTP to this URL. */
  otlpEndpoint?: string;
  tracer?: Tracer;
  /** Enables the `aktoris.exec` tool. "local" is for development only (no isolation). */
  sandbox?: "docker" | "local" | SandboxDriver;
  port: number;
  router: Router;
  mcpConfigPath?: string;
  approvalTtlMs?: number;
  /** Overrides the MCP-config-derived tool runner (tests, embedding). */
  tools?: ToolRunner;
  vault?: SecretVault;
  embedder?: Embedder;
  embeddingsUrl?: string;
  embeddingsModel?: string;
  workerConcurrency?: number;
  workerPollMs?: number;
  leaseMs?: number;
  schedulerPollMs?: number;
  maxDepth?: number;
  maxFanout?: number;
  /** Directory of the built dashboard to serve at `/` (apps/web/dist). */
  webRoot?: string;
}

export async function startServer(opts: StartOptions): Promise<StartedServer> {
  const ownsDb = !opts.db;
  const db = opts.db ?? (opts.databaseUrl ? await createPostgresDb(opts.databaseUrl) : createSqliteDb(opts.dbPath));
  const tracer = opts.tracer ?? (opts.otlpEndpoint ? new OtelTracer({ endpoint: opts.otlpEndpoint }) : undefined);
  const sandbox = opts.sandbox === "docker" ? new DockerSandboxDriver() : opts.sandbox === "local" ? new LocalRestrictedDriver() : opts.sandbox;
  let proxy: ToolProxy | undefined;
  if (!opts.tools && opts.mcpConfigPath) {
    const vault = opts.vault ?? envVault();
    const servers = loadMcpConfig(opts.mcpConfigPath).servers;
    proxy = new ToolProxy(Object.fromEntries(Object.entries(servers).map(([name, c]) => [name, new McpToolProvider(c, vault)])));
  }
  const embedder =
    opts.embedder ??
    (opts.embeddingsUrl
      ? createOpenAICompatEmbedder({ baseUrl: opts.embeddingsUrl, model: opts.embeddingsModel ?? "text-embedding-3-small", apiKey: process.env.OPENAI_API_KEY })
      : new HashEmbedder());
  // The worker is created after the executor but the executor needs to wake it: bridge with a late-bound hook.
  const hook: { wake: () => void } = { wake: () => {} };
  const audit = new AuditLog(db);
  const logAuditError = { fn: (_t: string, _e: unknown) => {} };
  const executor = new RunExecutor({
    db,
    provider: (spec) => opts.router.get(spec.model.provider),
    tools: opts.tools ?? proxy,
    approvalTtlMs: opts.approvalTtlMs,
    memory: new MemoryService({ db, embedder }),
    maxDepth: opts.maxDepth,
    maxFanout: opts.maxFanout,
    scheduler: { wake: () => hook.wake() },
    audit,
    tracer,
    sandbox,
    onAuditError: (t, e) => logAuditError.fn(t, e),
  });
  const app = buildApp({ db, executor, audit, webRoot: opts.webRoot, queue: { wake: () => hook.wake() } });
  logAuditError.fn = (eventType, err) => app.log.error({ err, eventType }, "audit write failed");
  const onError = (id: string, err: unknown) => app.log.error({ err, id }, "background task failed");
  const worker = new Worker({ db, executor, concurrency: opts.workerConcurrency, pollMs: opts.workerPollMs, leaseMs: opts.leaseMs, onError });
  const scheduler = new Scheduler({ db, wake: () => worker.wake(), pollMs: opts.schedulerPollMs, onError });
  hook.wake = () => worker.wake();
  const url = await app.listen({ port: opts.port, host: "127.0.0.1" });
  // A crash between "approval decided" and "run requeued" would strand a run. Requeue every waiting run: if its
  // approval is still pending the executor simply pauses it again.
  for (const r of await db.listRunsByStatus(["waiting_approval"])) await db.requeueRun(r.id);
  worker.start(); // also reclaims runs a previous process left running (their leases have expired)
  scheduler.start();
  return {
    app,
    url,
    async close() {
      scheduler.stop();
      await worker.stop();
      await app.close();
      await proxy?.close();
      await tracer?.shutdown();
      if (ownsDb) await db.close();
    },
  };
}
