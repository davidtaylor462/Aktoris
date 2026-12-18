/**
 * Seeded demo for manual and visual checks: `pnpm --filter @aktoris/web exec tsx e2e/demo-server.ts`.
 * Uses a scripted mock model, so no API keys are needed.
 */
import { fileURLToPath } from "node:url";
import type { ModelResponse } from "@aktoris/core";
import { StaticToolProvider, ToolProxy } from "@aktoris/mcp-proxy";
import { MockModelProvider, createRouter } from "@aktoris/model-router";
import { AktorisClient } from "@aktoris/sdk";
import { startServer } from "@aktoris/server";

const usage = (i: number, o: number) => ({ tokensIn: i, tokensOut: o });
const say = (text: string, i = 420, o = 90): ModelResponse => ({ text, toolCalls: [], usage: usage(i, o), costUsd: (i * 3 + o * 15) / 1e6 });
const call = (name: string, args: Record<string, unknown>, i = 380, o = 40): ModelResponse => ({ text: "", toolCalls: [{ id: `c-${name}`, name, args }], usage: usage(i, o), costUsd: (i * 3 + o * 15) / 1e6 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tools = new ToolProxy({
  fs: new StaticToolProvider([
    { def: { name: "read", inputSchema: { type: "object" }, riskTier: "low" }, handler: async () => (await sleep(350), { text: "contents of report.md (2.1 KB)", isError: false }) },
    { def: { name: "write", inputSchema: { type: "object" }, riskTier: "high" }, handler: async () => (await sleep(200), { text: "written", isError: false }) },
    { def: { name: "delete", inputSchema: { type: "object" }, riskTier: "high" }, handler: async () => ({ text: "deleted", isError: false }) },
  ]),
});

const script: Array<ModelResponse | Error> = [
  // run 1: analyst reads a file
  call("fs.read", { path: "/data/report.md" }), say("The report shows revenue up 12% quarter over quarter."),
  // run 2: lead delegates to worker
  call("aktoris.handoff", { agent: "worker", input: "Summarise the churn numbers" }), call("fs.read", { path: "/data/churn.csv" }), say("Churn fell to 2.1%."), say("Churn is down to 2.1%; revenue is up 12%.", 900, 120),
  // run 3: tries a denied call
  call("fs.delete", { path: "/data/report.md" }), say("I was not allowed to delete the file, so I left it."),
  // run 4: held write (stays pending)
  call("fs.write", { path: "/data/summary.md", content: "Q3 summary: revenue +12%, churn 2.1%. Contact jane@example.com" }),
  // run 5: provider failure
  new Error("provider 529: overloaded"),
];

const port = Number(process.env.PORT ?? 4417);
const server = await startServer({
  dbPath: ":memory:",
  port,
  router: createRouter({ mock: new MockModelProvider(script) }),
  tools,
  workerPollMs: 20,
  webRoot: fileURLToPath(new URL("../dist", import.meta.url)),
});
const client = new AktorisClient({ baseUrl: server.url });
const model = { provider: "mock", model: "claude-demo" };
await client.policies.put("prod", [
  { id: "no-delete", name: "Block deletes", action: "deny", match: { tool: "fs.delete" } },
  { id: "hold-writes", name: "Hold high-risk writes", action: "hold", match: { tool: "fs.write" } },
  { id: "scrub", name: "Redact PII in arguments", action: "redact", match: { tool: "fs.read" } },
]);
const base = { version: 1, model, policyId: "prod" };
await client.agents.register({ ...base, slug: "analyst", systemPrompt: "Analyse files.", allowedTools: ["fs.*"] });
await client.agents.register({ ...base, slug: "lead", systemPrompt: "Delegate.", allowedTools: ["aktoris.*", "fs.*"], handoffs: ["worker"] });
await client.agents.register({ ...base, slug: "worker", systemPrompt: "Do tasks.", allowedTools: ["fs.*"] });

await client.runs.run({ agent: "analyst", input: "Summarise report.md" });
await client.runs.run({ agent: "lead", input: "Give me a board-ready update on churn and revenue." });
await client.runs.run({ agent: "analyst", input: "Clean up old files" });
const held = await client.runs.create({ agent: "analyst", input: "Write the Q3 summary file" });
for (let i = 0; i < 100 && (await client.approvals.list("pending")).length === 0; i++) await sleep(50);
await client.runs.run({ agent: "analyst", input: "This one fails" });
console.log(`demo ready: ${server.url}  (held run ${held.id})`);
