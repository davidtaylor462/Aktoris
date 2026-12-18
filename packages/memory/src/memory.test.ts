import { describe, expect, it } from "vitest";
import { createSqliteDb } from "@aktoris/db";
import { HashEmbedder, MemoryService, createOpenAICompatEmbedder, namespaceFor, type Embedder } from "./index";

const svc = (over: Partial<ConstructorParameters<typeof MemoryService>[0]> = {}) =>
  new MemoryService({ db: createSqliteDb(":memory:"), embedder: new HashEmbedder(), ...over });

describe("namespaceFor", () => {
  it("derives server-side namespaces from the run context", () => {
    const ctx = { agentSlug: "ops", runId: "r1", threadId: "t1" };
    expect(namespaceFor("agent", ctx)).toBe("agent:ops");
    expect(namespaceFor("thread", ctx)).toBe("thread:t1");
    expect(namespaceFor("run", ctx)).toBe("run:r1");
  });
  it("refuses thread scope outside a thread", () => {
    expect(() => namespaceFor("thread", { agentSlug: "ops", runId: "r1" })).toThrow(/thread/);
  });
});

describe("HashEmbedder", () => {
  it("is deterministic and unit-length", async () => {
    const e = new HashEmbedder();
    const [a, b] = await e.embed(["hello world", "hello world"]);
    expect(a).toEqual(b);
    expect(Math.hypot(...a!)).toBeCloseTo(1);
  });
  it("embeds empty text as the zero vector without NaN", async () => {
    const [v] = await new HashEmbedder().embed([""]);
    expect(v!.every((x) => x === 0)).toBe(true);
  });
});

describe("MemoryService", () => {
  it("sets, gets, overwrites and deletes", async () => {
    const m = svc();
    await m.set("agent:a", "color", "blue");
    await m.set("agent:a", "color", "green");
    expect((await m.get("agent:a", "color"))?.value).toBe("green");
    expect(await m.delete("agent:a", "color")).toBe(true);
    expect(await m.get("agent:a", "color")).toBeNull();
  });
  it("isolates namespaces for get and search", async () => {
    const m = svc();
    await m.set("agent:a", "secret", "alpha launch codes");
    await m.set("agent:b", "note", "beta notes");
    expect(await m.get("agent:b", "secret")).toBeNull();
    const hits = await m.search("agent:b", "launch codes");
    expect(hits.map((h) => h.key)).not.toContain("secret");
  });
  it("ranks semantically related entries first", async () => {
    const m = svc();
    await m.set("ns", "pets", "the user has a golden retriever dog named Max");
    await m.set("ns", "food", "the user is allergic to peanuts");
    await m.set("ns", "work", "quarterly planning meeting every Tuesday");
    const hits = await m.search("ns", "what dog does the user have", 2);
    expect(hits[0]?.key).toBe("pets");
    expect(hits).toHaveLength(2);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });
  it("rejects oversize values, empty or oversize keys, and too many entries", async () => {
    const m = svc({ maxValueBytes: 10, maxEntries: 2 });
    await expect(m.set("ns", "k", "x".repeat(11))).rejects.toThrow(/too large/i);
    await expect(m.set("ns", "", "v")).rejects.toThrow(/key/i);
    await expect(m.set("ns", "k".repeat(201), "v")).rejects.toThrow(/key/i);
    await m.set("ns", "a", "1");
    await m.set("ns", "b", "2");
    await expect(m.set("ns", "c", "3")).rejects.toThrow(/full/i);
    await m.set("ns", "a", "updated"); // overwrite is still allowed when full
  });
  it("still stores the value and falls back to substring search when the embedder fails", async () => {
    const broken: Embedder = { embed: async () => { throw new Error("embedding service down"); } };
    const m = svc({ embedder: broken });
    await m.set("ns", "city", "lives in Lisbon");
    expect((await m.get("ns", "city"))?.value).toBe("lives in Lisbon");
    expect((await m.search("ns", "lisbon")).map((h) => h.key)).toEqual(["city"]);
  });
});

describe("OpenAI-compatible embedder", () => {
  it("posts to /embeddings and returns vectors in input order", async () => {
    let seen: { url: string; body: { input: string[]; model: string } } | undefined;
    const e = createOpenAICompatEmbedder({
      baseUrl: "http://x/v1/",
      model: "emb",
      apiKey: "k",
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, body: JSON.parse(String(init.body)) };
        return new Response(JSON.stringify({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }));
      }) as unknown as typeof fetch,
    });
    expect(await e.embed(["a", "b"])).toEqual([[1], [2]]);
    expect(seen?.url).toBe("http://x/v1/embeddings");
    expect(seen?.body).toEqual({ model: "emb", input: ["a", "b"] });
  });
});
