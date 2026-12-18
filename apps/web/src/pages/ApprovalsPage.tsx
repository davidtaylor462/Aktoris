import { useState } from "react";
import { AktorisError } from "@aktoris/sdk";
import type { Approval } from "@aktoris/core";
import { useApi } from "../lib/api";
import { formatAgo } from "../lib/format";
import { hrefFor } from "../lib/router";
import { usePoll } from "../lib/usePoll";
import { Badge, Button, Empty, ErrorNote, JsonBlock, Loading, Mono, PageHeader, cn } from "../components/ui";

/** A held tool call waiting for a human. Deciding resumes the run on the server. */
export function ApprovalCard({ approval, onDecided }: { approval: Approval; onDecided: () => void }) {
  const api = useApi();
  const [busy, setBusy] = useState<"approve" | "reject">();
  const [error, setError] = useState<Error>();

  const decide = async (verb: "approve" | "reject") => {
    setBusy(verb);
    setError(undefined);
    try {
      await api.approvals[verb](approval.id, "dashboard");
      onDecided();
    } catch (e) {
      // Someone else decided first: that is not a failure of this click, just refresh to the new state.
      if (e instanceof AktorisError && e.status === 409) onDecided();
      else {
        setError(e instanceof Error ? e : new Error(String(e)));
        setBusy(undefined);
      }
    }
  };

  return (
    <article className="rounded-lg border border-warn/30 bg-panel p-4" aria-label={`Approval for ${approval.toolName}`}>
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="warn" dot="pulse">needs approval</Badge>
        <span className="font-mono text-sm font-medium">{approval.toolName}</span>
        <span className="text-xs text-mute">requested {formatAgo(approval.createdAt)}</span>
        <a href={hrefFor({ name: "run", id: approval.runId })} className="ml-auto text-xs text-mute hover:text-accent">
          Run <Mono>{approval.runId.slice(0, 8)}</Mono> →
        </a>
      </div>
      {approval.reason && <p className="mt-3 text-sm text-mute">{approval.reason}</p>}
      <div className="mt-3"><JsonBlock label="Arguments" value={approval.args} limit={800} /></div>
      {error && <div className="mt-3"><ErrorNote error={error} /></div>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="danger" disabled={busy !== undefined} onClick={() => void decide("reject")}>{busy === "reject" ? "Rejecting…" : "Reject"}</Button>
        <Button variant="primary" disabled={busy !== undefined} onClick={() => void decide("approve")}>{busy === "approve" ? "Approving…" : "Approve"}</Button>
      </div>
    </article>
  );
}

export function ApprovalsPage() {
  const api = useApi();
  const [tab, setTab] = useState<"pending" | "history">("pending");
  const pending = usePoll(() => api.approvals.list("pending"), 2000);
  const all = usePoll(() => (tab === "history" ? api.approvals.list() : Promise.resolve([])), tab === "history" ? 5000 : null, [tab]);
  const history = (all.data ?? []).filter((a) => a.status !== "pending").sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));

  return (
    <>
      <PageHeader title="Approvals" subtitle="Tool calls your policies hold for a human. The run resumes the moment you decide." />
      <div role="tablist" aria-label="Approvals" className="mb-4 flex gap-1 border-b border-line">
        {(["pending", "history"] as const).map((t) => (
          <button
            key={t}
            role="tab"
            type="button"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cn("-mb-px cursor-pointer border-b-2 px-4 py-2 text-sm capitalize transition", tab === t ? "border-accent text-fg" : "border-transparent text-mute hover:text-fg")}
          >
            {t}
            {t === "pending" && pending.data && pending.data.length > 0 && <span className="ml-2 rounded-full bg-warn px-1.5 text-xs font-semibold text-black">{pending.data.length}</span>}
          </button>
        ))}
      </div>

      {tab === "pending" && (
        <>
          {pending.error && <ErrorNote error={pending.error} onRetry={pending.reload} />}
          {pending.loading && !pending.data && <Loading />}
          {pending.data?.length === 0 && <Empty title="Nothing waiting" hint="Tool calls held by a policy rule show up here for review." />}
          <div className="space-y-4">
            {pending.data?.map((a) => <ApprovalCard key={a.id} approval={a} onDecided={pending.reload} />)}
          </div>
        </>
      )}

      {tab === "history" && (
        <>
          {all.error && <ErrorNote error={all.error} onRetry={all.reload} />}
          {all.loading && !all.data && <Loading />}
          {all.data && history.length === 0 && <Empty title="No decisions yet" />}
          {history.length > 0 && (
            <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line">
              {history.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-3 bg-bg px-4 py-3">
                  <Badge tone={a.status === "approved" ? "ok" : a.status === "rejected" ? "bad" : "mute"}>{a.status}</Badge>
                  <span className="font-mono text-sm">{a.toolName}</span>
                  <span className="text-xs text-mute">by {a.decidedBy ?? "–"} · {formatAgo(a.decidedAt)}</span>
                  <a href={hrefFor({ name: "run", id: a.runId })} className="ml-auto text-xs text-mute hover:text-accent">Run <Mono>{a.runId.slice(0, 8)}</Mono> →</a>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}
