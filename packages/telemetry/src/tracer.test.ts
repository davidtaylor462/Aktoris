import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTracer, NoopTracer, OtelTracer } from "./tracer";

describe("InMemoryTracer", () => {
  it("records names, attributes, parents and errors; ending twice is a no-op", () => {
    const t = new InMemoryTracer();
    const root = t.startSpan("invoke_agent a", { attributes: { "gen_ai.operation.name": "invoke_agent", skip: undefined } });
    const child = t.startSpan("chat m", { parent: root, attributes: { "gen_ai.usage.input_tokens": 5 } });
    child.end({ error: "boom" });
    child.end();
    root.end();
    expect(t.spans.map((s) => s.name)).toEqual(["invoke_agent a", "chat m"]);
    expect(t.spans[0]!.attributes).toEqual({ "gen_ai.operation.name": "invoke_agent" });
    expect(t.spans[1]!.parent).toBe(t.spans[0]);
    expect(t.spans[1]).toMatchObject({ ended: true, error: "boom" });
  });
  it("NoopTracer accepts everything", async () => {
    const t = new NoopTracer();
    t.startSpan("x").end();
    await t.shutdown();
  });
});

describe("OtelTracer over OTLP/HTTP", () => {
  const servers: Array<{ close(): void }> = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function collector() {
    const bodies: Array<{ path: string; contentType: string; json: unknown }> = [];
    const srv = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const contentType = String(req.headers["content-type"]);
        let json: unknown = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          /* protobuf */
        }
        bodies.push({ path: req.url ?? "", contentType, json });
        res.setHeader("content-type", "application/json");
        res.end("{}");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    servers.push(srv);
    return { bodies, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/traces` };
  }

  it("exports spans with gen_ai attributes, parent linkage and error status to a collector", async () => {
    const c = await collector();
    const t = new OtelTracer({ endpoint: c.url, serviceName: "aktoris-test", immediate: true });
    const root = t.startSpan("invoke_agent demo", { attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "demo" } });
    const llm = t.startSpan("chat m", { parent: root, attributes: { "gen_ai.request.model": "m", "gen_ai.usage.input_tokens": 7 } });
    llm.end();
    const tool = t.startSpan("execute_tool x", { parent: root });
    tool.end({ error: "tool failed" });
    root.end();
    await t.shutdown();

    const jsonBodies = c.bodies.filter((b) => b.json);
    expect(c.bodies.length).toBeGreaterThan(0);
    expect(c.bodies.every((b) => b.path === "/v1/traces")).toBe(true);
    // The exporter defaults to JSON; if a future version switches to protobuf this assertion flags it.
    expect(jsonBodies.length).toBe(c.bodies.length);
    type OtlpSpan = { name: string; spanId: string; parentSpanId?: string; traceId: string; status?: { code?: number; message?: string }; attributes: Array<{ key: string; value: Record<string, unknown> }> };
    const spans = jsonBodies.flatMap((b) => (b.json as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    expect(Object.keys(byName).sort()).toEqual(["chat m", "execute_tool x", "invoke_agent demo"]);
    expect(byName["chat m"]!.parentSpanId).toBe(byName["invoke_agent demo"]!.spanId);
    expect(byName["chat m"]!.traceId).toBe(byName["invoke_agent demo"]!.traceId);
    expect(byName["invoke_agent demo"]!.parentSpanId ?? "").toBe("");
    expect(byName["execute_tool x"]!.status).toMatchObject({ code: 2, message: "tool failed" });
    const attr = (s: OtlpSpan, k: string) => s.attributes.find((a) => a.key === k)?.value;
    expect(attr(byName["chat m"]!, "gen_ai.request.model")).toEqual({ stringValue: "m" });
    expect(attr(byName["chat m"]!, "gen_ai.usage.input_tokens")).toEqual({ intValue: 7 });
    const resource = (jsonBodies[0]!.json as { resourceSpans: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue: string } }> } }> }).resourceSpans[0]!.resource;
    expect(resource.attributes.find((a) => a.key === "service.name")?.value.stringValue).toBe("aktoris-test");
  });

  it("an unreachable collector never throws into the caller", async () => {
    const t = new OtelTracer({ endpoint: "http://127.0.0.1:1/v1/traces", immediate: true });
    t.startSpan("x").end();
    await expect(t.shutdown()).resolves.toBeUndefined();
  });
});
