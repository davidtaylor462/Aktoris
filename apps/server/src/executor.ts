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
import { createHash } from "node:crypto";
import { NoopTracer, safeTracer, type AuditRecord, type SpanHandle, type Tracer } from "@aktoris/telemetry";
import { formatExecResult, type SandboxDriver } from "@aktoris/mcp-proxy";
import { namespaceFor, type MemoryService } from "@aktoris/memory";
import { checkBudget, evaluatePolicy, globMatch, redactString, redactValue } from "@aktoris/policy";
import {
  ExecArgs,
  FanoutArgs,
  HandoffArgs,
  MemoryDeleteArgs,
  MemoryGetArgs,
  MemorySearchArgs,
  MemorySetArgs,
  builtinToolDefs,
  isBuiltin,
  stepTypeFor,
} from "./builtins";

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
  memory?: MemoryService;
  /** Maximum sub-agent nesting (top-level run is depth 0). Default 3. */
  maxDepth?: number;
  /** Maximum tasks in one `aktoris.fanout`. Default 8. */
  maxFanout?: number;
  /**
   * Run queue hook. When set, resumable runs are requeued and `wake()` tells the worker; when absent the
   * executor resumes them directly (embedded/test mode).
   */
  scheduler?: { wake(): void };
  /** Tamper-evident ledger. When set, audit failures fail closed (see `audit()`). */
  audit?: { record(r: AuditRecord): Promise<unknown> };
  onAuditError?: (eventType: string, err: unknown) => void;
  /** OpenTelemetry-style tracer. Spans carry gen_ai.* metadata only, never prompts, arguments or outputs. */
  tracer?: Tracer;
  /** Enables the `aktoris.exec` built-in. Absent means the tool does not exist for any agent. */
  sandbox?: SandboxDriver;
}

interface RunCtx {
  run: Run;
  spec: AgentSpec;
}
interface Usage {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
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
  /** Spend of delegated child runs, rolled into the parent's budget. */
  usage?: Usage;
}
interface ChildOutcome {
  ok: boolean;
  text: string;
  paused?: string; // child run id, when it is waiting for approval
  usage?: Usage;
}

const PAUSED = Symbol("paused");
const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);

export class RunExecutor {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly inflight = new Map<string, Promise<Run>>();

  private readonly tracer: Tracer;
  /** Live span of each executing run, and of its currently executing tool call (the parent of sub-agent runs). */
  private readonly runSpans = new Map<string, SpanHandle>();
  private readonly toolSpans = new Map<string, SpanHandle>();

  constructor(private readonly opts: ExecutorOptions) {
    this.tracer = safeTracer(opts.tracer ?? new NoopTracer());
  }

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
    const p = this.doExecute(runId)
      .then(async (run) => {
        await this.notifyParent(run);
        return run;
      })
      .finally(() => {
        if (this.inflight.get(runId) === p) this.inflight.delete(runId);
      });
    this.inflight.set(runId, p);
    return p;
  }

  /** Records a human decision on an approval and resumes the run in the background. */
  async resolveApproval(approvalId: string, decision: "approved" | "rejected", decidedBy: string): Promise<Approval> {
    const approval = await this.opts.db.decideApproval(approvalId, decision, decidedBy);
    this.emit(approval.runId, { type: "approval_decided", runId: approval.runId, approval });
    await this.requeue(approval.runId);
    return approval;
  }

  /** waiting_approval -> queued, then wake the worker (or resume directly when no worker is attached). */
  private async requeue(runId: string): Promise<void> {
    if (!(await this.opts.db.requeueRun(runId))) return;
    if (this.opts.scheduler) this.opts.scheduler.wake();
    else this.execute(runId).catch(() => {});
  }

  /** A finished child unblocks a parent that paused waiting for it. */
  private async notifyParent(run: Run): Promise<void> {
    if (!run.parentRunId || !TERMINAL.has(run.status)) return;
    const parent = await this.opts.db.getRun(run.parentRunId);
    if (parent?.status === "waiting_approval") await this.requeue(parent.id);
  }

  /**
   * Appends to the audit ledger. Never throws: returns false when the write failed, so the caller can fail
   * closed in the way that fits the event (deny a tool call, fail the run).
   */
  private async audit(runId: string, eventType: string, payload: unknown, actor = "executor"): Promise<boolean> {
    if (!this.opts.audit) return true;
    try {
      await this.opts.audit.record({ runId, actor, eventType, payload });
      return true;
    } catch (err) {
      this.opts.onAuditError?.(eventType, err);
      return false;
    }
  }

  private emit(runId: string, event: RunEvent): void {
    for (const l of this.listeners.get(runId) ?? []) l(event);
  }

  /** One span per execution pass: a resume after an approval starts a fresh `invoke_agent` span for the same run. */
  private async doExecute(runId: string): Promise<Run> {
    const first = await this.opts.db.getRun(runId);
    if (!first) throw new Error(`run not found: ${runId}`);
    if (TERMINAL.has(first.status)) return first;
    const agent = await this.opts.db.getAgent(first.agentId);
    const parent = first.parentRunId ? (this.toolSpans.get(first.parentRunId) ?? null) : null;
    const span = this.tracer.startSpan(`invoke_agent ${agent?.slug ?? first.agentId}`, {
      parent,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": agent?.slug,
        "gen_ai.agent.id": first.agentId,
        "aktoris.run.id": runId,
        ...(first.parentRunId ? { "aktoris.parent_run.id": first.parentRunId } : {}),
      },
    });
    this.runSpans.set(runId, span);
    try {
      const run = await this.runPass(runId);
      span.setAttributes({ "aktoris.run.status": run.status, "gen_ai.usage.input_tokens": run.tokensIn, "gen_ai.usage.output_tokens": run.tokensOut, "aktoris.cost_usd": run.costUsd });
      span.end(run.status === "failed" || run.status === "budget_exceeded" ? { error: run.error ?? run.status } : undefined);
      return run;
    } catch (err) {
      span.end({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      this.runSpans.delete(runId);
    }
  }

  private async runPass(runId: string): Promise<Run> {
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

    const proxyDefs = this.opts.tools ? await this.opts.tools.listTools().catch(() => []) : [];
    const allToolDefs = [...proxyDefs, ...builtinToolDefs(this.opts.memory !== undefined, this.opts.sandbox !== undefined)];
    const visible = allToolDefs.filter((t) => spec.allowedTools.some((g) => globMatch(g, t.name)));
    const riskOf = new Map(allToolDefs.map((t) => [t.name, t.riskTier]));

    const firstStart = run.startedAt === null;
    run = await db.updateRun(runId, { status: "running", startedAt: run.startedAt ?? new Date().toISOString() });
    if (firstStart && !(await this.audit(runId, "run.started", { agent: spec.slug, version: spec.version, model: spec.model, input: run.input }))) {
      return this.finish(runId, "failed", "audit write failed (run.started): refusing to run unaudited");
    }

    const steps = new Map((await db.listSteps(runId)).map((s) => [s.seq, s]));
    const history: ChatMessage[] = [
      { role: "system", content: spec.systemPrompt },
    ];
    if (run.threadId) {
      for (const prior of await db.listRunsByThread(run.threadId)) {
        if (prior.id === runId) break;
        if (prior.status !== "completed") continue;
        history.push({ role: "user", content: asText(prior.input) });
        history.push({ role: "assistant", content: (prior.output as { text?: string } | null)?.text ?? "" });
      }
    }
    history.push({ role: "user", content: asText(run.input) });
    const ctx: RunCtx = { run, spec };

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
        const llmSpan = this.tracer.startSpan(`chat ${spec.model.model}`, {
          parent: this.runSpans.get(runId) ?? null,
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": spec.model.provider,
            "gen_ai.request.model": spec.model.model,
            "gen_ai.request.max_tokens": spec.model.maxTokens,
            "aktoris.step.seq": seq,
          },
        });
        try {
          response = await provider.complete(request);
          llmSpan.setAttributes({
            "gen_ai.usage.input_tokens": response.usage.tokensIn,
            "gen_ai.usage.output_tokens": response.usage.tokensOut,
            "aktoris.cost_usd": response.costUsd,
          });
          llmSpan.end();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          llmSpan.end({ error: message });
          await db.updateStep(step.id, { status: "failed", output: { error: message }, latencyMs: Date.now() - t0 });
          await this.audit(runId, "llm.error", { seq, model: spec.model.model, error: message });
          return this.finish(runId, "failed", `llm_call failed at step ${seq}: ${message}`);
        }
        step = await db.updateStep(step.id, {
          status: "completed",
          output: response,
          latencyMs: Date.now() - t0,
          costUsd: response.costUsd,
        });
        this.emit(runId, { type: "step_completed", runId, step });
        const audited = await this.audit(runId, "llm.call", {
          seq,
          model: spec.model.model,
          requestSha256: createHash("sha256").update(JSON.stringify(request)).digest("hex"),
          messageCount: request.messages.length,
          text: response.text,
          toolCalls: response.toolCalls,
          usage: response.usage,
          costUsd: response.costUsd,
        });
        if (!audited) return this.finish(runId, "failed", `audit write failed (llm.call at step ${seq})`);
      }
      seq++;

      history.push({ role: "assistant", content: response.text, toolCalls: response.toolCalls });
      if (response.toolCalls.length === 0) {
        return this.finish(runId, "completed", null, { text: response.text });
      }

      // ---- tool steps ----
      for (const call of response.toolCalls) {
        const out = await this.toolStep({
          ctx,
          seq,
          call,
          existing: steps.get(seq),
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
    ctx: RunCtx;
    seq: number;
    call: ToolCall;
    existing: RunStep | undefined;
    rules: NonNullable<Awaited<ReturnType<Db["getPolicy"]>>>;
    riskTier: ToolDef["riskTier"];
  }): Promise<ToolResult | typeof PAUSED> {
    const { db } = this.opts;
    const runId = a.ctx.run.id;
    const key = `${runId}:${a.seq}:tool_call`;
    let step = a.existing;
    if (step?.status === "completed") return (step.output as ToolStepOutput).result;

    let input: ToolStepInput;
    if (step) {
      input = step.input as ToolStepInput; // resumed: never re-evaluate, the recorded decision stands
    } else {
      const totals = await this.totals(runId);
      let decision = evaluatePolicy(a.rules, {
        tool: a.call.name,
        args: a.call.args,
        allowedTools: a.ctx.spec.allowedTools,
        cumulativeUsd: totals.costUsd,
        riskTier: a.riskTier,
      });
      input = {
        name: a.call.name,
        args: decision.action === "redact" ? (redactValue(a.call.args) as Record<string, unknown>) : a.call.args,
        decision,
      };
      // Invariant 2: if the decision cannot be written to the ledger, the call does not happen.
      const recorded = await this.audit(runId, "tool.decision", { seq: a.seq, tool: input.name, args: input.args, riskTier: a.riskTier, decision }, "policy");
      if (!recorded) {
        decision = { action: "deny", reason: "audit log unavailable; refusing to act unaudited (fail-closed)" };
        input = { ...input, decision };
      }
      step = await db.appendStep({
        runId,
        seq: a.seq,
        type: stepTypeFor(a.call.name),
        idempotencyKey: key,
        input,
        status: decision.action === "hold" ? "pending" : "running",
      });
    }
    const { decision } = input;
    const toolSpan = this.tracer.startSpan(`execute_tool ${input.name}`, {
      parent: this.runSpans.get(runId) ?? null,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": input.name,
        "aktoris.policy.decision": decision.action,
        "aktoris.risk_tier": a.riskTier,
        "aktoris.step.seq": a.seq,
      },
    });
    this.toolSpans.set(runId, toolSpan);
    try {
      return await this.runToolStep(a, { step, input, key, decision, toolSpan });
    } finally {
      this.toolSpans.delete(runId);
      toolSpan.end(); // no-op when already ended with a result
    }
  }

  private async runToolStep(
    a: Parameters<RunExecutor["toolStep"]>[0],
    s: { step: RunStep; input: ToolStepInput; key: string; decision: ToolStepInput["decision"]; toolSpan: SpanHandle },
  ): Promise<ToolResult | typeof PAUSED> {
    const { db } = this.opts;
    const runId = a.ctx.run.id;
    const { step, input, key, decision, toolSpan } = s;
    const timing: { execStartedAt?: number } = {}; // wall time of the execution itself, excluding any wait for approval
    const finish = async (result: ToolResult, usage?: Usage, executed = false): Promise<ToolResult> => {
      toolSpan.setAttributes({ "aktoris.tool.executed": executed });
      toolSpan.end(result.isError ? { error: result.text.slice(0, 200) } : undefined);
      await this.audit(runId, "tool.result", { seq: a.seq, tool: input.name, executed, isError: result.isError, text: result.text.slice(0, 4000), ...(usage ? { usage } : {}) });
      const done = await db.updateStep(step.id, {
        status: "completed",
        output: { decision, result, ...(usage ? { usage } : {}) } satisfies ToolStepOutput,
        latencyMs: timing.execStartedAt === undefined ? 0 : Date.now() - timing.execStartedAt,
        ...(usage ? { costUsd: usage.costUsd } : {}),
      });
      this.emit(runId, { type: "step_completed", runId, step: done });
      return result;
    };

    if (decision.action === "deny") {
      return finish({ text: `Error: denied by policy: ${decision.reason}`, isError: true });
    }

    if (decision.action === "hold") {
      let approval = await db.getApprovalByStep(step.id);
      const isNew = approval === null;
      // createApproval also marks the run waiting_approval, atomically.
      approval ??= await db.createApproval({
        runId,
        stepId: step.id,
        toolName: input.name,
        args: input.args,
        reason: decision.reason,
      });
      if (isNew) {
        this.emit(runId, { type: "approval_requested", runId, approval });
        await this.audit(runId, "approval.requested", { approvalId: approval.id, tool: input.name, args: input.args, reason: decision.reason }, "policy");
      }
      
      if (approval.status === "pending" && this.opts.approvalTtlMs !== undefined) {
        if (Date.now() - Date.parse(approval.createdAt) > this.opts.approvalTtlMs) {
          approval = await db.decideApproval(approval.id, "expired", "system");
          this.emit(runId, { type: "approval_decided", runId, approval });
        }
      }
      if (approval.status === "pending") {
        await db.updateRun(runId, { status: "waiting_approval" });
        // The decision may have landed before the line above; if so, hand the run back to the queue.
        const fresh = await db.getApproval(approval.id);
        if (fresh?.status !== "pending") await this.requeue(runId);
        return PAUSED;
      }
      // The decision is audited when the call is released: if that cannot be written, the call is refused.
      const decided = await this.audit(
        runId,
        "approval.decided",
        { approvalId: approval.id, tool: input.name, status: approval.status, decidedBy: approval.decidedBy, decidedAt: approval.decidedAt },
        approval.decidedBy && approval.decidedBy !== "system" ? `human:${approval.decidedBy}` : "system",
      );
      if (!decided) return finish({ text: "Error: denied by policy: audit log unavailable; refusing to act unaudited (fail-closed)", isError: true });
      if (approval.status !== "approved") {
        const why = approval.status === "expired" ? "approval expired" : "rejected by approver";
        return finish({ text: `Error: tool call not executed: ${why}`, isError: true });
      }
    }

    // allow / redact / approved hold: execute at the proxy boundary.
    let result: ToolResult;
    let usage: Usage | undefined;
    timing.execStartedAt = Date.now();
    try {
      if (isBuiltin(input.name)) {
        const out = await this.runBuiltin(a.ctx, input.name, input.args, key);
        if (out === PAUSED) return PAUSED;
        ({ result, usage } = out);
      } else if (!this.opts.tools) {
        result = { text: "Error: no tools are configured on this server", isError: true };
      } else {
        result = await this.opts.tools.call(input.name, input.args, { idempotencyKey: key });
      }
    } catch (err) {
      result = { text: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
    if (decision.action === "redact") result = { ...result, text: redactString(result.text) };
    return finish(result, usage, true);
  }

  // ---------------------------------------------------------------- built-in tools

  private async runBuiltin(
    ctx: RunCtx,
    name: string,
    args: Record<string, unknown>,
    key: string,
  ): Promise<{ result: ToolResult; usage?: Usage } | typeof PAUSED> {
    switch (name) {
      case "aktoris.handoff": {
        const task = HandoffArgs.parse(args);
        const out = await this.delegate(ctx, [task], key);
        if (out === PAUSED) return PAUSED;
        const r = out.outcomes[0] as ChildOutcome;
        return { result: { text: r.ok ? r.text : `Error: ${r.text}`, isError: !r.ok }, usage: out.usage };
      }
      case "aktoris.fanout": {
        const { tasks } = FanoutArgs.parse(args);
        const max = this.opts.maxFanout ?? 8;
        if (tasks.length > max) return { result: { text: `Error: fan-out is limited to at most ${max} tasks`, isError: true } };
        const out = await this.delegate(ctx, tasks, key);
        if (out === PAUSED) return PAUSED;
        const payload = out.outcomes.map((o, i) => ({ agent: (tasks[i] as { agent: string }).agent, ok: o.ok, text: o.text }));
        return { result: { text: JSON.stringify(payload), isError: false }, usage: out.usage };
      }
      case "aktoris.exec": {
        if (!this.opts.sandbox) return { result: { text: "Error: no sandbox is configured on this server", isError: true } };
        const parsed = ExecArgs.safeParse(args);
        if (!parsed.success) return { result: { text: `Error: invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, isError: true } };
        try {
          return { result: formatExecResult(await this.opts.sandbox.exec(parsed.data)) };
        } catch (err) {
          return { result: { text: `Error: sandbox failure: ${err instanceof Error ? err.message : String(err)}`, isError: true } };
        }
      }
      default:
        return { result: await this.runMemoryTool(ctx, name, args) };
    }
  }

  private async runMemoryTool(ctx: RunCtx, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const memory = this.opts.memory;
    if (!memory) return { text: "Error: memory is not configured on this server", isError: true };
    const ns = (scope: "agent" | "thread" | "run") =>
      namespaceFor(scope, { agentSlug: ctx.spec.slug, runId: ctx.run.id, threadId: ctx.run.threadId });
    switch (name) {
      case "aktoris.memory_set": {
        const a = MemorySetArgs.parse(args);
        await memory.set(ns(a.scope), a.key, a.value);
        return { text: `stored "${a.key}"`, isError: false };
      }
      case "aktoris.memory_get": {
        const a = MemoryGetArgs.parse(args);
        const entry = await memory.get(ns(a.scope), a.key);
        return { text: entry ? entry.value : `no entry for "${a.key}"`, isError: false };
      }
      case "aktoris.memory_delete": {
        const a = MemoryDeleteArgs.parse(args);
        const gone = await memory.delete(ns(a.scope), a.key);
        return { text: gone ? `deleted "${a.key}"` : `no entry for "${a.key}"`, isError: false };
      }
      case "aktoris.memory_search": {
        const a = MemorySearchArgs.parse(args);
        return { text: JSON.stringify(await memory.search(ns(a.scope), a.query, a.limit)), isError: false };
      }
      default:
        return { text: `Error: unknown built-in tool: ${name}`, isError: true };
    }
  }

  /** Runs sub-agents as child runs (in parallel). Child runs are found by key on resume, never duplicated. */
  private async delegate(
    ctx: RunCtx,
    tasks: Array<{ agent: string; input: string }>,
    key: string,
  ): Promise<{ outcomes: ChildOutcome[]; usage: Usage } | typeof PAUSED> {
    const maxDepth = this.opts.maxDepth ?? 3;
    if ((await this.depthOf(ctx.run)) + 1 > maxDepth) {
      const text = `maximum handoff depth (${maxDepth}) reached`;
      return { outcomes: tasks.map(() => ({ ok: false, text })), usage: { tokensIn: 0, tokensOut: 0, costUsd: 0 } };
    }
    const outcomes = await Promise.all(tasks.map((t, i) => this.runChild(ctx, `${key}:${i}`, t)));
    const paused = outcomes.flatMap((o) => (o.paused ? [o.paused] : []));
    if (paused.length > 0) {
      const { db } = this.opts;
      await db.updateRun(ctx.run.id, { status: "waiting_approval" });
      // If every paused child was unblocked while we were pausing, nobody will requeue us: do it ourselves.
      const states = await Promise.all(paused.map((id) => db.getRun(id)));
      if (!states.some((r) => r?.status === "waiting_approval")) await this.requeue(ctx.run.id);
      return PAUSED;
    }
    const usage = outcomes.reduce<Usage>(
      (u, o) => ({
        tokensIn: u.tokensIn + (o.usage?.tokensIn ?? 0),
        tokensOut: u.tokensOut + (o.usage?.tokensOut ?? 0),
        costUsd: u.costUsd + (o.usage?.costUsd ?? 0),
      }),
      { tokensIn: 0, tokensOut: 0, costUsd: 0 },
    );
    return { outcomes, usage };
  }

  private async runChild(ctx: RunCtx, childKey: string, task: { agent: string; input: string }): Promise<ChildOutcome> {
    const { db } = this.opts;
    if (ctx.spec.handoffs && !ctx.spec.handoffs.includes(task.agent)) {
      return { ok: false, text: `agent "${task.agent}" is not in this agent's handoffs allowlist` };
    }
    let child = await db.findChildRun(ctx.run.id, childKey);
    if (!child) {
      const target = await db.findAgentBySlug(task.agent);
      if (!target) return { ok: false, text: `unknown agent: ${task.agent}` };
      child = await db.createRun({ agentId: target.id, input: task.input, parentRunId: ctx.run.id, parentStepKey: childKey, inline: true });
    }
    const final = await this.execute(child.id);
    if (final.status === "waiting_approval") return { ok: false, text: "", paused: final.id };
    const usage = { tokensIn: final.tokensIn, tokensOut: final.tokensOut, costUsd: final.costUsd };
    if (final.status === "completed") return { ok: true, text: (final.output as { text?: string } | null)?.text ?? "", usage };
    return { ok: false, text: `sub-agent ${task.agent} ${final.status}: ${final.error ?? "no error recorded"}`, usage };
  }

  private async depthOf(run: Run): Promise<number> {
    let depth = 0;
    let current: Run | null = run;
    while (current?.parentRunId) {
      depth++;
      current = await this.opts.db.getRun(current.parentRunId);
    }
    return depth;
  }

  private async totals(runId: string) {
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd = 0;
    for (const s of await this.opts.db.listSteps(runId)) {
      if (s.status !== "completed") continue;
      if (s.type === "llm_call") {
        const r = ModelResponseSchema.parse(s.output);
        tokensIn += r.usage.tokensIn;
        tokensOut += r.usage.tokensOut;
        costUsd += r.costUsd;
      } else if (s.type === "handoff") {
        const u = (s.output as ToolStepOutput).usage;
        if (u) {
          tokensIn += u.tokensIn;
          tokensOut += u.tokensOut;
          costUsd += u.costUsd;
        }
      }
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
    await this.audit(runId, "run.finished", { status, error, output, tokensIn: run.tokensIn, tokensOut: run.tokensOut, costUsd: run.costUsd });
    this.emit(runId, status === "completed" ? { type: "run_completed", runId, run } : { type: "run_failed", runId, run });
    return run;
  }
}

function asText(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}
