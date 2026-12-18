import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelResponse } from "@aktoris/core";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { startServer, type StartedServer } from "@aktoris/server";
import { loadManifest, runCommand } from "./run";

const final = (text: string): ModelResponse => ({ text, toolCalls: [], usage: { tokensIn: 1, tokensOut: 1 }, costUsd: 0 });
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "aktoris-cli-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}
async function server(script: Array<ModelResponse | Error>): Promise<StartedServer> {
  const s = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({ mock: new MockModelProvider(script) }) });
  cleanup.push(() => s.close());
  return s;
}
const manifestYaml = `slug: a
version: 1
model: { provider: mock, model: m }
systemPrompt: be brief
`;

describe("aktoris run", () => {
  it("streams output and exits 0 on completion", async () => {
    const s = await server([final("hello world")]);
    const path = join(tmp(), "agent.yaml");
    writeFileSync(path, manifestYaml);
    const o = sink();
    const code = await runCommand({ manifestPath: path, input: "hi", server: s.url, io: o.io });
    expect(code).toBe(0);
    expect(o.out.join("")).toContain("hello world");
  });

  it("exits 1 and reports the error when the run fails", async () => {
    const s = await server([new Error("model exploded")]);
    const path = join(tmp(), "agent.json");
    writeFileSync(path, JSON.stringify({ slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "x" }));
    const o = sink();
    const code = await runCommand({ manifestPath: path, input: "hi", server: s.url, io: o.io });
    expect(code).toBe(1);
    expect(o.err.join("")).toContain("model exploded");
  });

  it("prints a validation error and exits 1 for an invalid manifest", async () => {
    const path = join(tmp(), "bad.yaml");
    writeFileSync(path, "slug: a\n");
    const o = sink();
    const code = await runCommand({ manifestPath: path, input: "hi", server: "http://127.0.0.1:1", io: o.io });
    expect(code).toBe(1);
    expect(o.err.join("")).toMatch(/systemPrompt|Required/);
    expect(() => loadManifest(path)).toThrow();
  });

  it("exits 1 when the server is unreachable", async () => {
    const path = join(tmp(), "agent.yaml");
    writeFileSync(path, manifestYaml);
    const o = sink();
    const code = await runCommand({ manifestPath: path, input: "hi", server: "http://127.0.0.1:1", io: o.io });
    expect(code).toBe(1);
    expect(o.err.join("")).toMatch(/server|connect|fetch/i);
  });
});
