import type { RunStep } from "@aktoris/core";

/**
 * Validates a fork point and returns the source steps to copy (those below `fromSeq`).
 * Shared by every Db implementation so the rules cannot drift between them.
 */
export function stepsToCopy(steps: RunStep[], fromSeq: number): RunStep[] {
  if (!Number.isInteger(fromSeq) || fromSeq < 0) throw new Error(`fork: fromSeq must be a non-negative integer, got ${fromSeq}`);
  const below = steps.filter((s) => s.seq < fromSeq).sort((a, b) => a.seq - b.seq);
  if (below.length !== fromSeq) throw new Error(`fork: fromSeq ${fromSeq} is beyond the recorded steps (${steps.length})`);
  const open = below.find((s) => s.status !== "completed");
  if (open) throw new Error(`fork: step ${open.seq} is not completed (${open.status}); fork from a point after it finished`);
  return below;
}

/** A copied step lives under the new run, so its idempotency key must too. */
export function rekey(key: string, sourceRunId: string, newRunId: string): string {
  const prefix = `${sourceRunId}:`;
  return key.startsWith(prefix) ? `${newRunId}:${key.slice(prefix.length)}` : key;
}
