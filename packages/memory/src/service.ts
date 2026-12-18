import type { MemoryEntry, MemoryScope } from "@aktoris/core";
import type { Db } from "@aktoris/db";
import { cosine, type Embedder } from "./embedder";

export interface MemoryContext {
  agentSlug: string;
  runId: string;
  threadId?: string | null;
}

/** Namespaces are derived here, server-side. The model only ever chooses a scope. */
export function namespaceFor(scope: MemoryScope, ctx: MemoryContext): string {
  switch (scope) {
    case "agent":
      return `agent:${ctx.agentSlug}`;
    case "run":
      return `run:${ctx.runId}`;
    case "thread":
      if (!ctx.threadId) throw new Error("thread scope requires the run to belong to a thread");
      return `thread:${ctx.threadId}`;
  }
}

export interface MemoryServiceOptions {
  db: Db;
  embedder: Embedder;
  maxValueBytes?: number;
  maxEntries?: number;
  now?: () => Date;
}

export interface SearchHit {
  key: string;
  value: string;
  score: number;
}

export class MemoryService {
  private readonly maxValueBytes: number;
  private readonly maxEntries: number;
  private readonly now: () => Date;

  constructor(private readonly opts: MemoryServiceOptions) {
    this.maxValueBytes = opts.maxValueBytes ?? 8192;
    this.maxEntries = opts.maxEntries ?? 1000;
    this.now = opts.now ?? (() => new Date());
  }

  async set(namespace: string, key: string, value: string): Promise<void> {
    if (key.length === 0 || key.length > 200) throw new Error("memory key must be 1-200 characters");
    if (Buffer.byteLength(value) > this.maxValueBytes) {
      throw new Error(`memory value too large (max ${this.maxValueBytes} bytes)`);
    }
    const { db } = this.opts;
    const entries = await db.memoryList(namespace);
    if (!entries.some((e) => e.key === key) && entries.length >= this.maxEntries) {
      throw new Error(`memory namespace is full (max ${this.maxEntries} entries)`);
    }
    // A failing embedder must not lose the write: store as plain KV and rely on substring search.
    const embedding = await this.opts.embedder.embed([`${key}\n${value}`]).then((r) => r[0] ?? null, () => null);
    await db.memoryPut(namespace, key, value, embedding, this.now().toISOString());
  }

  get(namespace: string, key: string): Promise<MemoryEntry | null> {
    return this.opts.db.memoryGet(namespace, key);
  }

  delete(namespace: string, key: string): Promise<boolean> {
    return this.opts.db.memoryDelete(namespace, key);
  }

  async search(namespace: string, query: string, limit = 5): Promise<SearchHit[]> {
    const entries = await this.opts.db.memoryList(namespace);
    const q = await this.opts.embedder.embed([query]).then((r) => r[0] ?? null, () => null);
    const lower = query.toLowerCase();
    const scored = entries.map((e) => {
      const score = q && e.embedding ? cosine(q, e.embedding) : substringScore(lower, e.key, e.value);
      return { key: e.key, value: e.value, score };
    });
    return scored
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

function substringScore(query: string, key: string, value: string): number {
  return `${key}\n${value}`.toLowerCase().includes(query) ? 1 : 0;
}
