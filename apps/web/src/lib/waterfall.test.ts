import { describe, expect, it } from "vitest";
import type { RunStep } from "@aktoris/core";
import { describeStep, layoutWaterfall } from "./waterfall";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const step = (seq: number, offsetMs: number, over: Partial<RunStep> = {}): RunStep => ({
  id: `s${seq}`,
  runId: "r",
  seq,
  type: "llm_call",
  idempotencyKey: `k${seq}`,
  input: {},
  output: null,
  status: "completed",
  latencyMs: 100,
  costUsd: 0,
  createdAt: new Date(T0 + offsetMs).toISOString(),
  ...over,
});

describe("layoutWaterfall", () => {
  it("returns nothing for no steps", () => {
    expect(layoutWaterfall([], T0)).toEqual({ rows: [], totalMs: 0 });
  });

  it("places steps on a shared axis by createdAt and sizes them by latency", () => {
    const w = layoutWaterfall([step(0, 0, { latencyMs: 200 }), step(1, 200, { latencyMs: 600 }), step(2, 800, { latencyMs: 200 })], T0 + 1000);
    expect(w.totalMs).toBe(1000);
    expect(w.rows.map((r) => [r.startMs, r.durationMs])).toEqual([[0, 200], [200, 600], [800, 200]]);
    expect(w.rows.map((r) => [r.leftPct, r.widthPct])).toEqual([[0, 20], [20, 60], [80, 20]]);
  });

  it("orders by seq even if given out of order", () => {
    const w = layoutWaterfall([step(1, 100), step(0, 0)], T0 + 500);
    expect(w.rows.map((r) => r.step.seq)).toEqual([0, 1]);
  });

  it("extends an unfinished step to now and flags it live", () => {
    const w = layoutWaterfall([step(0, 0, { latencyMs: 100 }), step(1, 100, { status: "running", latencyMs: null })], T0 + 1100);
    expect(w.rows[1]).toMatchObject({ live: true, startMs: 100, durationMs: 1000 });
    expect(w.totalMs).toBe(1100);
    expect(w.rows[0]!.live).toBe(false);
  });

  it("gives instant steps a visible minimum width and keeps bars inside the track", () => {
    const w = layoutWaterfall([step(0, 0, { latencyMs: 1000 }), step(1, 1000, { latencyMs: 0 })], T0 + 1000);
    const last = w.rows[1]!;
    expect(last.widthPct).toBeGreaterThanOrEqual(0.8);
    expect(last.leftPct + last.widthPct).toBeLessThanOrEqual(100.0001);
  });

  it("never drops a step whose timestamp is unusable or whose latency is missing", () => {
    const w = layoutWaterfall([step(0, 0, { latencyMs: 300 }), step(1, 0, { createdAt: "garbage", latencyMs: null })], T0 + 300);
    expect(w.rows).toHaveLength(2);
    expect(w.rows[1]!.startMs).toBe(300);
    expect(w.rows.every((r) => Number.isFinite(r.leftPct) && Number.isFinite(r.widthPct))).toBe(true);
  });

  it("is safe for a single zero-length step", () => {
    const w = layoutWaterfall([step(0, 0, { latencyMs: 0 })], T0);
    expect(w.totalMs).toBe(1);
    expect(w.rows[0]!.widthPct).toBeGreaterThan(0);
  });
});

describe("describeStep", () => {
  it("labels llm steps by model and tool steps by name with their policy decision", () => {
    expect(describeStep(step(0, 0, { input: { model: "claude" } }))).toEqual({ kind: "llm", title: "chat claude" });
    expect(describeStep(step(1, 0, { type: "tool_call", input: { name: "fs.write", decision: { action: "hold" } } }))).toEqual({ kind: "tool", title: "fs.write", decision: "hold" });
    expect(describeStep(step(2, 0, { type: "handoff", input: { name: "aktoris.handoff" } })).kind).toBe("handoff");
    expect(describeStep(step(3, 0, { type: "memory_op", input: { name: "aktoris.memory_get" } })).kind).toBe("memory");
  });
  it("tolerates malformed step inputs", () => {
    expect(describeStep(step(0, 0, { type: "tool_call", input: null })).title).toBe("tool_call");
    expect(describeStep(step(0, 0, { type: "tool_call", input: { name: "x", decision: { action: "weird" } } })).decision).toBeUndefined();
  });
});
