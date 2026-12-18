import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { AgentSpec, ApprovalStatus, PolicyRule, ScheduleSpec, nextCronTime, type Run, type RunEvent } from "@aktoris/core";
import type { Db } from "@aktoris/db";
import type { RunExecutor } from "./executor";

const CreateRunBody = z.object({
  /** Inline spec, or the slug of a registered agent. */
  agent: z.union([AgentSpec, z.string().min(1)]),
  input: z.string(),
  threadId: z.string().min(1).optional(),
});
const PutPolicyBody = z.object({ rules: z.array(PolicyRule) });
const DecideBody = z.object({ decidedBy: z.string().min(1).default("api") }).default({});
const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);

export interface AppDeps {
  db: Db;
  executor: RunExecutor;
  /** Run queue. When absent (embedded/tests) runs are executed directly in-process. */
  queue?: { wake(): void };
  now?: () => Date;
}

export function buildApp({ db, executor, queue, now = () => new Date() }: AppDeps): FastifyInstance {
  const app = Fastify();
  const enqueue = (runId: string) => {
    if (queue) queue.wake();
    else executor.execute(runId).catch((err) => app.log.error({ err, runId }, "run execution crashed"));
  };

  app.post("/v1/runs", async (req, reply) => {
    const parsed = CreateRunBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", issues: parsed.error.issues });
    let agentId: string;
    if (typeof parsed.data.agent === "string") {
      const found = await db.findAgentBySlug(parsed.data.agent);
      if (!found) return reply.code(404).send({ error: "unknown_agent", agent: parsed.data.agent });
      agentId = found.id;
    } else {
      agentId = await db.saveAgent(parsed.data.agent);
    }
    const run = await db.createRun({ agentId, input: parsed.data.input, threadId: parsed.data.threadId });
    enqueue(run.id);
    return reply.code(202).send({ id: run.id });
  });

  app.post("/v1/agents", async (req, reply) => {
    const parsed = AgentSpec.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", issues: parsed.error.issues });
    const id = await db.saveAgent(parsed.data);
    return reply.code(201).send({ id, slug: parsed.data.slug, version: parsed.data.version });
  });

  app.get("/v1/agents", async () => (await db.listAgents()).map((a) => a.spec));

  app.get<{ Params: { id: string } }>("/v1/threads/:id", async (req, reply) => {
    const runs = await db.listRunsByThread(req.params.id);
    if (runs.length === 0) return reply.code(404).send({ error: "not_found" });
    return { id: req.params.id, runs };
  });

  app.put<{ Params: { id: string } }>("/v1/schedules/:id", async (req, reply) => {
    const parsed = ScheduleSpec.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", issues: parsed.error.issues });
    let next: string | null = null;
    try {
      const n = nextCronTime(parsed.data.cron, now()).toISOString(); // also validates the expression
      next = parsed.data.enabled ? n : null;
    } catch (err) {
      return reply.code(400).send({ error: "invalid_cron", message: err instanceof Error ? err.message : String(err) });
    }
    return db.putSchedule(req.params.id, parsed.data, next);
  });

  app.get("/v1/schedules", async () => db.listSchedules());

  app.delete<{ Params: { id: string } }>("/v1/schedules/:id", async (req, reply) =>
    (await db.deleteSchedule(req.params.id)) ? reply.code(204).send() : reply.code(404).send({ error: "not_found" }),
  );

  app.put<{ Params: { id: string } }>("/v1/policies/:id", async (req, reply) => {
    const parsed = PutPolicyBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", issues: parsed.error.issues });
    await db.putPolicy(req.params.id, parsed.data.rules);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { status?: string } }>("/v1/approvals", async (req, reply) => {
    const status = req.query.status === undefined ? undefined : ApprovalStatus.safeParse(req.query.status);
    if (status && !status.success) return reply.code(400).send({ error: "invalid_status" });
    return db.listApprovals(status?.data);
  });

  for (const [verb, decision] of [["approve", "approved"], ["reject", "rejected"]] as const) {
    app.post<{ Params: { id: string } }>(`/v1/approvals/:id/${verb}`, async (req, reply) => {
      const body = DecideBody.safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: "invalid_body", issues: body.error.issues });
      try {
        return await executor.resolveApproval(req.params.id, decision, body.data.decidedBy);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/not found/.test(message)) return reply.code(404).send({ error: "not_found" });
        if (/already decided/.test(message)) return reply.code(409).send({ error: "already_decided" });
        throw err;
      }
    });
  }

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
    for (const approval of await db.listApprovals("pending")) {
      if (approval.runId === id) send({ type: "approval_requested", runId: id, approval });
    }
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
