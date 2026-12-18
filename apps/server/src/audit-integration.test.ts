import { describe, expect, it } from "vitest";
import type { AgentSpec, AuditEvent, ModelResponse, PolicyRule } from "@aktoris/core";
import { createSqliteDb, type Db } from "@aktoris/db";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider } from "@aktoris/model-router";
import { AuditLog, type AuditRecord } from "@aktoris/telemetry";
import { RunExecutor } from "./executor";

const usage = { tokensIn: 10, tokensOut: 5 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0.01 });
const call = (name: string, args: Record<string, unknown> = {}): ModelResponse => ({ text: "", toolCalls: [{ id: "c", name, args }], usage, costUsd: 0.01 });
const spec: AgentSpec = { slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s", allowedTools: ["fs.*"] };
const rule = (r: Partial<PolicyRule> & Pick<PolicyRule, "id" | "action">): PolicyRule => ({ name: r.id, match: {}, ...r });

function setup(rules?: PolicyRule[], auditOverride?: (log: AuditLog) => { record(r: AuditRecord): Promise<unknown> }) {
  const db = createSqliteDb(":memory:");
  const executed: Array<Record<string, unknown>> = [];
  const tools = new ToolProxy({
    fs: new StaticToolProvider([
      { def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" }, handler: async (a) => (executed.push(a), { text: "wrote it", isError: false }) },
    ]),
  });
  const log = new AuditLog(db);
  const audit = auditOverride ? auditOverride(log) : log;
  const make = (provider: MockModelProvider, database: Db = db) => new RunExecutor({ db: database, provider, tools, audit });
  const start = async (input = "go") => {
    if (rules) await db.putPolicy("pol", rules);
    const id = await db.saveAgent(rules ? { ...spec, policyId: "pol" } : spec);
    return db.createRun({ agentId: id, input });
  };
  return { db, log, executed, make, start };
}
const types = (events: AuditEvent[]) => events.map((e) => e.eventType);

describe("audit trail", () => {
  it("records the full lifecycle of a run as a verifiable chain", async () => {
    const t = setup();
    const run = await t.start("do it");
    await t.make(new MockModelProvider([call("fs.write", { p: "/a" }), say("done")])).execute(run.id);
    const events = await t.db.listAudit({ runId: run.id });
    expect(types(events)).toEqual(["run.started", "llm.call", "tool.decision", "tool.result", "llm.call", "run.finished"]);
    expect(events[0]!.payload).toMatchObject({ agent: "a", input: "do it" });
    expect(events[2]!.payload).toMatchObject({ tool: "fs.write", args: { p: "/a" }, decision: { action: "allow" } });
    expect(events[3]!.payload).toMatchObject({ tool: "fs.write", isError: false, executed: true, text: "wrote it" });
    expect(events[5]!.payload).toMatchObject({ status: "completed" });
    expect((await t.log.verify()).ok).toBe(true);
  });

  it("audits denials, and audits redacted (not raw) arguments", async () => {
    const t = setup([rule({ id: "scrub", action: "redact", match: { tool: "fs.write" } })]);
    const run = await t.start();
    await t.make(new MockModelProvider([call("fs.write", { to: "bob@example.com" }), say("ok")])).execute(run.id);
    const decision = (await t.db.listAudit({ runId: run.id })).find((e) => e.eventType === "tool.decision")!;
    expect(JSON.stringify(decision.payload)).not.toContain("bob@example.com");
    expect(decision.payload).toMatchObject({ decision: { action: "redact" }, args: { to: "[REDACTED:email]" } });

    const t2 = setup([rule({ id: "no", action: "deny", match: { tool: "fs.write" } })]);
    const r2 = await t2.start();
    await t2.make(new MockModelProvider([call("fs.write"), say("ok")])).execute(r2.id);
    const events = await t2.db.listAudit({ runId: r2.id });
    expect(events.find((e) => e.eventType === "tool.decision")!.payload).toMatchObject({ decision: { action: "deny", ruleId: "no" } });
    expect(events.find((e) => e.eventType === "tool.result")!.payload).toMatchObject({ executed: false, isError: true });
  });

  it("audits the human approval with who decided, at the moment the call is released", async () => {
    const t = setup([rule({ id: "h", action: "hold", match: { tool: "fs.write" } })]);
    const run = await t.start();
    const ex = t.make(new MockModelProvider([call("fs.write", { p: "/x" }), say("done")]));
    await ex.execute(run.id);
    const [approval] = await t.db.listApprovals("pending");
    await ex.resolveApproval(approval!.id, "approved", "alice");
    for (let i = 0; i < 200 && (await t.db.getRun(run.id))?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 5));
    const events = await t.db.listAudit({ runId: run.id });
    expect(types(events)).toEqual(["run.started", "llm.call", "tool.decision", "approval.requested", "approval.decided", "tool.result", "llm.call", "run.finished"]);
    const decided = events.find((e) => e.eventType === "approval.decided")!;
    expect(decided.actor).toBe("human:alice");
    expect(decided.payload).toMatchObject({ status: "approved", decidedBy: "alice", tool: "fs.write" });
    expect((await t.log.verify()).ok).toBe(true);
  });

  it("a rejected approval is audited and the tool never runs", async () => {
    const t = setup([rule({ id: "h", action: "hold", match: { tool: "fs.write" } })]);
    const run = await t.start();
    const ex = t.make(new MockModelProvider([call("fs.write"), say("ok")]));
    await ex.execute(run.id);
    await ex.resolveApproval((await t.db.listApprovals("pending"))[0]!.id, "rejected", "bob");
    for (let i = 0; i < 200 && (await t.db.getRun(run.id))?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 5));
    expect(t.executed).toHaveLength(0);
    const decided = (await t.db.listAudit({ runId: run.id })).find((e) => e.eventType === "approval.decided")!;
    expect(decided).toMatchObject({ actor: "human:bob", payload: { status: "rejected" } });
  });

  it("does not duplicate audit events for steps replayed from the journal on resume", async () => {
    const t = setup();
    const run = await t.start();
    let updates = 0;
    const dying = new Proxy(t.db, {
      get(target, p, r) {
        const v = Reflect.get(target, p, r);
        if (typeof v !== "function") return v;
        return (...a: unknown[]) => {
          if (p === "updateStep" && ++updates === 3) throw new Error("SIMULATED_CRASH"); // llm0, tool, llm1 completion
          return v.apply(target, a);
        };
      },
    });
    await expect(t.make(new MockModelProvider([call("fs.write"), say("done")]), dying).execute(run.id)).rejects.toThrow("SIMULATED_CRASH");
    await t.make(new MockModelProvider([say("done")])).execute(run.id);
    const ev = types(await t.db.listAudit({ runId: run.id }));
    expect(ev.filter((x) => x === "run.started")).toHaveLength(1);
    expect(ev.filter((x) => x === "tool.decision")).toHaveLength(1);
    expect(ev.filter((x) => x === "llm.call")).toHaveLength(2); // one per model call actually made
    expect((await t.log.verify()).ok).toBe(true);
  });
});

describe("fail-closed auditing", () => {
  const failing = (eventType: string) => (log: AuditLog) => ({
    record: async (r: AuditRecord) => {
      if (r.eventType === eventType) throw new Error("ledger unavailable");
      return log.record(r);
    },
  });

  it("denies a tool call whose decision cannot be audited, and never executes it", async () => {
    const t = setup(undefined, failing("tool.decision"));
    const run = await t.start();
    const provider = new MockModelProvider([call("fs.write", { p: "/a" }), say("ok")]);
    const out = await t.make(provider).execute(run.id);
    expect(out.status).toBe("completed");
    expect(t.executed).toHaveLength(0);
    expect(provider.calls[1]!.messages.at(-1)!.content).toMatch(/denied by policy: audit log unavailable/i);
    const step = (await t.db.listSteps(run.id)).find((s) => s.type === "tool_call")!;
    expect(step.output).toMatchObject({ decision: { action: "deny" } });
  });

  it("refuses to release an approved call if the approval cannot be audited", async () => {
    const t = setup([rule({ id: "h", action: "hold", match: { tool: "fs.write" } })], failing("approval.decided"));
    const run = await t.start();
    const ex = t.make(new MockModelProvider([call("fs.write"), say("ok")]));
    await ex.execute(run.id);
    await ex.resolveApproval((await t.db.listApprovals("pending"))[0]!.id, "approved", "alice");
    for (let i = 0; i < 200 && (await t.db.getRun(run.id))?.status !== "completed"; i++) await new Promise((r) => setTimeout(r, 5));
    expect(t.executed).toHaveLength(0);
  });

  it("fails the run, before any model call, when run.started cannot be audited", async () => {
    const t = setup(undefined, failing("run.started"));
    const run = await t.start();
    const provider = new MockModelProvider([say("never")]);
    const out = await t.make(provider).execute(run.id);
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/audit/i);
    expect(provider.calls).toHaveLength(0);
  });

  it("fails the run when an llm.call cannot be audited", async () => {
    const t = setup(undefined, failing("llm.call"));
    const run = await t.start();
    const out = await t.make(new MockModelProvider([call("fs.write"), say("never")])).execute(run.id);
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/audit/i);
    expect(t.executed).toHaveLength(0);
  });

  it("works unchanged without an audit sink", async () => {
    const db = createSqliteDb(":memory:");
    const id = await db.saveAgent(spec);
    const run = await db.createRun({ agentId: id, input: "x" });
    const out = await new RunExecutor({ db, provider: new MockModelProvider([say("fine")]) }).execute(run.id);
    expect(out.status).toBe("completed");
  });
});
