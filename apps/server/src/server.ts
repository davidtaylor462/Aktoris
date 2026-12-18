import type { FastifyInstance } from "fastify";
import { createSqliteDb } from "@aktoris/db";
import { HashEmbedder, MemoryService, createOpenAICompatEmbedder, type Embedder } from "@aktoris/memory";
import { McpToolProvider, ToolProxy, envVault, type SecretVault } from "@aktoris/mcp-proxy";
import type { Router } from "@aktoris/model-router";
import { buildApp } from "./app";
import { loadMcpConfig } from "./config";
import { RunExecutor, type ToolRunner } from "./executor";
import { Scheduler } from "./scheduler";
import { Worker } from "./worker";

export interface StartedServer {
  app: FastifyInstance;
  url: string;
  close(): Promise<void>;
}

/** Opens the DB, resumes interrupted runs, and listens. Used by `main.ts` and `aktoris dev`. */
export interface StartOptions {
  dbPath: string;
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
}

export async function startServer(opts: StartOptions): Promise<StartedServer> {
  const db = createSqliteDb(opts.dbPath);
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
  const executor = new RunExecutor({
    db,
    provider: (spec) => opts.router.get(spec.model.provider),
    tools: opts.tools ?? proxy,
    approvalTtlMs: opts.approvalTtlMs,
    memory: new MemoryService({ db, embedder }),
    maxDepth: opts.maxDepth,
    maxFanout: opts.maxFanout,
    scheduler: { wake: () => hook.wake() },
  });
  const app = buildApp({ db, executor, queue: { wake: () => hook.wake() } });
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
      db.close();
    },
  };
}
