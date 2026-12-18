import { useEffect, useId, useRef, useState } from "react";
import type { RunStep } from "@aktoris/core";
import { useApi } from "../lib/api";
import { pretty } from "../lib/format";
import { navigate } from "../lib/router";
import { describeStep } from "../lib/waterfall";
import { Button, ErrorNote } from "./ui";

/** Highest step index a fork can start from: everything below it must already be completed. */
export function maxForkSeq(steps: RunStep[]): number {
  const ordered = [...steps].sort((a, b) => a.seq - b.seq);
  const firstOpen = ordered.findIndex((s, i) => s.seq !== i || s.status !== "completed");
  return firstOpen === -1 ? ordered.length : firstOpen;
}

/**
 * Time-travel: replay the journal up to a chosen step (no model or tool calls), then run live from there,
 * optionally with a different input, system prompt or model.
 */
export function ForkDialog({ runId, input, steps, onClose }: { runId: string; input: unknown; steps: RunStep[]; onClose: () => void }) {
  const api = useApi();
  const max = maxForkSeq(steps);
  const [fromSeq, setFromSeq] = useState(max);
  const [text, setText] = useState(pretty(input));
  const [systemPrompt, setSystemPrompt] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const titleId = useId();
  const firstField = useRef<HTMLSelectElement>(null);
  const ordered = [...steps].sort((a, b) => a.seq - b.seq);

  useEffect(() => {
    firstField.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const original = pretty(input);
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const { id } = await api.runs.fork(runId, {
        fromSeq,
        ...(text !== original ? { input: text } : {}),
        ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
      });
      onClose();
      navigate({ name: "run", id });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  };

  const field = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm placeholder:text-faint";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="max-h-full w-full max-w-lg overflow-y-auto rounded-xl border border-line bg-panel p-6 shadow-2xl">
        <h2 id={titleId} className="text-lg font-semibold">Fork &amp; replay</h2>
        <p className="mt-1 text-sm text-mute">Starts a new run. Steps before the chosen point are replayed from the journal without calling the model or any tool; everything from there runs live.</p>

        <div className="mt-5 space-y-4">
          <label className="block text-sm">
            <span className="mb-1 block text-mute">Replay up to</span>
            <select ref={firstField} className={field} value={fromSeq} onChange={(e) => setFromSeq(Number(e.target.value))}>
              {Array.from({ length: max + 1 }, (_, seq) => {
                const step = ordered[seq];
                return (
                  <option key={seq} value={seq}>
                    {seq === 0 ? "Start over (replay nothing)" : `Keep steps 0–${seq - 1}`}
                    {step ? ` · then re-run from ${describeStep(step).title}` : seq === ordered.length ? " · then continue past the end" : ""}
                  </option>
                );
              })}
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block text-mute">Input</span>
            <textarea className={`${field} min-h-20 font-mono text-xs`} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block text-mute">System prompt override <span className="text-faint">(optional)</span></span>
            <textarea className={`${field} min-h-16 text-xs`} placeholder="Keep the agent's original prompt" value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block text-mute">Model override <span className="text-faint">(optional)</span></span>
            <input className={`${field} font-mono text-xs`} placeholder="Keep the agent's original model" value={model} onChange={(e) => setModel(e.target.value)} />
          </label>
          {error && <ErrorNote error={error} />}
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>{busy ? "Forking…" : "Fork run"}</Button>
        </div>
      </div>
    </div>
  );
}
