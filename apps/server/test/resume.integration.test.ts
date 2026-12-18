import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentSpec, ModelResponse } from "@aktoris/core";
import { createSqliteDb, type Db } from "@aktoris/db";
import { MockModelProvider } from "@aktoris/model-router";
import { RunExecutor } from "../src/executor";

const spec: AgentSpec = {
  slug: "a",
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: "sys",
  allowedTools: [],
};
const resp = (text: string, more: boolean): ModelResponse => ({
  text,
  toolCalls: more ? [{ id: "t", name: "noop", args: {} }] : [],
  usage: { tokensIn: 10, tokensOut: 5 },
  costUsd: 0.01,
});

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function dieAtStep(db: Db, seq: number): Db {
  return new Proxy(db, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => {
        if (p === "appendStep" && (a[0] as { seq: number }).seq === seq) throw new Error("PROCESS_KILLED");
        return v.apply(t, a);
      };
    },
  });
}

it("a run killed mid-execution resumes from its checkpoint without re-calling completed steps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aktoris-resume-"));
  dirs.push(dir);
  const path = join(dir, "aktoris.db");

  // Process 1: three-turn run (llm, tool, llm, tool, llm), killed when it tries to start step 4.
  const db1 = createSqliteDb(path);
  const agentId = await db1.saveAgent(spec);
  const run = await db1.createRun({ agentId, input: "go" });
  const p1 = new MockModelProvider([resp("one", true), resp("two", true), resp("three", false)]);
  await expect(new RunExecutor({ db: dieAtStep(db1, 4), provider: p1 }).execute(run.id)).rejects.toThrow("PROCESS_KILLED");
  expect(p1.calls).toHaveLength(2);
  db1.close();

  // Process 2: fresh DB connection, fresh executor, provider scripted with ONLY the remaining turn.
  const db2 = createSqliteDb(path);
  const p2 = new MockModelProvider([resp("three", false)]);
  const out = await new RunExecutor({ db: db2, provider: p2 }).execute(run.id);

  expect(p2.calls).toHaveLength(1);
  expect(out.status).toBe("completed");
  expect(out.output).toEqual({ text: "three" });
  const steps = await db2.listSteps(run.id);
  expect(steps.map((s) => [s.seq, s.type, s.status])).toEqual([
    [0, "llm_call", "completed"],
    [1, "tool_call", "completed"],
    [2, "llm_call", "completed"],
    [3, "tool_call", "completed"],
    [4, "llm_call", "completed"],
  ]);
  expect(out.tokensIn).toBe(30);
  db2.close();
});
