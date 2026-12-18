import type { Db } from "@aktoris/db";
import type { RunExecutor } from "./executor";

export interface WorkerOptions {
  db: Db;
  executor: RunExecutor;
  id?: string;
  /** Max runs executed at once by this worker. */
  concurrency?: number;
  pollMs?: number;
  /** A claimed run is leased for this long and heartbeated at a third of it; an expired lease means the worker died. */
  leaseMs?: number;
  onError?: (runId: string, err: unknown) => void;
}

/** Pulls queued / abandoned runs off the database and executes them. Safe to run many of these concurrently. */
export class Worker {
  readonly id: string;
  private readonly concurrency: number;
  private readonly pollMs: number;
  private readonly leaseMs: number;
  private active = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private pumping = false;
  private again = false;

  constructor(private readonly opts: WorkerOptions) {
    this.id = opts.id ?? `worker-${Math.random().toString(36).slice(2, 10)}`;
    this.concurrency = opts.concurrency ?? 4;
    this.pollMs = opts.pollMs ?? 500;
    this.leaseMs = opts.leaseMs ?? 30_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => void this.pump(), this.pollMs);
    this.timer.unref?.();
    void this.pump();
  }

  /** Stops claiming new runs and waits for in-flight ones to finish. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all([...this.active]);
  }

  /** Nudges the worker to look for work now instead of at the next poll. */
  wake(): void {
    if (this.running) void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true; // a wake arrived mid-pump: go around once more
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        while (this.running && this.active.size < this.concurrency) {
          const run = await this.opts.db.claimNextRun(this.id, this.leaseMs);
          if (!run) break;
          const task = this.handle(run.id).finally(() => {
            this.active.delete(task);
            this.wake();
          });
          this.active.add(task);
        }
      } while (this.again && this.running);
    } catch (err) {
      this.opts.onError?.("(claim)", err);
    } finally {
      this.pumping = false;
    }
  }

  private async handle(runId: string): Promise<void> {
    const beat = setInterval(() => {
      this.opts.db.renewLease(runId, this.id, this.leaseMs).catch((err) => this.opts.onError?.(runId, err));
    }, Math.max(10, Math.floor(this.leaseMs / 3)));
    try {
      await this.opts.executor.execute(runId);
    } catch (err) {
      this.opts.onError?.(runId, err);
    } finally {
      clearInterval(beat);
    }
  }
}
