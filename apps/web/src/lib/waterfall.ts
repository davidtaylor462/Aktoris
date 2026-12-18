import type { RunStep } from "@aktoris/core";

export interface WaterfallRow {
  step: RunStep;
  /** Milliseconds from the start of the first step. */
  startMs: number;
  durationMs: number;
  /** Position and size as percentages of the whole timeline, ready for CSS. */
  leftPct: number;
  widthPct: number;
  /** Still in flight (or waiting on a human): the bar is drawn up to "now". */
  live: boolean;
}

export interface Waterfall {
  rows: WaterfallRow[];
  totalMs: number;
}

const MIN_WIDTH_PCT = 0.8;

/**
 * Lays recorded steps out on a shared time axis. A step starts at its `createdAt` and lasts `latencyMs`; a step that
 * has not finished yet extends to `now`. Steps whose timestamps are unusable are placed after the previous step
 * rather than dropped, so every journaled step is always visible.
 */
export function layoutWaterfall(steps: RunStep[], now: number): Waterfall {
  if (steps.length === 0) return { rows: [], totalMs: 0 };
  const ordered = [...steps].sort((a, b) => a.seq - b.seq);
  const raw = ordered.map((step) => {
    const t = Date.parse(step.createdAt);
    const unfinished = step.status === "running" || step.status === "pending";
    return { step, start: Number.isNaN(t) ? undefined : t, unfinished };
  });
  const origin = Math.min(...raw.flatMap((r) => (r.start === undefined ? [] : [r.start])), now);
  let cursor = 0;
  const placed = raw.map(({ step, start, unfinished }) => {
    const startMs = start === undefined ? cursor : Math.max(0, start - origin);
    const durationMs = Math.max(0, unfinished ? now - (origin + startMs) : (step.latencyMs ?? 0));
    cursor = startMs + durationMs;
    return { step, startMs, durationMs, live: unfinished };
  });
  const totalMs = Math.max(1, ...placed.map((p) => p.startMs + p.durationMs));
  const rows = placed.map((p) => {
    const widthPct = Math.max(MIN_WIDTH_PCT, (p.durationMs / totalMs) * 100);
    const leftPct = Math.min((p.startMs / totalMs) * 100, 100 - widthPct);
    return { ...p, leftPct, widthPct };
  });
  return { rows, totalMs };
}

export interface StepLabel {
  kind: "llm" | "tool" | "handoff" | "memory";
  title: string;
  /** Policy outcome for tool-like steps. */
  decision?: "allow" | "redact" | "hold" | "deny";
}

export function describeStep(step: RunStep): StepLabel {
  const input = (step.input ?? {}) as { model?: unknown; name?: unknown; decision?: { action?: unknown } };
  if (step.type === "llm_call") return { kind: "llm", title: typeof input.model === "string" ? `chat ${input.model}` : "chat" };
  const decision = input.decision?.action;
  const known = decision === "allow" || decision === "redact" || decision === "hold" || decision === "deny" ? decision : undefined;
  const title = typeof input.name === "string" ? input.name : step.type;
  return { kind: step.type === "handoff" ? "handoff" : step.type === "memory_op" ? "memory" : "tool", title, decision: known };
}
