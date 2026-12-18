import type {
  AgentSpec,
  Approval,
  ChatMessage,
  ModelResponse,
  PolicyDecision,
  Run,
  RunEvent,
  RunStep,
  ToolCall,
  ToolDef,
  ToolResult,
} from "@aktoris/core";
import { ModelResponse as ModelResponseSchema } from "@aktoris/core";
import type { Db } from "@aktoris/db";
import type { ModelProvider } from "@aktoris/model-router";
import { checkBudget, evaluatePolicy, globMatch, redactString, redactValue } from "@aktoris/policy";

/** What the executor needs from the MCP proxy (`ToolProxy` satisfies this). */
export interface ToolRunner {
  listTools(): Promise<ToolDef[]>;
  call(name: string, args: Record<string, unknown>, opts?: { idempotencyKey?: string }): Promise<ToolResult>;
}

export interface ExecutorOptions {
  db: Db;
  /** Provider used for every run; the server resolves it from the agent's model.provider. */
  provider: ModelProvider | ((spec: AgentSpec) => ModelProvider);
  tools?: ToolRunner;
  /** Fallback turn cap when the agent spec sets no budget.maxTurns. */
  maxTurns?: number;
  /** A pending approval older than this is expired and treated as rejected (fail-closed). */
  approvalTtlMs?: number;
}

type Listener = (e: RunEvent) => void;

interface ToolStepInput {
  name: string;
  args: Record<string, unknown>;
  decision: PolicyDecision;
}
interface ToolStepOutput {
  decision: PolicyDecision;
  result: ToolResult;
}

const PAUSED = Symbol("paused");
const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);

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

  /**
   * Runs (or resumes) a run. Executions of one run are serialized: a call that arrives while another is in
   * flight waits for it and then re-evaluates the run's state, so a resume can never be lost to a pausing run.
   */
  execute(runId: string): Promise<Run> {
    const existing = this.inflight.get(runId);
    if (existing) return existing.catch(() => undefined).then(() => this.execute(runId));
    const p = this.doExecute(runId).finally(() => {
      if (this.inflight.get(runId) === p) this.inflight.delete(runId);
    });
    this.inflight.set(runId, p);
    return p;
  }

  /** Records a human decision on an approval and resumes the run in the background. */
  async resolveApproval(approvalId: string, decision: "approved" | "rejected", decidedBy: string): Promise<Approval> {
    const approval = await this.opts.db.decideApproval(approvalId, decision, decidedBy);
    this.emit(approval.runId, { type: "approval_decided", runId: approval.runId, approval });
    this.execute(approval.runId).catch(() => {});
    return approval;
  }

  private emit(runId: string, event: RunEvent): void {
    for (const l of this.listeners.get(runId) ?? []) l(event);
  }

  private async doExecute(runId: string): Promise<Run> {
    const { db } = this.opts;
    let run = await db.getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (TERMINAL.has(run.status)) return run;

    const spec = await db.getAgent(run.agentId);
    if (!spec) return this.finish(runId, "failed", `agent not found: ${run.agentId}`);
    const provider = typeof this.opts.provider === "function" ? this.opts.provider(spec) : this.opts.provider;
    const maxTurns = spec.budget?.maxTurns ?? this.opts.maxTurns ?? 10;

    // Fail closed: an agent that names a policy which does not exist never runs ungoverned.
    let rules: Awaited<ReturnType<Db["getPolicy"]>> = [];
    if (spec.policyId) {
      rules = await db.getPolicy(spec.policyId);
      if (!rules) return this.finish(runId, "failed", `policy not found: ${spec.policyId}`);
    }

    const allToolDefs = this.opts.tools ? await this.opts.tools.listTools().catch(() => []) : [];
    const visible = allToolDefs.filter((t) => spec.allowedTools.some((g) => globMatch(g, t.name)));
    const riskOf = new Map(allToolDefs.map((t) => [t.name, t.riskTier]));

    run = await db.updateRun(runId, { status: "running", startedAt: run.startedAt ?? new Date().toISOString() });

    const steps = new Map((await db.listSteps(runId)).map((s) => [s.seq, s]));
    const history: ChatMessage[] = [
      { role: "system", content: spec.systemPrompt },
      { role: "user", content: typeof run.input === "string" ? run.input : JSON.stringify(run.input) },
    ];

    let seq = 0;
    for (let turn = 0; ; turn++) {
      if (turn >= maxTurns) return this.finish(runId, "failed", `max turns exceeded (${maxTurns})`);

      // ---- LLM step ----
      let step: RunStep | undefined = steps.get(seq);
      let response: ModelResponse;
      if (step?.status === "completed") {
        response = ModelResponseSchema.parse(step.output); // cached: no provider call
      } else {
        const totals = await this.totals(runId);
        const budget = checkBudget(spec.budget, { tokens: totals.tokensIn + totals.tokensOut, usd: totals.costUsd });
        if (!budget.ok) return this.finish(runId, "budget_exceeded", budget.reason);

        const request = {
          model: spec.model.model,
          messages: [...history],
          maxTokens: spec.model.maxTokens,
          ...(visible.length > 0 ? { tools: visible } : {}),
        };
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
          return this.finish(runId, "failed", `llm_call failed at step ${seq}: ${message}`);
        }
        step = await db.updateStep(step.id, {
          status: "completed",
          output: response,
          latencyMs: Date.now() - t0,
          costUsd: response.costUsd,
        });
        this.emit(runId, { type: "step_completed", runId, step });
      }
      seq++;

      history.push({ role: "assistant", content: response.text, toolCalls: response.toolCalls });
      if (response.toolCalls.length === 0) {
        return this.finish(runId, "completed", null, { text: response.text });
      }

      // ---- tool steps ----
      for (const call of response.toolCalls) {
        const out = await this.toolStep({
          runId,
          seq,
          call,
          existing: steps.get(seq),
          allowedTools: spec.allowedTools,
          rules: rules ?? [],
          riskTier: riskOf.get(call.name) ?? "medium",
        });
        if (out === PAUSED) return (await db.getRun(runId)) as Run;
        history.push({ role: "tool", toolCallId: call.id, content: out.text });
        seq++;
      }
    }
  }

  /** Gates, (maybe) holds, executes and journals one tool call. */
  private async toolStep(a: {
    runId: string;
    seq: number;
    call: ToolCall;
    existing: RunStep | undefined;
    allowedTools: string[];
    rules: NonNullable<Awaited<ReturnType<Db["getPolicy"]>>>;
    riskTier: ToolDef["riskTier"];
  }): Promise<ToolResult | typeof PAUSED> {
    const { db } = this.opts;
    const key = `${a.runId}:${a.seq}:tool_call`;
    let step = a.existing;
    if (step?.status === "completed") return (step.output as ToolStepOutput).result;

    let input: ToolStepInput;
    if (step) {
      input = step.input as ToolStepInput; // resumed: never re-evaluate, the recorded decision stands
    } else {
      const totals = await this.totals(a.runId);
      const decision = evaluatePolicy(a.rules, {
        tool: a.call.name,
        args: a.call.args,
        allowedTools: a.allowedTools,
        cumulativeUsd: totals.costUsd,
        riskTier: a.riskTier,
      });
      input = {
        name: a.call.name,
        args: decision.action === "redact" ? (redactValue(a.call.args) as Record<string, unknown>) : a.call.args,
        decision,
      };
      step = await db.appendStep({
        runId: a.runId,
        seq: a.seq,
        type: "tool_call",
        idempotencyKey: key,
        input,
        status: decision.action === "hold" ? "pending" : "running",
      });
    }
    const { decision } = input;
    const finish = async (result: ToolResult): Promise<ToolResult> => {
      const done = await db.updateStep(step.id, { status: "completed", output: { decision, result } satisfies ToolStepOutput });
      this.emit(a.runId, { type: "step_completed", runId: a.runId, step: done });
      return result;
    };

    if (decision.action === "deny") {
      return finish({ text: `Error: denied by policy: ${decision.reason}`, isError: true });
    }

    if (decision.action === "hold") {
      let approval = await db.getApprovalByStep(step.id);
      if (!approval) {
        approval = await db.createApproval({
          runId: a.runId,
          stepId: step.id,
          toolName: input.name,
          args: input.args,
          reason: decision.reason,
        });
        await db.updateRun(a.runId, { status: "waiting_approval" });
        this.emit(a.runId, { type: "approval_requested", runId: a.runId, approval });
      }
      if (approval.status === "pending" && this.opts.approvalTtlMs !== undefined) {
        if (Date.now() - Date.parse(approval.createdAt) > this.opts.approvalTtlMs) {
          approval = await db.decideApproval(approval.id, "expired", "system");
          this.emit(a.runId, { type: "approval_decided", runId: a.runId, approval });
        }
      }
      if (approval.status === "pending") {
        await db.updateRun(a.runId, { status: "waiting_approval" });
        return PAUSED;
      }
      if (approval.status !== "approved") {
        const why = approval.status === "expired" ? "approval expired" : "rejected by approver";
        return finish({ text: `Error: tool call not executed: ${why}`, isError: true });
      }
      await db.updateRun(a.runId, { status: "running" });
    }

    // allow / redact / approved hold: execute at the proxy boundary.
    let result: ToolResult;
    if (!this.opts.tools) {
      result = { text: "Error: no tools are configured on this server", isError: true };
    } else {
      try {
        result = await this.opts.tools.call(input.name, input.args, { idempotencyKey: key });
      } catch (err) {
        result = { text: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
    }
    if (decision.action === "redact") result = { ...result, text: redactString(result.text) };
    return finish(result);
  }

  private async totals(runId: string) {
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd = 0;
    for (const s of await this.opts.db.listSteps(runId)) {
      if (s.type !== "llm_call" || s.status !== "completed") continue;
      const r = ModelResponseSchema.parse(s.output);
      tokensIn += r.usage.tokensIn;
      tokensOut += r.usage.tokensOut;
      costUsd += r.costUsd;
    }
    return { tokensIn, tokensOut, costUsd };
  }

  private async finish(
    runId: string,
    status: "completed" | "failed" | "budget_exceeded",
    error: string | null,
    output: unknown = null,
  ): Promise<Run> {
    const run = await this.opts.db.updateRun(runId, {
      status,
      error,
      output,
      endedAt: new Date().toISOString(),
      ...(await this.totals(runId)),
    });
    this.emit(runId, status === "completed" ? { type: "run_completed", runId, run } : { type: "run_failed", runId, run });
    return run;
  }
}
