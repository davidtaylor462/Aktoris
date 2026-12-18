import { useState } from "react";
import { useApi } from "../lib/api";
import { formatCost, formatTokens } from "../lib/format";
import { usePoll } from "../lib/usePoll";
import { BarChart, HBarChart } from "../components/charts";
import { Card, Empty, ErrorNote, Loading, PageHeader, Stat, cn } from "../components/ui";

const RANGES = [7, 30, 90];

export function UsagePage() {
  const api = useApi();
  const [days, setDays] = useState(30);
  const { data, error, loading, reload } = usePoll(() => api.stats.get({ days }), 10_000, [days]);

  return (
    <>
      <PageHeader
        title="Usage"
        subtitle="Spend and token consumption across all runs."
        actions={
          <div role="group" aria-label="Time range" className="flex gap-1 rounded-lg border border-line bg-panel p-1">
            {RANGES.map((d) => (
              <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)} className={cn("cursor-pointer rounded-md px-3 py-1 text-sm transition", days === d ? "bg-raised text-fg" : "text-mute hover:text-fg")}>
                {d}d
              </button>
            ))}
          </div>
        }
      />
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && data.totals.runs === 0 && <Empty title="No usage yet" hint="Charts appear once agents have run." />}
      {data && data.totals.runs > 0 && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Runs" value={data.totals.runs.toLocaleString()} sub={`${data.byStatus.completed ?? 0} completed`} />
            <Stat label="Total cost" value={formatCost(data.totals.costUsd)} sub={data.totals.runs > 0 ? `${formatCost(data.totals.costUsd / data.totals.runs)} per run` : undefined} />
            <Stat label="Tokens in" value={formatTokens(data.totals.tokensIn)} />
            <Stat label="Tokens out" value={formatTokens(data.totals.tokensOut)} />
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card className="p-5">
              <h2 className="mb-3 text-sm font-medium">Cost per day</h2>
              {data.byDay.length === 0 ? (
                <p className="py-8 text-center text-sm text-mute">No runs in the last {days} days.</p>
              ) : (
                <BarChart ariaLabel={`Cost per day, last ${days} days`} data={data.byDay.map((d) => ({ label: d.day, value: d.costUsd }))} format={(v) => formatCost(v)} />
              )}
            </Card>
            <Card className="p-5">
              <h2 className="mb-3 text-sm font-medium">Tokens per day</h2>
              {data.byDay.length === 0 ? (
                <p className="py-8 text-center text-sm text-mute">No runs in the last {days} days.</p>
              ) : (
                <BarChart
                  ariaLabel={`Tokens per day, last ${days} days`}
                  data={data.byDay.map((d) => ({ label: d.day, value: d.tokensIn, value2: d.tokensOut }))}
                  format={formatTokens}
                  seriesNames={["Input", "Output"]}
                />
              )}
            </Card>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card className="p-5">
              <h2 className="mb-4 text-sm font-medium">Cost by agent</h2>
              <HBarChart data={data.byAgent.slice(0, 8).map((a) => ({ label: a.agent, value: a.costUsd, sub: `${a.runs} run${a.runs === 1 ? "" : "s"}` }))} format={formatCost} />
            </Card>
            <Card className="p-5">
              <h2 className="mb-4 text-sm font-medium">Runs by status</h2>
              <HBarChart data={Object.entries(data.byStatus).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ label, value }))} format={(v) => String(v)} />
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
