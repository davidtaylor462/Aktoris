import { useState } from "react";
import type { RunStatus } from "@aktoris/core";
import { useApi } from "../lib/api";
import { excerpt, formatAgo, formatCost, formatDuration, formatTokens } from "../lib/format";
import { hrefFor } from "../lib/router";
import { usePoll } from "../lib/usePoll";
import { Empty, ErrorNote, Loading, Mono, PageHeader, StatusBadge, cn } from "../components/ui";

const FILTERS: Array<{ label: string; statuses?: RunStatus[] }> = [
  { label: "All" },
  { label: "Active", statuses: ["queued", "running", "waiting_approval"] },
  { label: "Needs approval", statuses: ["waiting_approval"] },
  { label: "Completed", statuses: ["completed"] },
  { label: "Failed", statuses: ["failed", "budget_exceeded", "cancelled"] },
];

export function RunsPage() {
  const api = useApi();
  const [filter, setFilter] = useState(0);
  const [subRuns, setSubRuns] = useState(false);
  const statuses = FILTERS[filter]?.statuses;
  const { data, error, loading, reload } = usePoll(
    () => api.runs.list({ status: statuses, limit: 100, topLevel: !subRuns }),
    3000,
    [filter, subRuns],
  );

  return (
    <>
      <PageHeader title="Runs" subtitle="Every agent run, newest first. Select one to inspect its steps." />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Filter by status" className="flex gap-1 rounded-lg border border-line bg-panel p-1">
          {FILTERS.map((f, i) => (
            <button
              key={f.label}
              type="button"
              aria-pressed={filter === i}
              onClick={() => setFilter(i)}
              className={cn("cursor-pointer rounded-md px-3 py-1 text-sm transition", filter === i ? "bg-raised text-fg" : "text-mute hover:text-fg")}
            >
              {f.label}
            </button>
          ))}
        </div>
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm text-mute">
          <input type="checkbox" checked={subRuns} onChange={(e) => setSubRuns(e.target.checked)} className="accent-[var(--color-accent)]" />
          Include sub-agent runs
        </label>
      </div>

      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading label="Loading runs…" />}
      {data && data.length === 0 && (
        <Empty title={filter === 0 ? "No runs yet" : "No runs match this filter"} hint={filter === 0 ? <>Start one with <code className="font-mono text-fg">aktoris run agent.yaml "…"</code> or the SDK, and it will appear here.</> : undefined} />
      )}
      {data && data.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line bg-panel text-xs uppercase tracking-wide text-faint">
              <tr>
                {["Status", "Agent", "Input", "Tokens", "Cost", "Duration", "Started"].map((h, i) => (
                  <th key={h} scope="col" className={cn("px-4 py-2.5 font-medium", i >= 3 && i <= 5 && "text-right")}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data.map((r) => (
                <tr key={r.id} className="bg-bg transition hover:bg-panel">
                  <td className="px-4 py-2.5">
                    <StatusBadge status={r.status} />
                  </td>
                  <td className="px-4 py-2.5">
                    <a href={hrefFor({ name: "run", id: r.id })} className="font-medium text-fg hover:text-accent">
                      {r.agentSlug ?? <Mono>{r.agentId.slice(0, 8)}</Mono>}
                    </a>
                    {r.parentRunId && <span className="ml-2 text-xs text-faint">sub-agent</span>}
                  </td>
                  <td className="max-w-xs truncate px-4 py-2.5 text-mute" title={excerpt(r.input, 400)}>
                    {excerpt(r.input, 70)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-mute">{formatTokens(r.tokensIn + r.tokensOut)}</td>
                  <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">{formatCost(r.costUsd)}</td>
                  <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-mute">
                    {r.startedAt ? formatDuration((r.endedAt ? Date.parse(r.endedAt) : Date.now()) - Date.parse(r.startedAt)) : "–"}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-mute whitespace-nowrap">{formatAgo(r.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
