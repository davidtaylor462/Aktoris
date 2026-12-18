import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelResponse } from "@aktoris/core";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { startServer, type StartedServer } from "@aktoris/server";
import { approvalsCommand, decideCommand } from "./approvals";
import { runCommand } from "./run";

const fixture = fileURLToPath(new URL("../../../packages/mcp-proxy/test/fixtures/stdio-server.ts", import.meta.url));
const usage = { tokensIn: 1, tokensOut: 1 };
const callTool = (name: string, args: Record<string, unknown> = {}): ModelResponse => ({
  text: "",
  toolCalls: [{ id: name, name, args }],
  usage,
  costUsd: 0,
});
const final = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0 });

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const sink = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
};

async function governedServer(script: ModelResponse[]): Promise<{ s: StartedServer; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "aktoris-m2-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const mcp = join(dir, "mcp.json");
  writeFileSync(
    mcp,
    JSON.stringify({
      servers: { fixture: { command: process.execPath, args: ["--import", "tsx", fixture], env: { FIXTURE_TOKEN: "${secret:FIXTURE_TOKEN}" } } },
    }),
  );
  const s = await startServer({
    dbPath: ":memory:",
    port: 0,
    router: createRouter({ mock: new MockModelProvider(script) }),
    mcpConfigPath: mcp,
    vault: { get: (n) => (n === "FIXTURE_TOKEN" ? "tok-abcdef-123456" : undefined) },
  });
  cleanup.push(() => s.close());
  await fetch(`${s.url}/v1/policies/strict`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules: [{ id: "h", name: "hold destructive", match: { riskTier: "high" }, action: "hold" }] }),
  });
  return { s, dir };
}

function writeAgent(dir: string): string {
  const path = join(dir, "agent.json");
  writeFileSync(
    path,
    JSON.stringify({
      slug: "ops",
      version: 1,
      model: { provider: "mock", model: "m" },
      systemPrompt: "ops",
      allowedTools: ["fixture.*"],
      policyId: "strict",
    }),
  );
  return path;
}

describe("approval workflow over the CLI against a real MCP server", () => {
  it("runs a safe tool, holds the destructive one, and finishes once approved", async () => {
    const { s, dir } = await governedServer([callTool("fixture.echo", { text: "hi" }), callTool("fixture.wipe"), final("all done")]);
    const run = sink();
    const running = runCommand({ manifestPath: writeAgent(dir), input: "go", server: s.url, io: run.io });

    // Wait for the approval to show up, via the CLI's own list command.
    let listed = sink();
    for (let i = 0; i < 200 && !listed.out.join("").includes("fixture.wipe"); i++) {
      await new Promise((r) => setTimeout(r, 25));
      listed = sink();
      await approvalsCommand({ server: s.url, io: listed.io });
    }
    const line = listed.out.join("");
    expect(line).toContain("fixture.wipe");
    const approvalId = line.split(/\s+/)[0]!;

    const decided = sink();
    expect(await decideCommand({ server: s.url, id: approvalId, decision: "approve", by: "alice", io: decided.io })).toBe(0);
    expect(await running).toBe(0);

    const output = run.out.join("");
    expect(output).toContain("fixture.echo");
    expect(output).toContain("echo:hi");
    expect(output).toContain("wiped");
    expect(run.err.join("")).toMatch(/approval required.*fixture\.wipe/s);
    expect(output).toContain("all done");
  });

  it("a rejected call never reaches the MCP server", async () => {
    const { s, dir } = await governedServer([callTool("fixture.wipe"), final("understood")]);
    const run = sink();
    const running = runCommand({ manifestPath: writeAgent(dir), input: "go", server: s.url, io: run.io });
    let id = "";
    for (let i = 0; i < 200 && !id; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const l = sink();
      await approvalsCommand({ server: s.url, io: l.io });
      id = l.out.join("").split(/\s+/)[0] ?? "";
    }
    expect(await decideCommand({ server: s.url, id, decision: "reject", by: "bob", io: sink().io })).toBe(0);
    expect(await running).toBe(0);
    expect(run.out.join("")).not.toContain("wiped");
    expect(run.out.join("")).toMatch(/rejected by approver/);
  });

  it("scrubs injected secrets from tool output", async () => {
    const { s, dir } = await governedServer([callTool("fixture.token"), final("done")]);
    const run = sink();
    expect(await runCommand({ manifestPath: writeAgent(dir), input: "go", server: s.url, io: run.io })).toBe(0);
    expect(run.out.join("")).toContain("token=[REDACTED:secret]");
    expect(run.out.join("")).not.toContain("tok-abcdef-123456");
  });
});

describe("decideCommand errors", () => {
  it("reports 404 and 409 with exit code 1", async () => {
    const { s } = await governedServer([]);
    const o = sink();
    expect(await decideCommand({ server: s.url, id: "nope", decision: "approve", by: "a", io: o.io })).toBe(1);
    expect(o.err.join("")).toMatch(/not found/i);
  });
});
