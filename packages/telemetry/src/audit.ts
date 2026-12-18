import { createHash, randomUUID } from "node:crypto";
import type { AuditEvent } from "@aktoris/core";
import type { Db } from "@aktoris/db";

/** Deterministic JSON: object keys sorted recursively, so hashes do not depend on insertion order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export interface AuditFields {
  id: string;
  runId: string | null;
  actor: string;
  eventType: string;
  payload?: unknown;
  timestamp: string;
}

/** SHA-256 over the predecessor's hash and every field of the event. */
export function computeAuditHash(prevHash: string | null, f: AuditFields): string {
  const body = canonicalJson({ prevHash, id: f.id, runId: f.runId, actor: f.actor, eventType: f.eventType, payload: f.payload, timestamp: f.timestamp });
  return createHash("sha256").update(body).digest("hex");
}

export type VerifyResult =
  | { ok: true; count: number; head: string | null }
  | { ok: false; count: number; failure: { index: number; id: string; reason: string } };

export interface VerifyOptions {
  /** Externally anchored head hash. Detects truncation/extension that a self-consistent chain cannot. */
  expectedHead?: string;
  expectedCount?: number;
  pageSize?: number;
}

export interface AuditRecord {
  runId: string | null;
  actor: string;
  eventType: string;
  payload: unknown;
}

/** Tamper-evident, append-only ledger: one global SHA-256 hash chain stored in `audit_events`. */
export class AuditLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Throws if the event cannot be durably appended; callers decide how to fail closed. */
  async record(r: AuditRecord): Promise<AuditEvent> {
    const payload: unknown = JSON.parse(JSON.stringify(r.payload ?? null)); // exactly what storage will round-trip
    const draft = { id: randomUUID(), runId: r.runId, actor: r.actor, eventType: r.eventType, payload, timestamp: this.now().toISOString() };
    return this.db.appendAudit(draft, (prev) => computeAuditHash(prev, draft));
  }

  async verify(opts: VerifyOptions = {}): Promise<VerifyResult> {
    const pageSize = opts.pageSize ?? 500;
    let prev: string | null = null;
    let index = 0;
    for (;;) {
      const page = await this.db.listAudit({ offset: index, limit: pageSize });
      if (page.length === 0) break;
      for (const e of page) {
        if (e.prevHash !== prev) {
          return { ok: false, count: index, failure: { index, id: e.id, reason: "chain broken: prev_hash does not match the preceding event (event removed, inserted or reordered)" } };
        }
        if (computeAuditHash(e.prevHash, e) !== e.hash) {
          return { ok: false, count: index, failure: { index, id: e.id, reason: "hash mismatch: event content was altered" } };
        }
        prev = e.hash;
        index++;
      }
    }
    if (opts.expectedHead !== undefined && opts.expectedHead !== prev) {
      return { ok: false, count: index, failure: { index, id: "(head)", reason: `head mismatch: expected ${opts.expectedHead}, chain ends at ${prev ?? "(empty)"} (tail truncated or extended)` } };
    }
    if (opts.expectedCount !== undefined && opts.expectedCount !== index) {
      return { ok: false, count: index, failure: { index, id: "(count)", reason: `count mismatch: expected ${opts.expectedCount}, found ${index}` } };
    }
    return { ok: true, count: index, head: prev };
  }
}
