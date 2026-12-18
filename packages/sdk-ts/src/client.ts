import { z } from "zod";
import {
  AgentSpec,
  Approval,
  AuditEvent,
  PolicyDecision,
  PolicyRule,
  Run,
  RunStatus,
  RunView,
  RunStep,
  Schedule,
  type ApprovalStatus,
  type RunEvent,
  type ScheduleSpec,
} from "@aktoris/core";
import { parseRunEvents } from "./sse";

export class AktorisError extends Error {
  override readonly name = "AktorisError";
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export interface ClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

/** Agent definition as a caller writes it (defaults such as `allowedTools: []` may be omitted). */
export type AgentSpecInput = z.input<typeof AgentSpec>;
export type ScheduleInput = z.input<typeof ScheduleSpec>;
export type RunWithSteps = RunView & { steps: RunStep[] };

const VerifyResultSchema = z.union([
  z.object({ ok: z.literal(true), count: z.number(), head: z.string().nullable() }),
  z.object({ ok: z.literal(false), count: z.number(), failure: z.object({ index: z.number(), id: z.string(), reason: z.string() }) }),
]);
const UsageBucket = z.object({ runs: z.number(), costUsd: z.number(), tokensIn: z.number(), tokensOut: z.number() });
export const UsageStats = z.object({
  totals: UsageBucket,
  byDay: z.array(UsageBucket.extend({ day: z.string() })),
  byAgent: z.array(UsageBucket.extend({ agent: z.string() })),
  byStatus: z.record(z.number()),
});
export type UsageStats = z.infer<typeof UsageStats>;
const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);
const RunWithStepsSchema = RunView.extend({ steps: z.array(RunStep) });

export class AktorisClient {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly opts: ClientOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    // Never call the platform fetch as a method of this client: browsers throw "Illegal invocation" unless `this` is the window.
    this.f = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  readonly agents = {
    register: async (spec: AgentSpecInput) =>
      this.req("POST", "/v1/agents", z.object({ id: z.string(), slug: z.string(), version: z.number() }), AgentSpec.parse(spec)),
    list: async () => this.req("GET", "/v1/agents", z.array(AgentSpec)),
  };

  readonly runs = {
    /** Enqueues a run. `agent` is a registered slug or an inline spec. */
    create: async (p: { agent: string | AgentSpecInput; input: string; threadId?: string }) =>
      this.req("POST", "/v1/runs", z.object({ id: z.string() }), {
        ...p,
        agent: typeof p.agent === "string" ? p.agent : AgentSpec.parse(p.agent),
      }),
    get: async (id: string): Promise<RunWithSteps> => this.req("GET", `/v1/runs/${enc(id)}`, RunWithStepsSchema),
    /** Newest first. `topLevel` hides sub-agent runs. */
    list: async (o: { status?: RunStatus[]; limit?: number; offset?: number; topLevel?: boolean } = {}) => {
      const q = new URLSearchParams();
      if (o.status?.length) q.set("status", o.status.join(","));
      if (o.limit !== undefined) q.set("limit", String(o.limit));
      if (o.offset !== undefined) q.set("offset", String(o.offset));
      if (o.topLevel) q.set("topLevel", "true");
      return this.req("GET", `/v1/runs${q.size ? `?${q}` : ""}`, z.array(RunView));
    },
    children: async (id: string) => this.req("GET", `/v1/runs/${enc(id)}/children`, z.array(RunView)),
    /**
     * Time-travel: starts a new run that replays this run's recorded steps below `fromSeq` from the journal and
     * executes everything from `fromSeq` live, optionally with a different input, system prompt or model.
     */
    fork: async (id: string, p: { fromSeq: number; input?: string; systemPrompt?: string; model?: string }) =>
      this.req("POST", `/v1/runs/${enc(id)}/fork`, z.object({ id: z.string() }), p),
    /** Server-sent events: replays journaled steps, then live events, ending when the run finishes. */
    stream: (id: string, o: { signal?: AbortSignal } = {}): AsyncGenerator<RunEvent> => this.stream(id, o.signal),
    /** Polls until the run reaches a terminal state. A run waiting for approval keeps waiting (until timeout). */
    wait: async (id: string, o: { timeoutMs?: number; pollMs?: number } = {}): Promise<Run> => {
      const deadline = Date.now() + (o.timeoutMs ?? 60_000);
      for (;;) {
        const run = await this.runs.get(id);
        if (TERMINAL.has(run.status)) return run;
        if (Date.now() >= deadline) throw new AktorisError(`timed out waiting for run ${id} (status: ${run.status})`);
        await new Promise((r) => setTimeout(r, o.pollMs ?? 250));
      }
    },
    /** create + wait. */
    run: async (p: { agent: string | AgentSpecInput; input: string; threadId?: string }, o?: { timeoutMs?: number; pollMs?: number }) =>
      this.runs.wait((await this.runs.create(p)).id, o),
  };

  readonly threads = {
    get: async (id: string) => this.req("GET", `/v1/threads/${enc(id)}`, z.object({ id: z.string(), runs: z.array(Run) })),
  };

  readonly approvals = {
    list: async (status?: ApprovalStatus) =>
      this.req("GET", `/v1/approvals${status ? `?status=${status}` : ""}`, z.array(Approval)),
    approve: async (id: string, decidedBy = "sdk") => this.req("POST", `/v1/approvals/${enc(id)}/approve`, Approval, { decidedBy }),
    reject: async (id: string, decidedBy = "sdk") => this.req("POST", `/v1/approvals/${enc(id)}/reject`, Approval, { decidedBy }),
  };

  readonly stats = {
    get: async (o: { days?: number } = {}) => this.req("GET", `/v1/stats${o.days ? `?days=${o.days}` : ""}`, UsageStats),
  };

  readonly policies = {
    list: async () => this.req("GET", "/v1/policies", z.array(z.object({ id: z.string(), rules: z.array(PolicyRule) }))),
    get: async (id: string) => this.req("GET", `/v1/policies/${enc(id)}`, z.object({ id: z.string(), rules: z.array(PolicyRule) })),
    /** Previews the decision for a hypothetical call against stored (`policyId`) or inline (`rules`) rules. Executes nothing. */
    test: async (p: {
      policyId?: string;
      rules?: Array<z.input<typeof PolicyRule>>;
      call: { tool: string; args?: Record<string, unknown>; allowedTools?: string[]; cumulativeUsd?: number; riskTier?: "low" | "medium" | "high" };
    }) => this.req("POST", "/v1/policies/test", PolicyDecision, { ...p, rules: p.rules?.map((r) => PolicyRule.parse(r)) }),
    put: async (id: string, rules: Array<z.input<typeof PolicyRule>>): Promise<void> => {
      await this.req("PUT", `/v1/policies/${enc(id)}`, null, { rules: rules.map((r) => PolicyRule.parse(r)) });
    },
  };

  readonly audit = {
    list: async (o: { runId?: string; offset?: number; limit?: number } = {}) => {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(o)) if (v !== undefined) q.set(k, String(v));
      return this.req("GET", `/v1/audit${q.size ? `?${q}` : ""}`, z.array(AuditEvent));
    },
    /** Chain length and head hash, without walking the chain. */
    head: async () => this.req("GET", "/v1/audit/head", z.object({ count: z.number(), head: z.string().nullable() })),
    /** Verifies the hash chain. Pass `expectedHead` (anchored elsewhere) to also catch tail truncation. */
    verify: async (o: { expectedHead?: string; expectedCount?: number } = {}) => {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(o)) if (v !== undefined) q.set(k, String(v));
      return this.req("GET", `/v1/audit/verify${q.size ? `?${q}` : ""}`, VerifyResultSchema);
    },
  };

  readonly schedules = {
    put: async (id: string, spec: ScheduleInput) => this.req("PUT", `/v1/schedules/${enc(id)}`, Schedule, spec),
    list: async () => this.req("GET", "/v1/schedules", z.array(Schedule)),
    delete: async (id: string): Promise<void> => {
      await this.req("DELETE", `/v1/schedules/${enc(id)}`, null);
    },
  };

  private async send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await this.f(`${this.base}${path}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...this.opts.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (e) {
      throw new AktorisError(`cannot connect to server at ${this.base}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!res.ok) {
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep raw text */
      }
      const detail = typeof parsed === "object" && parsed && "error" in parsed ? String((parsed as { error: unknown }).error) : text;
      throw new AktorisError(`${method} ${path} failed (HTTP ${res.status}): ${detail}`, res.status, parsed);
    }
    return res;
  }

  private async req<T>(method: string, path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown> | null, body?: unknown): Promise<T> {
    const res = await this.send(method, path, body);
    if (schema === null) return undefined as T;
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) throw new AktorisError(`unexpected response from ${method} ${path}: ${parsed.error.message}`, res.status);
    return parsed.data;
  }

  private async *stream(id: string, signal?: AbortSignal): AsyncGenerator<RunEvent> {
    const res = await this.send("GET", `/v1/runs/${enc(id)}/stream`, undefined, signal);
    if (!res.body) throw new AktorisError("stream response had no body");
    yield* parseRunEvents(res.body);
  }
}

const enc = encodeURIComponent;
