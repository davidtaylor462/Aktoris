import { useMemo, useState } from "react";
import type { RunStep } from "@aktoris/core";
import { formatCost, formatDuration } from "../lib/format";
import { describeStep, layoutWaterfall, type StepLabel } from "../lib/waterfall";
import { Badge, DECISION_TONE, JsonBlock, cn } from "./ui";

const KIND_COLOR: Record<StepLabel["kind"], string> = {
  llm: "bg-info",
  tool: "bg-accent",
  handoff: "bg-violet-400",
  memory: "bg-teal-400",
};
const KIND_NAME: Record<StepLabel["kind"], string> = { llm: "Model", tool: "Tool", handoff: "Handoff", memory: "Memory" };

function isError(step: RunStep): boolean {
  if (step.status === "failed") return true;
  const out = step.output as { result?: { isError?: boolean } } | null;
  return out?.result?.isError === true;
}

/** Step waterfall: one row per journaled step, bars on a shared time axis. Rows expand to show input and output. */
export function Waterfall({ steps, now, defaultOpen }: { steps: RunStep[]; now: number; defaultOpen?: number }) {
  const { rows, totalMs } = useMemo(() => layoutWaterfall(steps, now), [steps, now]);
  const [open, setOpen] = useState<number | null>(defaultOpen ?? null);
  if (rows.length === 0) return <p className="py-6 text-center text-sm text-mute">No steps recorded yet.</p>;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-panel">
      <div className="grid grid-cols-[minmax(11rem,16rem)_1fr] border-b border-line text-xs text-faint">
        <div className="px-4 py-2 uppercase tracking-wide">Step</div>
        <div className="relative mr-4 h-8" aria-hidden>
          {ticks.map((t) => (
            <span key={t} className="absolute top-2 font-mono" style={{ left: `${t * 100}%`, transform: t === 1 ? "translateX(50%)" : t === 0 ? undefined : "translateX(-50%)" }}>
              {t === 0 ? "0" : formatDuration(totalMs * t)}
            </span>
          ))}
        </div>
      </div>
      <ol>
        {rows.map((row) => {
          const label = describeStep(row.step);
          const errored = isError(row.step);
          const expanded = open === row.step.seq;
          return (
            <li key={row.step.id} className="border-b border-line last:border-b-0">
              <button
                type="button"
                aria-expanded={expanded}
                aria-label={`Step ${row.step.seq}: ${label.title}`}
                onClick={() => setOpen(expanded ? null : row.step.seq)}
                className="grid w-full cursor-pointer grid-cols-[minmax(11rem,16rem)_1fr] items-center text-left transition hover:bg-white/[0.03]"
              >
                <div className="flex min-w-0 items-center gap-2 px-4 py-2.5">
                  <span className="w-5 shrink-0 text-right font-mono text-xs text-faint">{row.step.seq}</span>
                  <span className={cn("size-2 shrink-0 rounded-sm", KIND_COLOR[label.kind])} aria-hidden />
                  <span className="truncate font-mono text-xs" title={label.title}>
                    {label.title}
                  </span>
                  {label.decision && label.decision !== "allow" && <Badge tone={DECISION_TONE[label.decision]}>{label.decision}</Badge>}
                </div>
                <div className="relative mr-4 h-5" aria-hidden>
                  {ticks.slice(1, -1).map((t) => (
                    <span key={t} className="absolute inset-y-0 w-px bg-line/60" style={{ left: `${t * 100}%` }} />
                  ))}
                  <span
                    className={cn(
                      "absolute inset-y-0.5 flex items-center overflow-hidden rounded-[3px] px-1.5 font-mono text-[10px] font-semibold text-black/80",
                      errored ? "bg-bad" : row.step.status === "pending" ? "bg-warn" : KIND_COLOR[label.kind],
                      row.live && "animate-pulse-bar",
                    )}
                    style={{ left: `${row.leftPct}%`, width: `${row.widthPct}%` }}
                  >
                    {row.widthPct > 9 && formatDuration(row.durationMs)}
                  </span>
                </div>
              </button>
              {expanded && (
                <div className="space-y-3 border-t border-line bg-bg px-4 py-4">
                  <dl className="flex flex-wrap gap-x-8 gap-y-1 text-xs">
                    <div><dt className="inline text-faint">Kind </dt><dd className="inline">{KIND_NAME[label.kind]}</dd></div>
                    <div><dt className="inline text-faint">Status </dt><dd className="inline">{row.step.status}</dd></div>
                    <div><dt className="inline text-faint">Duration </dt><dd className="inline font-mono">{row.step.status === "pending" ? "waiting on a human" : formatDuration(row.durationMs)}</dd></div>
                    <div><dt className="inline text-faint">Cost </dt><dd className="inline font-mono">{formatCost(row.step.costUsd)}</dd></div>
                    <div><dt className="inline text-faint">Key </dt><dd className="inline break-all font-mono text-mute">{row.step.idempotencyKey}</dd></div>
                  </dl>
                  <div className="grid gap-3 lg:grid-cols-2">
                    <JsonBlock label="Input" value={row.step.input} />
                    <JsonBlock label="Output" value={row.step.output ?? (row.step.status === "pending" ? "Waiting for approval" : "No output yet")} />
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
