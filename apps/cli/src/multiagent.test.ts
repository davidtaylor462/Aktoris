import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelResponse } from "@aktoris/core";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { startServer } from "@aktoris/server";
import { registerCommand, runCommand } from "./run";

const usage = { tokensIn: 1, tokensOut: 1 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], usage, costUsd: 0 });
const handoff: ModelResponse = { text: "", toolCalls: [{ id: "h", name: "aktoris.handoff", args: { agent: "researcher", input: "dig" } }], usage, costUsd: 0 };

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const sink = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
};

it("registers agents and runs a lead that delegates to a registered sub-agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aktoris-ma-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // One shared provider is consumed in call order: lead, researcher (child), lead again.
  const s = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({ mock: new MockModelProvider([handoff, say("found: 42"), say("lead summary: 42")]) }), workerPollMs: 20 });
  cleanup.push(() => s.close());

  const base = { version: 1, model: { provider: "mock", model: "m" } };
  const leadPath = join(dir, "lead.json");
  const resPath = join(dir, "researcher.json");
  writeFileSync(leadPath, JSON.stringify({ ...base, slug: "lead", systemPrompt: "lead", allowedTools: ["aktoris.handoff"], handoffs: ["researcher"] }));
  writeFileSync(resPath, JSON.stringify({ ...base, slug: "researcher", systemPrompt: "research" }));

  const reg = sink();
  expect(await registerCommand({ manifestPath: resPath, server: s.url, io: reg.io })).toBe(0);
  expect(await registerCommand({ manifestPath: leadPath, server: s.url, io: reg.io })).toBe(0);
  expect(reg.out.join("")).toContain("registered researcher@1");

  const run = sink();
  expect(await runCommand({ agentSlug: "lead", input: "research it", server: s.url, io: run.io })).toBe(0);
  const text = run.out.join("");
  expect(text).toContain("[handoff aktoris.handoff] allow: found: 42");
  expect(text).toContain("lead summary: 42");
});

it("fails clearly when the agent slug is not registered", async () => {
  const s = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({}), workerPollMs: 20 });
  cleanup.push(() => s.close());
  const o = sink();
  expect(await runCommand({ agentSlug: "ghost", input: "x", server: s.url, io: o.io })).toBe(1);
  expect(o.err.join("")).toMatch(/unknown_agent|404/);
});
