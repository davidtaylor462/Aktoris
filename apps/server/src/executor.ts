import type { AgentSpec, ChatMessage, ModelResponse, Run, RunEvent, RunStep } from "@aktoris/core";
import { ModelResponse as ModelResponseSchema } from "@aktoris/core";
import type { Db } from "@aktoris/db";
import type { ModelProvider } from "@aktoris/model-router";

export interface ExecutorOptions {
  db: Db;
  /** Provider used for every run; the server resolves it from the agent's model.provider. */
  provider: ModelProvider | ((spec: AgentSpec) => ModelProvider);
  /** Fallback turn cap when the agent spec sets no budget.maxTurns. */
  maxTurns?: number;
}

type Listener = (e: RunEvent) => void;

const TOOLS_UNAVAILABLE = "Error: tool execution is not available; answer without tools.";

export class RunExecutor {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly inflight = new Map<string, Promise<Run>>();

  constructor(private readonly opts: ExecutorOptions) {}

  subscribe(runId: string, listener: Listener): () => void {
    let set = this.listeners.get(runId);
    if (!set) this.listeners.set(runId, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(runId);
    };
  }

  /** Runs (or resumes) a run. Concurrent calls for one run share a single execution. */
  execute(runId: string): Promise<Run> {
    const existing = this.inflight.get(runId);
    if (existing) return existing;
    const p = this.doExecute(runId).finally(() => this.inflight.delete(runId));
    this.inflight.set(runId, p);
    return p;
  }

  private emit(runId: string, event: RunEvent): void {
    for (const l of this.listeners.get(runId) ?? []) l(event);
  }

  private async doExecute(runId: string): Promise<Run> {
    const { db } = this.opts;
    let run = await db.getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") return run;

    const spec = await db.getAgent(run.agentId);
    if (!spec) return this.fail(runId, `agent not found: ${run.agentId}`);
    const provider = typeof this.opts.provider === "function" ? this.opts.provider(spec) : this.opts.provider;
    const maxTurns = spec.budget?.maxTurns ?? this.opts.maxTurns ?? 10;

    run = await db.updateRun(runId, { status: "running", startedAt: run.startedAt ?? new Date().toISOString() });

    const steps = new Map((await db.listSteps(runId)).map((s) => [s.seq, s]));
    const history: ChatMessage[] = [
      { role: "system", content: spec.systemPrompt },
      { role: "user", content: typeof run.input === "string" ? run.input : JSON.stringify(run.input) },
    ];

    for (let seq = 0; seq < maxTurns; seq++) {
      let step: RunStep | undefined = steps.get(seq);
      let response: ModelResponse;

      if (step?.status === "completed") {
        response = ModelResponseSchema.parse(step.output); // cached: no provider call
      } else {
        const request = { model: spec.model.model, messages: [...history], maxTokens: spec.model.maxTokens };
        // A journal write failure propagates: we never continue unrecorded (fail-closed).
        step ??= await db.appendStep({
          runId,
          seq,
          type: "llm_call",
          idempotencyKey: `${runId}:${seq}:llm_call`,
          input: request,
          status: "running",
        });
        this.emit(runId, { type: "step_started", runId, step });
        const t0 = Date.now();
        try {
          response = await provider.complete(request);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await db.updateStep(step.id, { status: "failed", output: { error: message }, latencyMs: Date.now() - t0 });
          return this.fail(runId, `llm_call failed at step ${seq}: ${message}`);
        }
        step = await db.updateStep(step.id, {
          status: "completed",
          output: response,
          latencyMs: Date.now() - t0,
          costUsd: response.costUsd,
        });
        this.emit(runId, { type: "step_completed", runId, step });
      }

      history.push({ role: "assistant", content: response.text });
      if (response.toolCalls.length === 0) {
        return this.complete(runId, { text: response.text });
      }
      history.push({ role: "user", content: TOOLS_UNAVAILABLE });
    }
    return this.fail(runId, `max turns exceeded (${maxTurns})`);
  }

  private async totals(runId: string) {
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd = 0;
    for (const s of await this.opts.db.listSteps(runId)) {
      if (s.status !== "completed") continue;
      const r = ModelResponseSchema.parse(s.output);
      tokensIn += r.usage.tokensIn;
      tokensOut += r.usage.tokensOut;
      costUsd += r.costUsd;
    }
    return { tokensIn, tokensOut, costUsd };
  }

  private async complete(runId: string, output: unknown): Promise<Run> {
    const run = await this.opts.db.updateRun(runId, {
      status: "completed",
      output,
      endedAt: new Date().toISOString(),
      ...(await this.totals(runId)),
    });
    this.emit(runId, { type: "run_completed", runId, run });
    return run;
  }

  private async fail(runId: string, error: string): Promise<Run> {
    const run = await this.opts.db.updateRun(runId, {
      status: "failed",
      error,
      endedAt: new Date().toISOString(),
      ...(await this.totals(runId)),
    });
    this.emit(runId, { type: "run_failed", runId, run });
    return run;
  }
}
