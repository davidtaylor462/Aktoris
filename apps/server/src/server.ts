import type { FastifyInstance } from "fastify";
import { createSqliteDb } from "@aktoris/db";
import type { Router } from "@aktoris/model-router";
import { buildApp } from "./app";
import { RunExecutor } from "./executor";
import { resumeUnfinished } from "./recovery";

export interface StartedServer {
  app: FastifyInstance;
  url: string;
  close(): Promise<void>;
}

/** Opens the DB, resumes interrupted runs, and listens. Used by `main.ts` and `aktoris dev`. */
export async function startServer(opts: { dbPath: string; port: number; router: Router }): Promise<StartedServer> {
  const db = createSqliteDb(opts.dbPath);
  const executor = new RunExecutor({ db, provider: (spec) => opts.router.get(spec.model.provider) });
  const app = buildApp({ db, executor });
  await resumeUnfinished(db, executor, (runId, err) => app.log.error({ err, runId }, "resume failed"));
  const url = await app.listen({ port: opts.port, host: "127.0.0.1" });
  return {
    app,
    url,
    async close() {
      await app.close();
      db.close();
    },
  };
}
