import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  MissingSecretError,
  McpToolProvider,
  StaticToolProvider,
  ToolProxy,
  resolveSecrets,
  type ToolProvider,
} from "./index";

const fixture = fileURLToPath(new URL("../test/fixtures/stdio-server.ts", import.meta.url));
const vault = (m: Record<string, string>) => ({ get: (n: string) => m[n] });
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});
function stdio(env: Record<string, string> = {}, secrets: Record<string, string> = {}): McpToolProvider {
  const p = new McpToolProvider({ command: process.execPath, args: ["--import", "tsx", fixture], env }, vault(secrets));
  open.push(() => p.close());
  return p;
}

describe("resolveSecrets", () => {
  it("replaces placeholders and leaves other text alone", () => {
    expect(resolveSecrets("Bearer ${secret:T} / ${not-a-secret}", vault({ T: "abc" }))).toBe("Bearer abc / ${not-a-secret}");
  });
  it("throws MissingSecretError naming the secret", () => {
    expect(() => resolveSecrets("${secret:NOPE}", vault({}))).toThrow(MissingSecretError);
    expect(() => resolveSecrets("${secret:NOPE}", vault({}))).toThrow(/NOPE/);
  });
});

describe("McpToolProvider (stdio)", () => {
  it("lists tools with risk tiers from annotations", async () => {
    const tools = await stdio().listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.echo?.riskTier).toBe("low");
    expect(byName.wipe?.riskTier).toBe("high");
    expect(byName.fail?.riskTier).toBe("medium");
    expect(byName.echo?.inputSchema).toMatchObject({ type: "object" });
  });
  it("calls tools and returns text; tool errors come back as isError results", async () => {
    const p = stdio();
    expect(await p.call("echo", { text: "hi" })).toEqual({ text: "echo:hi", isError: false });
    expect(await p.call("fail", {})).toEqual({ text: "nope", isError: true });
  });
  it("injects secrets into the server env and scrubs them from results", async () => {
    const p = stdio({ FIXTURE_TOKEN: "${secret:TOK}" }, { TOK: "s3cr3t-value-123" });
    const r = await p.call("token", {});
    expect(r.text).toBe("token=[REDACTED:secret]");
  });
  it("fails with MissingSecretError (no placeholder value leaked) when a secret is absent", async () => {
    const p = stdio({ FIXTURE_TOKEN: "${secret:ABSENT}" });
    await expect(p.call("echo", { text: "x" })).rejects.toBeInstanceOf(MissingSecretError);
  });
  it("recovers after the server process crashes", async () => {
    const p = stdio();
    await p.call("echo", { text: "a" });
    await expect(p.call("crash", {})).rejects.toThrow();
    expect(await p.call("echo", { text: "b" })).toEqual({ text: "echo:b", isError: false });
  });
});

describe("McpToolProvider (http)", () => {
  async function httpServer(): Promise<{ url: string; seenAuth: string[] }> {
    const seenAuth: string[] = [];
    const srv: Server = createServer(async (req, res) => {
      seenAuth.push(String(req.headers.authorization));
      if (req.headers.authorization !== "Bearer http-secret") {
        res.writeHead(401).end();
        return;
      }
      const mcp = new McpServer({ name: "http-fixture", version: "1.0.0" });
      mcp.registerTool("ping", { description: "ping", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "pong" }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => void transport.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    open.push(() => new Promise<void>((r) => srv.close(() => r())));
    return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, seenAuth };
  }

  it("injects secrets into headers", async () => {
    const { url } = await httpServer();
    const p = new McpToolProvider({ url, headers: { authorization: "Bearer ${secret:H}" } }, vault({ H: "http-secret" }));
    open.push(() => p.close());
    expect((await p.listTools()).map((t) => t.name)).toEqual(["ping"]);
    expect(await p.call("ping", {})).toEqual({ text: "pong", isError: false });
  });
  it("fails when the server rejects the credentials", async () => {
    const { url } = await httpServer();
    const p = new McpToolProvider({ url, headers: { authorization: "Bearer wrong" } }, vault({}));
    open.push(() => p.close());
    await expect(p.call("ping", {})).rejects.toThrow();
  });
});

describe("ToolProxy", () => {
  const fake = (name: string): ToolProvider =>
    new StaticToolProvider([
      { def: { name, inputSchema: { type: "object" }, riskTier: "low" }, handler: async (a) => ({ text: `${name}:${JSON.stringify(a)}`, isError: false }) },
    ]);
  const proxy = new ToolProxy({ fs: fake("read"), web: fake("get") });

  it("namespaces tools as server.tool", async () => {
    expect((await proxy.listTools()).map((t) => t.name).sort()).toEqual(["fs.read", "web.get"]);
  });
  it("routes calls to the owning provider", async () => {
    expect(await proxy.call("fs.read", { p: 1 })).toEqual({ text: 'read:{"p":1}', isError: false });
  });
  it("rejects unknown servers and malformed names", async () => {
    await expect(proxy.call("nope.read", {})).rejects.toThrow(/unknown tool server/);
    await expect(proxy.call("noserver", {})).rejects.toThrow(/invalid tool name/);
  });
  it("a failing provider does not break listing others", async () => {
    const broken: ToolProvider = { listTools: async () => { throw new Error("down"); }, call: async () => { throw new Error("down"); }, close: async () => {} };
    const p = new ToolProxy({ ok: fake("x"), broken });
    expect((await p.listTools()).map((t) => t.name)).toEqual(["ok.x"]);
  });
});
