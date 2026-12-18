import type { Db } from "@aktoris/db";
import type { RunExecutor } from "./executor";

/** Resumes every run left queued/running/waiting for approval (e.g. after a crash). Returns how many were started. */
export async function resumeUnfinished(
  db: Db,
  executor: RunExecutor,
  onError: (runId: string, err: unknown) => void = () => {},
): Promise<number> {
  const runs = await db.listRunsByStatus(["queued", "running", "waiting_approval"]);
  for (const r of runs) executor.execute(r.id).catch((err) => onError(r.id, err));
  return runs.length;
}
