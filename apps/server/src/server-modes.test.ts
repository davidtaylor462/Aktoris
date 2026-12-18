import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelResponse } from "@aktoris/core";
import { createPgliteDb } from "@aktoris/db/pglite";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { loadConfig, otlpTracesEndpoint, parseSandbox } from "./config";
import { startServer, type StartedServer } from "./server";

const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage: { tokensIn: 3, tokensOut: 2 }, costUsd: 0.01 });
const agent = { slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s" };
/** Minimal HTTP client (the SDK depends on this package, so it cannot be used here). */
class Http {
  constructor(private readonly base: string) {}
  async json<T>(path: string, init?: RequestInit): Promise<T> {
    return (await fetch(`${this.base}${path}`, init)).json() as Promise<T>;
  }
  async run(agentSpec: object, input: string) {
    const { id } = await this.json<{ id: string }>("/v1/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: agentSpec, input }) });
    for (let i = 0; i < 200; i++) {
      const r = await this.json<{ status: string; steps: unknown[]; output: unknown }>(`/v1/runs/${id}`);
      if (["completed", "failed", "budget_exceeded"].includes(r.status)) return { id, ...r };
      await new Promise((res) => setTimeout(res, 20));
    }
    throw new Error("run did not finish");
  }
}
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const start = async (extra: Partial<Parameters<typeof startServer>[0]>, script: ModelResponse[] = [say("hi")]) => {
  const s: StartedServer = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({ mock: new MockModelProvider(script) }), workerPollMs: 20, ...extra });
  closers.push(() => s.close());
  return { s, client: new Http(s.url) };
};

describe("running on PostgreSQL", () => {
  it("executes runs, journals steps and keeps a verifiable audit chain on a Postgres Db", async () => {
    const db = await createPgliteDb();
    closers.push(() => db.close());
    const { client } = await start({ db }, [say("on postgres")]);
    const run = await client.run(agent, "x");
    expect(run).toMatchObject({ status: "completed", output: { text: "on postgres" } });
    expect(run.steps).toHaveLength(1);
    expect(await client.json("/v1/audit/verify")).toMatchObject({ ok: true, count: 3 });
    expect((await client.json<{ totals: { runs: number } }>("/v1/stats")).totals.runs).toBe(1);
  });

  it("does not close a Db it was handed", async () => {
    const db = await createPgliteDb();
    closers.push(() => db.close());
    const { s } = await start({ db });
    await s.close();
    await expect(db.listAgents()).resolves.toEqual([]);
  });
});

describe("OTLP export from a running server", () => {
  it("flushes run spans to the configured collector on shutdown", async () => {
    const bodies: string[] = [];
    const collector = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString("utf8"));
        res.setHeader("content-type", "application/json");
        res.end("{}");
      });
    });
    await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
    closers.push(() => void collector.close());
    const endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/v1/traces`;
    const { s, client } = await start({ otlpEndpoint: endpoint });
    await client.run(agent, "x");
    await s.close();
    const names = bodies.flatMap((b) => (JSON.parse(b) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }> }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((x) => x.spans.map((sp) => sp.name))));
    expect(names).toEqual(expect.arrayContaining(["invoke_agent a", "chat m"]));
  });
});

describe("sandbox option", () => {
  it("offers aktoris.exec only when a sandbox is configured", async () => {
    const provider = new MockModelProvider([say("a"), say("b")]);
    const run = async (sandbox?: "local") => {
      const s = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({ mock: provider }), workerPollMs: 20, sandbox });
      closers.push(() => s.close());
      await new Http(s.url).run({ ...agent, allowedTools: ["aktoris.*"] }, "x");
    };
    await run();
    await run("local");
    expect(provider.calls[0]!.tools?.map((t) => t.name)).not.toContain("aktoris.exec");
    expect(provider.calls[1]!.tools?.map((t) => t.name)).toContain("aktoris.exec");
  });
});

describe("environment configuration", () => {
  it("derives the traces endpoint from standard OTEL variables", () => {
    expect(otlpTracesEndpoint({})).toBeUndefined();
    expect(otlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318/" })).toBe("http://c:4318/v1/traces");
    expect(otlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://t/x" })).toBe("http://t/x");
  });
  it("parses AKTORIS_SANDBOX strictly", () => {
    expect([undefined, "", "off", "docker", "local"].map(parseSandbox)).toEqual([undefined, undefined, undefined, "docker", "local"]);
    expect(() => parseSandbox("yes")).toThrow(/AKTORIS_SANDBOX/);
  });
  it("loads DATABASE_URL and friends", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://u@h/db", AKTORIS_SANDBOX: "docker", AKTORIS_WEB_ROOT: "/w" })).toMatchObject({ databaseUrl: "postgres://u@h/db", sandbox: "docker", webRoot: "/w" });
  });
});
