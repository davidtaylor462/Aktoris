import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteDb, type Db } from "@aktoris/db";
import { AuditLog, canonicalJson, computeAuditHash } from "./audit";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A file-backed db plus a raw handle, so tests can tamper with rows the way an attacker with disk access would. */
function fileDb(): { db: Db; raw: Database.Database; log: AuditLog } {
  const dir = mkdtempSync(join(tmpdir(), "aktoris-audit-"));
  dirs.push(dir);
  const path = join(dir, "a.db");
  const db = createSqliteDb(path);
  const raw = new Database(path);
  return { db, raw, log: new AuditLog(db) };
}
async function fill(log: AuditLog, n = 5) {
  for (let i = 0; i < n; i++) await log.record({ runId: "r1", actor: "executor", eventType: `step.${i}`, payload: { i, note: "héllo ✓", nested: { a: [1, 2, null] } } });
}

describe("canonicalJson / computeAuditHash", () => {
  it("is independent of object key order and nesting", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(canonicalJson({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }));
  });
  it("distinguishes different content and different predecessors", () => {
    const f = { id: "1", runId: null, actor: "a", eventType: "t", payload: { x: 1 }, timestamp: "T" };
    const base = computeAuditHash(null, f);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(computeAuditHash("prev", f)).not.toBe(base);
    expect(computeAuditHash(null, { ...f, payload: { x: 2 } })).not.toBe(base);
    expect(computeAuditHash(null, { ...f, actor: "b" })).not.toBe(base);
    expect(computeAuditHash(null, { ...f, payload: { x: 1 } })).toBe(base);
  });
});

describe("AuditLog", () => {
  it("builds a verifiable chain", async () => {
    const { db, log } = fileDb();
    await fill(log);
    const events = await db.listAudit();
    expect(events).toHaveLength(5);
    expect(events[0]!.prevHash).toBeNull();
    events.slice(1).forEach((e, i) => expect(e.prevHash).toBe(events[i]!.hash));
    const res = await log.verify();
    expect(res).toEqual({ ok: true, count: 5, head: events[4]!.hash });
  });

  it("an empty ledger verifies", async () => {
    expect(await fileDb().log.verify()).toEqual({ ok: true, count: 0, head: null });
  });

  it("verifies across page boundaries", async () => {
    const { log } = fileDb();
    await fill(log, 12);
    expect((await log.verify({ pageSize: 5 })).ok).toBe(true);
  });

  it("detects an edited payload and names the event", async () => {
    const { db, raw, log } = fileDb();
    await fill(log);
    const target = (await db.listAudit())[2]!;
    raw.prepare("UPDATE audit_events SET payload_json = ? WHERE id = ?").run(JSON.stringify({ i: 999 }), target.id);
    const res = await log.verify();
    expect(res).toMatchObject({ ok: false, failure: { index: 2, id: target.id } });
    expect(res.ok === false && res.failure.reason).toMatch(/content.*altered|hash mismatch/i);
  });

  it("detects a rewritten hash", async () => {
    const { db, raw, log } = fileDb();
    await fill(log);
    const target = (await db.listAudit())[1]!;
    raw.prepare("UPDATE audit_events SET hash = ? WHERE id = ?").run("0".repeat(64), target.id);
    expect(await log.verify()).toMatchObject({ ok: false, failure: { index: 1 } });
  });

  it("detects a deleted event in the middle", async () => {
    const { db, raw, log } = fileDb();
    await fill(log);
    const events = await db.listAudit();
    raw.prepare("DELETE FROM audit_events WHERE id = ?").run(events[2]!.id);
    const res = await log.verify();
    expect(res).toMatchObject({ ok: false, failure: { index: 2, id: events[3]!.id } });
    expect(res.ok === false && res.failure.reason).toMatch(/chain broken|prev/i);
  });

  it("detects a forged event appended with a bogus hash", async () => {
    const { raw, log } = fileDb();
    await fill(log, 2);
    raw.prepare("INSERT INTO audit_events (id, run_id, actor, event_type, payload_json, prev_hash, hash, timestamp) VALUES (?,?,?,?,?,?,?,?)")
      .run("forged", "r1", "attacker", "tool.decision", "{}", null, "f".repeat(64), "2026-01-01T00:00:00.000Z");
    expect(await log.verify()).toMatchObject({ ok: false, failure: { id: "forged" } });
  });

  it("tail truncation is invisible to a bare verify but caught by an anchored head", async () => {
    const { db, raw, log } = fileDb();
    await fill(log);
    const anchor = (await log.verify()) as { head: string; count: number };
    const last = (await db.listAudit()).at(-1)!;
    raw.prepare("DELETE FROM audit_events WHERE id = ?").run(last.id);
    expect((await log.verify()).ok).toBe(true);
    const anchored = await log.verify({ expectedHead: anchor.head });
    expect(anchored).toMatchObject({ ok: false });
    expect(anchored.ok === false && anchored.failure.reason).toMatch(/head/i);
    expect(await log.verify({ expectedCount: anchor.count })).toMatchObject({ ok: false });
  });

  it("record() rejects (so callers can fail closed) when the database is unavailable", async () => {
    const { db, log } = fileDb();
    db.close();
    await expect(log.record({ runId: null, actor: "x", eventType: "y", payload: {} })).rejects.toThrow();
  });
});
