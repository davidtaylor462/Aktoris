import type { FastifyInstance } from "fastify";
import { createSqliteDb } from "@aktoris/db";
import { McpToolProvider, ToolProxy, envVault, type SecretVault } from "@aktoris/mcp-proxy";
import type { Router } from "@aktoris/model-router";
import { buildApp } from "./app";
import { loadMcpConfig } from "./config";
import { RunExecutor, type ToolRunner } from "./executor";
import { resumeUnfinished } from "./recovery";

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
}

export async function startServer(opts: StartOptions): Promise<StartedServer> {
  const db = createSqliteDb(opts.dbPath);
  let proxy: ToolProxy | undefined;
  if (!opts.tools && opts.mcpConfigPath) {
    const vault = opts.vault ?? envVault();
    const servers = loadMcpConfig(opts.mcpConfigPath).servers;
    proxy = new ToolProxy(Object.fromEntries(Object.entries(servers).map(([name, c]) => [name, new McpToolProvider(c, vault)])));
  }
  const executor = new RunExecutor({
    db,
    provider: (spec) => opts.router.get(spec.model.provider),
    tools: opts.tools ?? proxy,
    approvalTtlMs: opts.approvalTtlMs,
  });
  const app = buildApp({ db, executor });
  await resumeUnfinished(db, executor, (runId, err) => app.log.error({ err, runId }, "resume failed"));
  const url = await app.listen({ port: opts.port, host: "127.0.0.1" });
  return {
    app,
    url,
    async close() {
      await app.close();
      await proxy?.close();
      db.close();
    },
  };
}
