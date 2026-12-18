import { afterEach, describe, expect, it } from "vitest";
import type { AgentSpec, ModelResponse } from "@aktoris/core";
import { createSqliteDb, type Db } from "@aktoris/db";
import type { ModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "./executor";
import { Worker } from "./worker";

const spec: AgentSpec = { slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s", allowedTools: [] };
const reply = (text: string): ModelResponse => ({ text, toolCalls: [], usage: { tokensIn: 1, tokensOut: 1 }, costUsd: 0 });

function slowProvider(ms: number, onCall?: () => void) {
  const state = { calls: 0, active: 0, peak: 0 };
  const provider: ModelProvider = {
    name: "slow",
    async complete() {
      state.calls++;
      state.active++;
      state.peak = Math.max(state.peak, state.active);
      onCall?.();
      await new Promise((r) => setTimeout(r, ms));
      state.active--;
      return reply("ok");
    },
  };
  return { provider, state };
}

async function seedRuns(db: Db, n: number) {
  const agentId = await db.saveAgent(spec);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await db.createRun({ agentId, input: String(i) })).id);
  return ids;
}
async function until(fn: () => Promise<boolean>, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}
const allDone = (db: Db, ids: string[]) => async () => (await Promise.all(ids.map((i) => db.getRun(i)))).every((r) => r?.status === "completed");

const workers: Worker[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
});
const mk = (db: Db, provider: ModelProvider, o: Partial<ConstructorParameters<typeof Worker>[0]> = {}) => {
  const w = new Worker({ db, executor: new RunExecutor({ db, provider }), pollMs: 20, ...o });
  workers.push(w);
  return w;
};

describe("Worker", () => {
  it("executes queued runs, bounded by its concurrency", async () => {
    const db = createSqliteDb(":memory:");
    const ids = await seedRuns(db, 5);
    const { provider, state } = slowProvider(40);
    mk(db, provider, { concurrency: 2 }).start();
    await until(allDone(db, ids));
    expect(state.calls).toBe(5);
    expect(state.peak).toBe(2);
  });

  it("two workers sharing a database never execute the same run twice", async () => {
    const db = createSqliteDb(":memory:");
    const ids = await seedRuns(db, 8);
    const { provider, state } = slowProvider(10);
    mk(db, provider, { id: "w1", concurrency: 3 }).start();
    mk(db, provider, { id: "w2", concurrency: 3 }).start();
    await until(allDone(db, ids));
    expect(state.calls).toBe(8);
  });

  it("recovers a run abandoned by a dead worker once its lease expires", async () => {
    const db = createSqliteDb(":memory:");
    const [id] = await seedRuns(db, 1);
    await db.claimNextRun("dead-worker", 80); // claimed, then the process "died": never renewed or finished
    const { provider, state } = slowProvider(5);
    mk(db, provider, { leaseMs: 80 }).start();
    await new Promise((r) => setTimeout(r, 30));
    expect(state.calls).toBe(0); // lease still valid: hands off
    await until(allDone(db, [id!]));
    expect(state.calls).toBe(1);
  });

  it("heartbeats keep a long-running run from being stolen", async () => {
    const db = createSqliteDb(":memory:");
    const ids = await seedRuns(db, 1);
    const { provider, state } = slowProvider(300);
    mk(db, provider, { id: "w1", leaseMs: 90 }).start();
    mk(db, provider, { id: "w2", leaseMs: 90 }).start();
    await until(allDone(db, ids));
    expect(state.calls).toBe(1);
  });

  it("wake() picks up new work without waiting for the poll interval", async () => {
    const db = createSqliteDb(":memory:");
    const { provider } = slowProvider(1);
    const w = mk(db, provider, { pollMs: 60_000 });
    w.start();
    const ids = await seedRuns(db, 1);
    w.wake();
    await until(allDone(db, ids), 1000);
  });

  it("keeps working after an execution error and reports it", async () => {
    const db = createSqliteDb(":memory:");
    const ids = await seedRuns(db, 2);
    const errors: string[] = [];
    let n = 0;
    const provider: ModelProvider = { name: "p", complete: async () => (++n === 1 ? Promise.reject(new Error("boom")) : reply("ok")) };
    mk(db, provider, { concurrency: 1, onError: (id) => errors.push(id) }).start();
    await until(async () => (await Promise.all(ids.map((i) => db.getRun(i)))).every((r) => r?.status === "completed" || r?.status === "failed"));
    const statuses = (await Promise.all(ids.map((i) => db.getRun(i)))).map((r) => r?.status).sort();
    expect(statuses).toEqual(["completed", "failed"]); // provider errors fail the run, they do not kill the worker
  });

  it("stop() waits for in-flight runs", async () => {
    const db = createSqliteDb(":memory:");
    const ids = await seedRuns(db, 1);
    const { provider } = slowProvider(80);
    const w = mk(db, provider);
    w.start();
    await new Promise((r) => setTimeout(r, 40));
    await w.stop();
    expect((await db.getRun(ids[0]!))?.status).toBe("completed");
  });
});
