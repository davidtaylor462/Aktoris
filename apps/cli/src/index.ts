import { parseArgs } from "node:util";
import { loadConfig, routerFromEnv, startServer } from "@aktoris/server";
import { runCommand } from "./run";

const USAGE = `usage:
  aktoris run <agent.yaml|agent.json> --input "<text>" [--server URL]
  aktoris run --resume <runId> [--server URL]
  aktoris dev [--port N] [--db PATH]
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
      port: { type: "string" },
      db: { type: "string" },
    },
  });

  if (cmd === "run") {
    return runCommand({
      manifestPath: positionals[0],
      resumeId: values.resume,
      input: values.input,
      server: values.server as string,
      io,
    });
  }
  if (cmd === "dev") {
    const cfg = loadConfig();
    const s = await startServer({
      dbPath: values.db ?? cfg.dbPath,
      port: values.port ? Number(values.port) : cfg.port,
      router: routerFromEnv(),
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
