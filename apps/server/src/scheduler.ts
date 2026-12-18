import { nextCronTime } from "@aktoris/core";
import type { Db } from "@aktoris/db";

export interface SchedulerOptions {
  db: Db;
  /** Called after runs are enqueued so a worker picks them up immediately. */
  wake?: () => void;
  now?: () => Date;
  pollMs?: number;
  onError?: (scheduleId: string, err: unknown) => void;
}

/**
 * Fires cron schedules. Each tick is claimed with a compare-and-set on `next_run_at`, so any number of
 * scheduler instances fire a tick once. Missed ticks (downtime) fire once, not once per missed minute.
 * Delivery is at-most-once: a crash between claim and enqueue skips that tick.
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => Date;

  constructor(private readonly opts: SchedulerOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.opts.onError?.("(tick)", e)), this.opts.pollMs ?? 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Enqueues a run for every due schedule. Returns how many fired. */
  async tick(): Promise<number> {
    const { db } = this.opts;
    const now = this.now();
    let fired = 0;
    for (const s of await db.listSchedules()) {
      if (!s.enabled || !s.nextRunAt || Date.parse(s.nextRunAt) > now.getTime()) continue;
      let next: string | null;
      try {
        next = nextCronTime(s.cron, now).toISOString();
      } catch (err) {
        next = null; // a schedule that can never fire again is parked
        this.opts.onError?.(s.id, err);
      }
      if (!(await db.claimSchedule(s.id, s.nextRunAt, next, now.toISOString()))) continue; // another instance won
      const agent = await db.findAgentBySlug(s.agent);
      if (!agent) {
        this.opts.onError?.(s.id, new Error(`schedule ${s.id}: unknown agent "${s.agent}"`));
        continue; // already advanced, so a missing agent cannot cause a hot loop
      }
      const run = await db.createRun({ agentId: agent.id, input: s.input, threadId: s.threadId });
      await db.setScheduleLastRun(s.id, run.id);
      fired++;
    }
    if (fired > 0) this.opts.wake?.();
    return fired;
  }
}
