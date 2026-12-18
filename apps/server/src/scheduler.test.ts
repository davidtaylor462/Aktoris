import { describe, expect, it } from "vitest";
import type { AgentSpec } from "@aktoris/core";
import { createSqliteDb } from "@aktoris/db";
import { Scheduler } from "./scheduler";

const spec: AgentSpec = { slug: "digest", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s", allowedTools: [] };

async function setup(cron = "* * * * *", next = "2026-01-01T00:01:00.000Z") {
  const db = createSqliteDb(":memory:");
  await db.saveAgent(spec);
  await db.putSchedule("daily", { agent: "digest", input: "summarize", cron, enabled: true, threadId: "T" }, next);
  return db;
}
const clock = (iso: string) => () => new Date(iso);

describe("Scheduler", () => {
  it("fires a due schedule: enqueues a run, advances next_run_at, records the run", async () => {
    const db = await setup();
    let woken = 0;
    const s = new Scheduler({ db, now: clock("2026-01-01T00:01:10Z"), wake: () => woken++ });
    expect(await s.tick()).toBe(1);
    const queued = await db.listRunsByStatus(["queued"]);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ input: "summarize", threadId: "T" });
    const sched = await db.getSchedule("daily");
    expect(sched).toMatchObject({ nextRunAt: "2026-01-01T00:02:00.000Z", lastRunAt: "2026-01-01T00:01:10.000Z", lastRunId: queued[0]!.id });
    expect(woken).toBe(1);
  });

  it("does nothing before the schedule is due or when disabled", async () => {
    const db = await setup();
    expect(await new Scheduler({ db, now: clock("2026-01-01T00:00:59Z") }).tick()).toBe(0);
    await db.putSchedule("off", { agent: "digest", input: "x", cron: "* * * * *", enabled: false }, "2025-01-01T00:00:00.000Z");
    expect(await new Scheduler({ db, now: clock("2026-01-01T00:00:59Z") }).tick()).toBe(0);
    expect(await db.listRunsByStatus(["queued"])).toHaveLength(0);
  });

  it("fires once after downtime instead of replaying every missed tick", async () => {
    const db = await setup("* * * * *", "2026-01-01T00:01:00.000Z");
    const s = new Scheduler({ db, now: clock("2026-01-01T03:30:20Z") }); // 3.5 hours late
    expect(await s.tick()).toBe(1);
    expect(await s.tick()).toBe(0);
    expect(await db.listRunsByStatus(["queued"])).toHaveLength(1);
    expect((await db.getSchedule("daily"))?.nextRunAt).toBe("2026-01-01T03:31:00.000Z");
  });

  it("two scheduler instances fire a tick exactly once", async () => {
    const db = await setup();
    const a = new Scheduler({ db, now: clock("2026-01-01T00:01:10Z") });
    const b = new Scheduler({ db, now: clock("2026-01-01T00:01:10Z") });
    const fired = (await Promise.all([a.tick(), b.tick()])).reduce((x, y) => x + y, 0);
    expect(fired).toBe(1);
    expect(await db.listRunsByStatus(["queued"])).toHaveLength(1);
  });

  it("an unknown agent creates no run, reports the error, and still advances (no hot loop)", async () => {
    const db = createSqliteDb(":memory:");
    await db.putSchedule("bad", { agent: "ghost", input: "x", cron: "* * * * *", enabled: true }, "2026-01-01T00:01:00.000Z");
    const errors: string[] = [];
    const s = new Scheduler({ db, now: clock("2026-01-01T00:01:10Z"), onError: (id) => errors.push(id) });
    expect(await s.tick()).toBe(0);
    expect(errors).toEqual(["bad"]);
    expect(await s.tick()).toBe(0);
    expect(errors).toEqual(["bad"]); // not reported again until its next due time
  });
});
