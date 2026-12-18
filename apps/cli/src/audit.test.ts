import { afterEach, expect, it } from "vitest";
import type { ModelResponse } from "@aktoris/core";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { startServer, type StartedServer } from "@aktoris/server";
import { auditVerifyCommand } from "./audit";
import { runCommand } from "./run";

const reply: ModelResponse = { text: "hi", toolCalls: [], usage: { tokensIn: 1, tokensOut: 1 }, costUsd: 0 };
let server: StartedServer | undefined;
afterEach(async () => server?.close());
const sink = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
};

it("`audit verify` passes on a healthy chain, prints the head, and fails against a wrong anchor", async () => {
  server = await startServer({ dbPath: ":memory:", port: 0, router: createRouter({ mock: new MockModelProvider([reply]) }), workerPollMs: 20 });
  const agent = { slug: "a", version: 1, model: { provider: "mock", model: "m" }, systemPrompt: "s" };
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(mkdtempSync(join(tmpdir(), "aktoris-audit-cli-")), "a.json");
  writeFileSync(path, JSON.stringify(agent));
  await runCommand({ manifestPath: path, input: "x", server: server.url, io: sink().io });

  const ok = sink();
  expect(await auditVerifyCommand({ server: server.url, io: ok.io })).toBe(0);
  expect(ok.out.join("")).toMatch(/audit chain OK: 3 events, head [0-9a-f]{64}/);

  const bad = sink();
  expect(await auditVerifyCommand({ server: server.url, expectedHead: "0".repeat(64), io: bad.io })).toBe(1);
  expect(bad.err.join("")).toMatch(/AUDIT CHAIN BROKEN.*head mismatch/);
});
