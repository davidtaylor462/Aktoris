import { randomUUID } from "node:crypto";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { AgentSpec, ApprovalStatus, PolicyRule, RiskTier, RunStatus, ScheduleSpec, nextCronTime, type Run, type RunEvent } from "@aktoris/core";
import { stepsToCopy, type Db } from "@aktoris/db";
import { evaluatePolicy } from "@aktoris/policy";
import type { AuditLog } from "@aktoris/telemetry";
import type { RunExecutor } from "./executor";

const CreateRunBody = z.object({
  /** Inline spec, or the slug of a registered agent. */
  agent: z.union([AgentSpec, z.string().min(1)]),
  input: z.string(),
  threadId: z.string().min(1).optional(),
});
const PutPolicyBody = z.object({ rules: z.array(PolicyRule) });
const DecideBody = z.object({ decidedBy: z.string().min(1).default("api") }).default({});
const PolicyTestBody = z
  .object({
    rules: z.array(PolicyRule).optional(),
    policyId: z.string().min(1).optional(),
    call: z.object({
      tool: z.string().min(1),
      args: z.record(z.unknown()).default({}),
      allowedTools: z.array(z.string()).optional(),
      cumulativeUsd: z.number().min(0).default(0),
      riskTier: RiskTier.default("medium"),
    }),
  })
  .refine((b) => (b.rules === undefined) !== (b.policyId === undefined), { message: "provide exactly one of rules or policyId" });
const ForkBody = z.object({
  fromSeq: z.number().int().min(0),
  input: z.string().optional(),
  systemPrompt: z.string().min(1).optional(),
  /** Model name to use instead of the original agent's (same provider). */
  model: z.string().min(1).optional(),
});
const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);

export interface AppDeps {
  db: Db;
  executor: RunExecutor;
  /** Run queue. When absent (embedded/tests) runs are executed directly in-process. */
  queue?: { wake(): void };
  now?: () => Date;
  /** Enables /v1/audit endpoints. */
  audit?: AuditLog;
  /** Directory of the built dashboard (apps/web/dist). When set, it is served at `/`. */
  webRoot?: string;
}

/** Attaches each run's agent slug (one lookup per distinct agent). */
async function withAgentSlugs(db: Db, runs: Run[]): Promise<Array<Run & { agentSlug: string | null }>> {
  const slugs = new Map<string, string | null>();
  for (const id of new Set(runs.map((r) => r.agentId))) slugs.set(id, (await db.getAgent(id))?.slug ?? null);
  return runs.map((r) => ({ ...r, agentSlug: slugs.get(r.agentId) ?? null }));
}

export function buildApp({ db, executor, queue, audit, webRoot, now = () => new Date() }: AppDeps): FastifyInstance {
  const app = Fastify();
  if (webRoot) {
    void app.register(fastifyStatic, { root: webRoot, index: ["index.html"] });
    // Client-side routes (a browser navigating to /runs/…) get the SPA shell; API paths and missing assets stay 404.
    app.setNotFoundHandler((req, reply) => {
      const wantsPage = req.method === "GET" && !req.url.startsWith("/v1/") && !/\.[a-z0-9]+(\?|$)/i.test(req.url) && (req.headers.accept ?? "").includes("text/html");
      return wantsPage ? reply.sendFile("index.html") : reply.code(404).send({ error: "not_found" });
    });
  }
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

  app.get<{ Querystring: { runId?: string; offset?: string; limit?: string } }>("/v1/audit", async (req, reply) => {
    if (!audit) return reply.code(404).send({ error: "audit_disabled" });
    const num = (v: string | undefined) => (v === undefined ? undefined : Math.max(0, Math.floor(Number(v)) || 0));
    return db.listAudit({ runId: req.query.runId, offset: num(req.query.offset), limit: Math.min(num(req.query.limit) ?? 200, 1000) });
  });

  // O(1): chain length and head hash without walking the chain. Record the head somewhere you trust and pass it
  // back to /v1/audit/verify later to detect truncation.
  app.get("/v1/audit/head", async (_req, reply) => {
    if (!audit) return reply.code(404).send({ error: "audit_disabled" });
    const head = await db.auditHead();
    return { count: head?.count ?? 0, head: head?.hash ?? null };
  });

  app.get<{ Querystring: { expectedHead?: string; expectedCount?: string } }>("/v1/audit/verify", async (req, reply) => {
    if (!audit) return reply.code(404).send({ error: "audit_disabled" });
    const expectedCount = req.query.expectedCount === undefined ? undefined : Number(req.query.expectedCount);
    return audit.verify({ expectedHead: req.query.expectedHead, expectedCount });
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

  app.get<{ Querystring: { status?: string; limit?: string; offset?: string; topLevel?: string } }>("/v1/runs", async (req, reply) => {
    let statuses: Run["status"][] | undefined;
    if (req.query.status) {
      const parsed = z.array(RunStatus).safeParse(req.query.status.split(","));
      if (!parsed.success) return reply.code(400).send({ error: "invalid_status" });
      statuses = parsed.data;
    }
    const int = (v: string | undefined, max: number) => (v === undefined ? undefined : Math.min(max, Math.max(0, Math.floor(Number(v)) || 0)));
    return withAgentSlugs(db, await db.listRuns({ statuses, limit: int(req.query.limit, 500) ?? 100, offset: int(req.query.offset, 1_000_000), topLevelOnly: req.query.topLevel === "true" }));
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id/children", async (req, reply) => {
    if (!(await db.getRun(req.params.id))) return reply.code(404).send({ error: "not_found" });
    return withAgentSlugs(db, await db.listChildRuns(req.params.id));
  });

  app.get<{ Querystring: { days?: string } }>("/v1/stats", async (req) => {
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days)) || 30));
    const since = new Date(now().getTime() - days * 86_400_000).toISOString().slice(0, 10);
    const [all, agents] = await Promise.all([db.listRuns({ limit: 50_000 }), db.listAgents()]);
    const slugOf = new Map(agents.map((a) => [a.id, a.spec.slug]));
    const totals = { runs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0 };
    const byDay = new Map<string, { day: string; runs: number; costUsd: number; tokensIn: number; tokensOut: number }>();
    const byAgent = new Map<string, { agent: string; runs: number; costUsd: number; tokensIn: number; tokensOut: number }>();
    const byStatus: Record<string, number> = {};
    for (const r of all) {
      totals.runs++;
      totals.costUsd += r.costUsd;
      totals.tokensIn += r.tokensIn;
      totals.tokensOut += r.tokensOut;
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      const slug = slugOf.get(r.agentId) ?? r.agentId;
      const a = byAgent.get(slug) ?? { agent: slug, runs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0 };
      a.runs++;
      a.costUsd += r.costUsd;
      a.tokensIn += r.tokensIn;
      a.tokensOut += r.tokensOut;
      byAgent.set(slug, a);
      const stamp = r.startedAt ?? r.endedAt;
      if (!stamp || stamp.slice(0, 10) < since) continue;
      const day = stamp.slice(0, 10);
      const d = byDay.get(day) ?? { day, runs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0 };
      d.runs++;
      d.costUsd += r.costUsd;
      d.tokensIn += r.tokensIn;
      d.tokensOut += r.tokensOut;
      byDay.set(day, d);
    }
    const round = (n: number) => Math.round(n * 1e9) / 1e9; // float noise from summing many small costs
    const tidy = <T extends { costUsd: number }>(o: T): T => ({ ...o, costUsd: round(o.costUsd) });
    return {
      totals: tidy(totals),
      byDay: [...byDay.values()].sort((x, y) => x.day.localeCompare(y.day)).map(tidy),
      byAgent: [...byAgent.values()].sort((x, y) => y.costUsd - x.costUsd).map(tidy),
      byStatus,
    };
  });

  app.get("/v1/policies", async () => db.listPolicies());

  app.get<{ Params: { id: string } }>("/v1/policies/:id", async (req, reply) => {
    const rules = await db.getPolicy(req.params.id);
    return rules ? { id: req.params.id, rules } : reply.code(404).send({ error: "not_found" });
  });

  // Pure preview: evaluates the rules for a hypothetical call. Nothing is executed or recorded.
  app.post("/v1/policies/test", async (req, reply) => {
    const parsed = PolicyTestBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body", issues: parsed.error.issues });
    const { call } = parsed.data;
    const rules = parsed.data.rules ?? (await db.getPolicy(parsed.data.policyId as string));
    if (!rules) return reply.code(404).send({ error: "unknown_policy" });
    return evaluatePolicy(rules, { tool: call.tool, args: call.args, allowedTools: call.allowedTools ?? [call.tool], cumulativeUsd: call.cumulativeUsd, riskTier: call.riskTier });
  });

  app.post<{ Params: { id: string } }>("/v1/runs/:id/fork", async (req, reply) => {
    const body = ForkBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_body", issues: body.error.issues });
    const source = await db.getRun(req.params.id);
    if (!source) return reply.code(404).send({ error: "not_found" });
    const { fromSeq, input, systemPrompt, model } = body.data;
    try {
      stepsToCopy(await db.listSteps(source.id), fromSeq); // validate before registering any derived agent
    } catch (err) {
      return reply.code(409).send({ error: "cannot_fork", message: err instanceof Error ? err.message : String(err) });
    }
    let agentId = source.agentId;
    const overrides = [input !== undefined && "input", systemPrompt !== undefined && "systemPrompt", model !== undefined && "model"].filter((k): k is string => k !== false);
    if (systemPrompt !== undefined || model !== undefined) {
      const spec = await db.getAgent(source.agentId);
      if (!spec) return reply.code(409).send({ error: "cannot_fork", message: "the source run's agent no longer exists" });
      agentId = await db.saveAgent({
        ...spec,
        slug: `${spec.slug}~fork-${randomUUID().slice(0, 8)}`,
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(model !== undefined ? { model: { ...spec.model, model } } : {}),
      });
    }
    let fork: Run;
    try {
      fork = await db.forkRun({ sourceRunId: source.id, fromSeq, agentId, input: input ?? source.input });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("fork:")) return reply.code(409).send({ error: "cannot_fork", message });
      throw err;
    }
    if (audit) {
      try {
        await audit.record({ runId: fork.id, actor: "api", eventType: "run.forked", payload: { sourceRunId: source.id, fromSeq, overrides } });
      } catch (err) {
        // Fail closed: a fork that cannot be audited must not run.
        await db.updateRun(fork.id, { status: "failed", error: "audit write failed (run.forked)", endedAt: now().toISOString() });
        app.log.error({ err }, "audit write failed for run.forked");
        return reply.code(500).send({ error: "audit_unavailable" });
      }
    }
    enqueue(fork.id);
    return reply.code(202).send({ id: fork.id });
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (req, reply) => {
    const run = await db.getRun(req.params.id);
    if (!run) return reply.code(404).send({ error: "not_found" });
    const [view] = await withAgentSlugs(db, [run]);
    return { ...view, steps: await db.listSteps(run.id) };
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
