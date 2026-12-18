import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { AgentSpec, type Run, type RunEvent } from "@aktoris/core";
import type { Db } from "@aktoris/db";
import type { RunExecutor } from "./executor";

const CreateRunBody = z.object({ agent: AgentSpec, input: z.string() });
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

export interface AppDeps {
  db: Db;
  executor: RunExecutor;
}

export function buildApp({ db, executor }: AppDeps): FastifyInstance {
  const app = Fastify();

  app.post("/v1/runs", async (req, reply) => {
    const parsed = CreateRunBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", issues: parsed.error.issues });
    const agentId = await db.saveAgent(parsed.data.agent);
    const run = await db.createRun({ agentId, input: parsed.data.input });
    executor.execute(run.id).catch((err) => app.log.error({ err, runId: run.id }, "run execution crashed"));
    return reply.code(202).send({ id: run.id });
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (req, reply) => {
    const run = await db.getRun(req.params.id);
    if (!run) return reply.code(404).send({ error: "not_found" });
    return { ...run, steps: await db.listSteps(run.id) };
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id/stream", async (req, reply) => {
    const id = req.params.id;
    if (!(await db.getRun(id))) return reply.code(404).send({ error: "not_found" });

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const send = (e: RunEvent) => raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);

    const buffer: RunEvent[] = [];
    let replaying = true;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      raw.end();
    };
    const live = (e: RunEvent) => {
      send(e);
      if (e.type === "run_completed" || e.type === "run_failed") close();
    };
    const unsubscribe = executor.subscribe(id, (e) => (replaying ? buffer.push(e) : live(e)));
    req.raw.on("close", close);

    const sent = new Set<string>();
    for (const step of await db.listSteps(id)) {
      if (step.status !== "completed") continue;
      sent.add(step.id);
      send({ type: "step_completed", runId: id, step });
    }
    const run = (await db.getRun(id)) as Run;
    replaying = false;
    if (TERMINAL.has(run.status)) {
      send({ type: run.status === "completed" ? "run_completed" : "run_failed", runId: id, run });
      return close();
    }
    for (const e of buffer) {
      if (e.type === "step_completed" && sent.has(e.step.id)) continue;
      live(e);
    }
  });

  return app;
}
