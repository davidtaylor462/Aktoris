import { useState } from "react";
import { useApi } from "../lib/api";
import { formatAgo } from "../lib/format";
import { hrefFor } from "../lib/router";
import { usePoll } from "../lib/usePoll";
import { Badge, Button, Card, Empty, ErrorNote, Loading, Mono, PageHeader } from "../components/ui";

const SHOW = 100;

/** The tamper-evident ledger: verify the whole hash chain on demand, and browse the latest events. */
export function AuditPage() {
  const api = useApi();
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<Error>();
  const [anchor, setAnchor] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.audit.verify>>>();

  const events = usePoll(async () => {
    const { count } = await api.audit.head();
    return { count, events: await api.audit.list({ offset: Math.max(0, count - SHOW), limit: SHOW }) };
  }, 10_000);

  const verify = async () => {
    setVerifying(true);
    setVerifyError(undefined);
    try {
      setResult(await api.audit.verify(anchor.trim() ? { expectedHead: anchor.trim() } : {}));
    } catch (e) {
      setResult(undefined);
      setVerifyError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setVerifying(false);
    }
  };

  const disabled = events.error?.message.includes("404");
  return (
    <>
      <PageHeader title="Audit log" subtitle="Every decision and action, chained with SHA-256 so any later edit or deletion is detectable." />
      {disabled && <Empty title="Auditing is not enabled on this server" />}
      {!disabled && (
        <>
          <Card className="mb-6 space-y-3 p-5">
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" disabled={verifying} onClick={() => void verify()}>{verifying ? "Verifying…" : "Verify chain"}</Button>
              <input
                aria-label="Expected head hash"
                className="min-w-64 flex-1 rounded-md border border-line bg-bg px-3 py-2 font-mono text-xs placeholder:text-faint"
                placeholder="Optional: head hash you recorded earlier (detects truncation)"
                value={anchor}
                onChange={(e) => setAnchor(e.target.value)}
              />
            </div>
            {verifyError && <ErrorNote error={verifyError} />}
            {result?.ok && (
              <p role="status" className="text-sm text-ok">
                Chain intact: {result.count.toLocaleString()} events. Head <Mono className="break-all text-fg">{result.head ?? "(empty)"}</Mono>
              </p>
            )}
            {result && !result.ok && (
              <p role="alert" className="text-sm text-bad">
                Chain broken at event #{result.failure.index} ({result.failure.id}): {result.failure.reason}
              </p>
            )}
          </Card>

          {events.error && <ErrorNote error={events.error} onRetry={events.reload} />}
          {events.loading && !events.data && <Loading />}
          {events.data && events.data.events.length === 0 && <Empty title="No audit events yet" />}
          {events.data && events.data.events.length > 0 && (
            <>
              <p className="mb-2 text-xs text-mute">Latest {events.data.events.length} of {events.data.count.toLocaleString()} events, newest first.</p>
              <div className="overflow-x-auto rounded-lg border border-line">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-line bg-panel text-xs uppercase tracking-wide text-faint">
                    <tr>{["When", "Event", "Actor", "Run", "Hash"].map((h) => <th key={h} scope="col" className="px-4 py-2.5 font-medium">{h}</th>)}</tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {[...events.data.events].reverse().map((e) => (
                      <tr key={e.id} className="bg-bg">
                        <td className="px-4 py-2 text-xs text-mute whitespace-nowrap" title={e.timestamp}>{formatAgo(e.timestamp)}</td>
                        <td className="px-4 py-2"><Badge tone={e.eventType.includes("deny") || e.eventType.endsWith("error") ? "bad" : "mute"}>{e.eventType}</Badge></td>
                        <td className="px-4 py-2 font-mono text-xs">{e.actor}</td>
                        <td className="px-4 py-2">{e.runId ? <a href={hrefFor({ name: "run", id: e.runId })} className="font-mono text-xs text-mute hover:text-accent">{e.runId.slice(0, 8)}</a> : "–"}</td>
                        <td className="px-4 py-2 font-mono text-xs text-faint" title={e.hash}>{e.hash.slice(0, 12)}…</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
