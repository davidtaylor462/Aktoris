import { useEffect, useState } from "react";
import { useApi } from "../lib/api";
import { formatAgo, formatCost, formatDuration, formatTokens, pretty } from "../lib/format";
import { hrefFor } from "../lib/router";
import { usePoll } from "../lib/usePoll";
import { ForkDialog } from "../components/ForkDialog";
import { Waterfall } from "../components/Waterfall";
import { Button, Card, Empty, ErrorNote, JsonBlock, Loading, Mono, StatusBadge } from "../components/ui";
import { ApprovalCard } from "./ApprovalsPage";

const TERMINAL = new Set(["completed", "failed", "cancelled", "budget_exceeded"]);

export function RunPage({ id }: { id: string }) {
  const api = useApi();
  const run = usePoll(() => api.runs.get(id), 3000, [id]);
  const children = usePoll(() => api.runs.children(id), 3000, [id]);
  const pending = usePoll(() => api.approvals.list("pending"), 2000, [id]);
  const [now, setNow] = useState(() => Date.now());
  const [forking, setForking] = useState(false);
  const status = run.data?.status;
  const live = status !== undefined && !TERMINAL.has(status);

  // Live updates: refresh the moment the server journals a step, without waiting for the next poll.
  const { reload } = run;
  useEffect(() => {
    if (status === undefined || TERMINAL.has(status)) return; // nothing to follow until we know the run is live
    const ctl = new AbortController();
    void (async () => {
      try {
        for await (const _event of api.runs.stream(id, { signal: ctl.signal })) {
          reload();
          children.reload();
        }
      } catch {
        /* stream ended or was aborted: polling still keeps the page current */
      }
    })();
    return () => ctl.abort();
  }, [api, id, status === undefined || TERMINAL.has(status)]);

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [live]);

  if (run.error && !run.data) {
    return (
      <>
        <BackLink />
        <ErrorNote error={run.error} onRetry={run.reload} />
      </>
    );
  }
  if (!run.data) return <><BackLink /><Loading label="Loading run…" /></>;
  const r = run.data;
  const mine = (pending.data ?? []).filter((a) => a.runId === id);
  const end = r.endedAt ? Date.parse(r.endedAt) : now;
  const duration = r.startedAt ? end - Date.parse(r.startedAt) : null;

  return (
    <>
      <BackLink />
      <header className="mb-6">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">{r.agentSlug ?? "Run"}</h1>
          <StatusBadge status={r.status} />
          {r.parentRunId && (
            <a href={hrefFor({ name: "run", id: r.parentRunId })} className="text-xs text-mute hover:text-accent">
              ↑ sub-agent of {r.parentRunId.slice(0, 8)}
            </a>
          )}
          <div className="ml-auto">
            <Button onClick={() => setForking(true)}>
              <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9c0 6-12 3-12 6" />
              </svg>
              Fork &amp; replay
            </Button>
          </div>
        </div>
        <Mono className="mt-1 block break-all">{r.id}</Mono>
        <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ["Duration", formatDuration(duration)],
            ["Cost", formatCost(r.costUsd)],
            ["Tokens in", formatTokens(r.tokensIn)],
            ["Tokens out", formatTokens(r.tokensOut)],
          ].map(([k, v]) => (
            <div key={k} className="rounded-lg border border-line bg-panel px-4 py-2.5">
              <dt className="text-xs uppercase tracking-wide text-faint">{k}</dt>
              <dd className="mt-0.5 font-mono text-lg tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-xs text-faint">
          Started {formatAgo(r.startedAt)}
          {r.threadId && <> · thread <Mono>{r.threadId}</Mono></>}
        </p>
      </header>

      {run.error && <div className="mb-4"><ErrorNote error={run.error} onRetry={run.reload} /></div>}
      {r.status === "waiting_approval" && (
        <div className="mb-6 space-y-3">
          {mine.length === 0 && <p className="rounded-lg border border-warn/30 bg-warn/5 px-4 py-3 text-sm text-warn">Waiting on an approval in a sub-agent run — see below.</p>}
          {mine.map((a) => <ApprovalCard key={a.id} approval={a} onDecided={() => { pending.reload(); run.reload(); }} />)}
        </div>
      )}
      {r.error && (
        <div role="alert" className="mb-6 rounded-lg border border-bad/30 bg-bad/5 px-4 py-3 text-sm">
          <span className="font-medium text-bad">{r.status === "budget_exceeded" ? "Budget exceeded" : "Run failed"}</span>
          <p className="mt-1 break-words text-bad/90">{r.error}</p>
        </div>
      )}

      <h2 className="mb-2 text-sm font-medium text-mute">Steps</h2>
      <Waterfall steps={r.steps} now={now} />

      {children.data && children.data.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-2 text-sm font-medium text-mute">Sub-agent runs</h2>
          <Card>
            <ul className="divide-y divide-line">
              {children.data.map((c) => (
                <li key={c.id}>
                  <a href={hrefFor({ name: "run", id: c.id })} className="flex items-center gap-4 px-4 py-2.5 transition hover:bg-white/[0.03]">
                    <StatusBadge status={c.status} />
                    <span className="font-medium">{c.agentSlug ?? c.agentId.slice(0, 8)}</span>
                    <span className="min-w-0 flex-1 truncate text-sm text-mute">{typeof c.input === "string" ? c.input : pretty(c.input)}</span>
                    <span className="font-mono text-xs tabular-nums text-mute">{formatCost(c.costUsd)}</span>
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </section>
      )}

      <section className="mt-8 grid gap-4 lg:grid-cols-2">
        <JsonBlock label="Input" value={r.input} />
        {r.output !== null && r.output !== undefined ? <JsonBlock label="Output" value={r.output} /> : <Empty title={live ? "Still running" : "No output"} />}
      </section>

      {forking && <ForkDialog runId={r.id} input={r.input} steps={r.steps} onClose={() => setForking(false)} />}
    </>
  );
}

function BackLink() {
  return (
    <a href="#/runs" className="mb-4 inline-flex items-center gap-1 text-sm text-mute hover:text-fg">
      ← All runs
    </a>
  );
}

