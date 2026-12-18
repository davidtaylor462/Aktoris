import { parseArgs } from "node:util";
import { loadConfig, routerFromEnv, startServer } from "@aktoris/server";
import { approvalsCommand, decideCommand } from "./approvals";
import { auditVerifyCommand } from "./audit";
import { registerCommand, runCommand } from "./run";

const USAGE = `usage:
  aktoris run <agent.yaml|agent.json> --input "<text>" [--thread ID] [--server URL]
  aktoris run --agent <slug> --input "<text>" [--thread ID] [--server URL]
  aktoris register <agent.yaml|agent.json> [--server URL]
  aktoris run --resume <runId> [--server URL]
  aktoris approvals [--all] [--server URL]
  aktoris approve <approvalId> [--by NAME] [--server URL]
  aktoris reject <approvalId> [--by NAME] [--server URL]
  aktoris audit verify [--expect-head HASH] [--expect-count N] [--server URL]
  aktoris dev [--port N] [--db PATH] [--mcp-config FILE]
`;

const io = { out: (s: string) => process.stdout.write(s), err: (s: string) => process.stderr.write(s) };

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      input: { type: "string", short: "i" },
      server: { type: "string", default: process.env.AKTORIS_SERVER ?? "http://127.0.0.1:4317" },
      resume: { type: "string" },
      agent: { type: "string" },
      thread: { type: "string" },
      port: { type: "string" },
      db: { type: "string" },
      by: { type: "string" },
      "expect-head": { type: "string" },
      "expect-count": { type: "string" },
      all: { type: "boolean", default: false },
      "mcp-config": { type: "string" },
    },
  });

  if (cmd === "run") {
    return runCommand({
      manifestPath: positionals[0],
      agentSlug: values.agent,
      threadId: values.thread,
      resumeId: values.resume,
      input: values.input,
      server: values.server as string,
      io,
    });
  }
  if (cmd === "register") {
    if (!positionals[0]) {
      io.err(USAGE);
      return 1;
    }
    return registerCommand({ manifestPath: positionals[0], server: values.server as string, io });
  }
  if (cmd === "audit" && positionals[0] === "verify") {
    return auditVerifyCommand({
      server: values.server as string,
      expectedHead: values["expect-head"],
      expectedCount: values["expect-count"] === undefined ? undefined : Number(values["expect-count"]),
      io,
    });
  }
  if (cmd === "approvals") return approvalsCommand({ server: values.server as string, all: values.all, io });
  if (cmd === "approve" || cmd === "reject") {
    const id = positionals[0];
    if (!id) {
      io.err(USAGE);
      return 1;
    }
    return decideCommand({ server: values.server as string, id, decision: cmd, by: values.by ?? process.env.USER ?? "cli", io });
  }
  if (cmd === "dev") {
    const cfg = loadConfig();
    const s = await startServer({
      dbPath: values.db ?? cfg.dbPath,
      port: values.port ? Number(values.port) : cfg.port,
      router: routerFromEnv(),
      mcpConfigPath: values["mcp-config"] ?? cfg.mcpConfigPath,
      approvalTtlMs: cfg.approvalTtlMs,
    });
    io.out(`aktoris dev server listening on ${s.url}\n`);
    return new Promise<number>(() => {}); // run until killed
  }
  io.err(USAGE);
  return cmd === undefined || cmd === "help" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exitCode = await main(process.argv.slice(2));
}
