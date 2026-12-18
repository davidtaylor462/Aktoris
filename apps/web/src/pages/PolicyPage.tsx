import { useMemo, useState } from "react";
import { PolicyRule, type PolicyDecision } from "@aktoris/core";
import { useApi } from "../lib/api";
import { usePoll } from "../lib/usePoll";
import { Badge, Button, Card, DECISION_TONE, ErrorNote, PageHeader, cn } from "../components/ui";

const SAMPLE = JSON.stringify(
  [
    { id: "no-destructive", name: "Block destructive shell", action: "deny", match: { tool: "aktoris.exec", argsPattern: "rm -rf" } },
    { id: "hold-high-risk", name: "Hold high-risk tools", action: "hold", match: { riskTier: "high" } },
    { id: "scrub-pii", name: "Redact PII", action: "redact", match: { tool: "crm.*" } },
  ],
  null,
  2,
);
const INLINE = "__inline__";
const field = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm placeholder:text-faint";

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };
function parseJson<T>(text: string, check: (v: unknown) => T): Parsed<T> {
  try {
    return { ok: true, value: check(JSON.parse(text)) };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Dry-run a hypothetical tool call against a policy. Nothing is executed or recorded. */
export function PolicyPage() {
  const api = useApi();
  const stored = usePoll(() => api.policies.list(), null);
  const [source, setSource] = useState(INLINE);
  const [rulesText, setRulesText] = useState(SAMPLE);
  const [tool, setTool] = useState("aktoris.exec");
  const [argsText, setArgsText] = useState('{\n  "language": "sh",\n  "code": "rm -rf /tmp/cache"\n}');
  const [riskTier, setRiskTier] = useState<"low" | "medium" | "high">("high");
  const [spend, setSpend] = useState("0");
  const [result, setResult] = useState<PolicyDecision>();
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);

  const storedRules = stored.data?.find((p) => p.id === source)?.rules;
  const inline = useMemo(() => parseJson(rulesText, (v) => PolicyRule.array().parse(v)), [rulesText]);
  const args = useMemo(
    () => parseJson(argsText, (v) => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("Arguments must be a JSON object");
      return v as Record<string, unknown>;
    }),
    [argsText],
  );
  const rules = source === INLINE ? (inline.ok ? inline.value : []) : (storedRules ?? []);
  const problem = source === INLINE && !inline.ok ? `Rules: ${inline.message}` : !args.ok ? `Arguments: ${args.message}` : !tool.trim() ? "Tool name is required" : undefined;

  const evaluate = async () => {
    if (problem || !args.ok) return;
    setBusy(true);
    setError(undefined);
    try {
      const call = { tool: tool.trim(), args: args.value, riskTier, cumulativeUsd: Math.max(0, Number(spend) || 0) };
      setResult(await api.policies.test(source === INLINE ? { rules: inline.ok ? inline.value : [], call } : { policyId: source, call }));
    } catch (e) {
      setResult(undefined);
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="Policy tester" subtitle="See what your rules would decide for a tool call — without running anything." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="space-y-4 p-5">
          <label className="block text-sm">
            <span className="mb-1 block text-mute">Policy</span>
            <select className={field} value={source} onChange={(e) => { setSource(e.target.value); setResult(undefined); }}>
              <option value={INLINE}>Inline rules (edit below)</option>
              {stored.data?.map((p) => <option key={p.id} value={p.id}>{p.id} ({p.rules.length} rules)</option>)}
            </select>
          </label>
          {source === INLINE && (
            <label className="block text-sm">
              <span className="mb-1 block text-mute">Rules (JSON)</span>
              <textarea aria-label="Rules JSON" spellCheck={false} className={cn(field, "min-h-56 font-mono text-xs", !inline.ok && "border-bad/60")} value={rulesText} onChange={(e) => { setRulesText(e.target.value); setResult(undefined); }} />
            </label>
          )}
          <fieldset className="space-y-4 border-t border-line pt-4">
            <legend className="mb-2 text-xs font-medium uppercase tracking-wide text-faint">Hypothetical call</legend>
            <label className="block text-sm">
              <span className="mb-1 block text-mute">Tool</span>
              <input className={cn(field, "font-mono text-xs")} value={tool} onChange={(e) => setTool(e.target.value)} />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block text-mute">Arguments (JSON object)</span>
              <textarea aria-label="Arguments JSON" spellCheck={false} className={cn(field, "min-h-24 font-mono text-xs", !args.ok && "border-bad/60")} value={argsText} onChange={(e) => setArgsText(e.target.value)} />
            </label>
            <div className="grid grid-cols-2 gap-4">
              <label className="block text-sm">
                <span className="mb-1 block text-mute">Risk tier</span>
                <select className={field} value={riskTier} onChange={(e) => setRiskTier(e.target.value as typeof riskTier)}>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                </select>
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-mute">Spend so far (USD)</span>
                <input className={cn(field, "font-mono text-xs")} inputMode="decimal" value={spend} onChange={(e) => setSpend(e.target.value)} />
              </label>
            </div>
          </fieldset>
          {problem && <p role="alert" className="text-sm text-bad">{problem}</p>}
          <Button variant="primary" disabled={busy || problem !== undefined} onClick={() => void evaluate()}>{busy ? "Evaluating…" : "Evaluate"}</Button>
        </Card>

        <div className="space-y-4">
          <Card className="p-5" >
            <h2 className="mb-3 text-sm font-medium">Decision</h2>
            {error && <ErrorNote error={error} />}
            {!error && !result && <p className="text-sm text-mute">Run an evaluation to see the outcome.</p>}
            {result && (
              <div aria-live="polite" className="space-y-2">
                <div className="flex items-center gap-3">
                  <Badge tone={DECISION_TONE[result.action]}>{result.action.toUpperCase()}</Badge>
                  {result.ruleId && <span className="font-mono text-xs text-mute">rule: {result.ruleId}</span>}
                </div>
                <p className="text-sm">{result.reason}</p>
                {result.action === "hold" && <p className="text-xs text-mute">The run would pause until a human approves in the Approvals inbox.</p>}
                {result.action === "deny" && <p className="text-xs text-mute">The model would receive an error result; the tool never runs.</p>}
              </div>
            )}
          </Card>
          <Card className="p-5">
            <h2 className="mb-3 text-sm font-medium">Rules in this policy</h2>
            {rules.length === 0 ? (
              <p className="text-sm text-mute">{source === INLINE ? "No valid rules yet." : "This policy has no rules (everything is allowed)."}</p>
            ) : (
              <ol className="space-y-2">
                {rules.map((r) => (
                  <li key={r.id} className={cn("rounded-md border px-3 py-2", result?.ruleId === r.id ? "border-accent bg-accent/5" : "border-line")}>
                    <div className="flex items-center gap-2">
                      <Badge tone={DECISION_TONE[r.action]}>{r.action}</Badge>
                      <span className="text-sm">{r.name}</span>
                      <span className="ml-auto font-mono text-xs text-faint">{r.id}</span>
                    </div>
                    <p className="mt-1 break-all font-mono text-xs text-mute">{JSON.stringify(r.match)}</p>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
