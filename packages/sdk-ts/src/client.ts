import { z } from "zod";
import {
  AgentSpec,
  Approval,
  PolicyRule,
  Run,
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
export type RunWithSteps = Run & { steps: RunStep[] };

const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);
const RunWithStepsSchema = Run.extend({ steps: z.array(RunStep) });

export class AktorisClient {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly opts: ClientOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.f = opts.fetch ?? fetch;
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
    /** Server-sent events: replays journaled steps, then live events, ending when the run finishes. */
    stream: (id: string): AsyncGenerator<RunEvent> => this.stream(id),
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

  readonly policies = {
    put: async (id: string, rules: Array<z.input<typeof PolicyRule>>): Promise<void> => {
      await this.req("PUT", `/v1/policies/${enc(id)}`, null, { rules: rules.map((r) => PolicyRule.parse(r)) });
    },
  };

  readonly schedules = {
    put: async (id: string, spec: ScheduleInput) => this.req("PUT", `/v1/schedules/${enc(id)}`, Schedule, spec),
    list: async () => this.req("GET", "/v1/schedules", z.array(Schedule)),
    delete: async (id: string): Promise<void> => {
      await this.req("DELETE", `/v1/schedules/${enc(id)}`, null);
    },
  };

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.f(`${this.base}${path}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...this.opts.headers },
        body: body === undefined ? undefined : JSON.stringify(body),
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

  private async req<T>(method: string, path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<T> {
    const res = await this.send(method, path, body);
    if (schema === null) return undefined as T;
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) throw new AktorisError(`unexpected response from ${method} ${path}: ${parsed.error.message}`, res.status);
    return parsed.data;
  }

  private async *stream(id: string): AsyncGenerator<RunEvent> {
    const res = await this.send("GET", `/v1/runs/${enc(id)}/stream`);
    if (!res.body) throw new AktorisError("stream response had no body");
    yield* parseRunEvents(res.body);
  }
}

const enc = encodeURIComponent;
