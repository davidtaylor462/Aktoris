import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse, RunEvent } from "@aktoris/core";
import { createSqliteDb, type Db } from "@aktoris/db";
import { MockModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";

const spec: AgentSpec = {
  slug: "a",
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: "sys",
  allowedTools: [],
};
const final = (text: string): ModelResponse => ({ text, toolCalls: [], usage: { tokensIn: 10, tokensOut: 5 }, costUsd: 0.01 });
const more = (text: string): ModelResponse => ({
  text,
  toolCalls: [{ id: "t", name: "noop", args: {} }],
  usage: { tokensIn: 10, tokensOut: 5 },
  costUsd: 0.01,
});

async function setup(db: Db = createSqliteDb(":memory:")) {
  const agentId = await db.saveAgent(spec);
  const run = await db.createRun({ agentId, input: "go" });
  return { db, run };
}

/** Db wrapper that "kills the process" (throws) at a chosen write. */
function crashingDb(db: Db, crashOn: (op: string, arg: unknown) => boolean): Db {
  return new Proxy(db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (crashOn(String(prop), args[0] ?? args)) throw new Error("SIMULATED_CRASH");
        return v.apply(target, args);
      };
    },
  });
}

describe("RunExecutor", () => {
  it("completes a single-turn run and journals one llm_call step", async () => {
    const { db, run } = await setup();
    const provider = new MockModelProvider([final("hello")]);
    const out = await new RunExecutor({ db, provider }).execute(run.id);
    expect(out.status).toBe("completed");
    expect(out.output).toEqual({ text: "hello" });
    expect(out.tokensIn).toBe(10);
    expect(out.costUsd).toBeCloseTo(0.01);
    const steps = await db.listSteps(run.id);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ type: "llm_call", status: "completed", idempotencyKey: `${run.id}:0:llm_call` });
  });

  it("continues across turns while the model requests tools, summing usage", async () => {
    const { db, run } = await setup();
    const provider = new MockModelProvider([more("a"), more("b"), final("c")]);
    const out = await new RunExecutor({ db, provider }).execute(run.id);
    expect(out.status).toBe("completed");
    expect(out.tokensIn).toBe(30);
    expect(provider.calls[2]!.messages.length).toBeGreaterThan(provider.calls[0]!.messages.length);
    // 3 llm_call steps interleaved with 2 (policy-denied: tool not allowed) tool_call steps
    const steps = await db.listSteps(run.id);
    expect(steps.map((s) => s.type)).toEqual(["llm_call", "tool_call", "llm_call", "tool_call", "llm_call"]);
    expect(steps[1]?.output).toMatchObject({ decision: { action: "deny" } });
  });

  it("resumes after a crash between steps without re-calling completed steps", async () => {
    const { db, run } = await setup();
    const p1 = new MockModelProvider([more("a"), more("b"), final("c")]);
    const crashing = crashingDb(db, (op, arg) => op === "appendStep" && (arg as { seq: number }).seq === 4);
    await expect(new RunExecutor({ db: crashing, provider: p1 }).execute(run.id)).rejects.toThrow("SIMULATED_CRASH");
    expect(p1.calls).toHaveLength(2);
    expect((await db.getRun(run.id))?.status).toBe("running");

    const p2 = new MockModelProvider([final("c")]);
    const out = await new RunExecutor({ db, provider: p2 }).execute(run.id);
    expect(p2.calls).toHaveLength(1);
    expect(out.status).toBe("completed");
    expect(await db.listSteps(run.id)).toHaveLength(5);
    expect(out.tokensIn).toBe(30);
  });

  it("re-executes only the step left running when the crash hit before it was completed", async () => {
    const { db, run } = await setup();
    const p1 = new MockModelProvider([more("a"), final("b")]);
    const crashing = crashingDb(
      db,
      (op, arg) => op === "updateStep" && typeof arg === "string" && crashFlag.hit++ === 2,
    );
    const crashFlag = { hit: 0 };
    await expect(new RunExecutor({ db: crashing, provider: p1 }).execute(run.id)).rejects.toThrow("SIMULATED_CRASH");
    const steps = await db.listSteps(run.id);
    expect(steps.map((s) => s.status)).toEqual(["completed", "completed", "running"]);

    const p2 = new MockModelProvider([final("b")]);
    const out = await new RunExecutor({ db, provider: p2 }).execute(run.id);
    expect(p2.calls).toHaveLength(1);
    expect(out.status).toBe("completed");
    expect(await db.listSteps(run.id)).toHaveLength(3);
  });

  it("returns a completed run without any model call", async () => {
    const { db, run } = await setup();
    await new RunExecutor({ db, provider: new MockModelProvider([final("x")]) }).execute(run.id);
    const p = new MockModelProvider([]);
    const out = await new RunExecutor({ db, provider: p }).execute(run.id);
    expect(out.status).toBe("completed");
    expect(p.calls).toHaveLength(0);
  });

  it("marks step and run failed on provider error, without retrying", async () => {
    const { db, run } = await setup();
    const p = new MockModelProvider([new Error("429 rate limited")]);
    const out = await new RunExecutor({ db, provider: p }).execute(run.id);
    expect(out.status).toBe("failed");
    expect(out.error).toContain("429");
    expect(p.calls).toHaveLength(1);
    expect((await db.listSteps(run.id))[0]?.status).toBe("failed");
  });

  it("fails the run when maxTurns is exceeded", async () => {
    const { db, run } = await setup();
    const p = new MockModelProvider([more("a"), more("b"), more("c")]);
    const out = await new RunExecutor({ db, provider: p, maxTurns: 2 }).execute(run.id);
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/max turns/i);
    expect(p.calls).toHaveLength(2);
  });

  it("deduplicates concurrent execute calls for the same run", async () => {
    const { db, run } = await setup();
    const p = new MockModelProvider([final("x")]);
    const ex = new RunExecutor({ db, provider: p });
    const [a, b] = await Promise.all([ex.execute(run.id), ex.execute(run.id)]);
    expect(a.id).toBe(b.id);
    expect(p.calls).toHaveLength(1);
  });

  it("emits step and run events", async () => {
    const { db, run } = await setup();
    const ex = new RunExecutor({ db, provider: new MockModelProvider([final("x")]) });
    const seen: string[] = [];
    ex.subscribe(run.id, (e: RunEvent) => seen.push(e.type));
    await ex.execute(run.id);
    expect(seen).toEqual(["step_started", "step_completed", "run_completed"]);
  });
});
