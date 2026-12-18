import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { AgentSpec } from "@aktoris/core";
import { AktorisClient } from "@aktoris/sdk";

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

export interface RunOptions {
  /** Path to an agent manifest (inline spec). */
  manifestPath?: string;
  /** Slug of an agent already registered on the server. */
  agentSlug?: string;
  resumeId?: string;
  input?: string;
  threadId?: string;
  server: string;
  io: Io;
}

export function loadManifest(path: string): AgentSpec {
  const text = readFileSync(path, "utf8");
  const raw: unknown = extname(path) === ".json" ? JSON.parse(text) : parseYaml(text);
  return AgentSpec.parse(raw);
}

export function describeError(err: unknown): string {
  if (err && typeof err === "object" && "issues" in err) {
    return (err as { issues: Array<{ path: Array<string | number>; message: string }> }).issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
  }
  return err instanceof Error ? err.message : String(err);
}

/** Returns the process exit code: 0 completed, 1 failed/error. */
export async function runCommand(opts: RunOptions): Promise<number> {
  const { io } = opts;
  const client = new AktorisClient({ baseUrl: opts.server });
  try {
    let runId = opts.resumeId;
    if (!runId) {
      if (opts.input === undefined) throw new Error("--input is required");
      const agent = opts.agentSlug ?? (opts.manifestPath ? loadManifest(opts.manifestPath) : undefined);
      if (!agent) throw new Error("agent manifest path (or --agent <slug>) required");
      runId = (await client.runs.create({ agent, input: opts.input, threadId: opts.threadId })).id;
      io.err(`run ${runId}\n`);
    }

    for await (const ev of client.runs.stream(runId)) {
      if (ev.type === "step_completed") {
        if (ev.step.type === "llm_call") {
          const out = ev.step.output as { text?: string } | null;
          if (out?.text) io.out(`${out.text}\n`);
        } else {
          const input = ev.step.input as { name: string };
          const out = ev.step.output as { decision: { action: string }; result: { text: string } };
          io.out(`[${ev.step.type === "tool_call" ? "tool" : ev.step.type} ${input.name}] ${out.decision.action}: ${out.result.text}\n`);
        }
      } else if (ev.type === "approval_requested") {
        io.err(`approval required for ${ev.approval.toolName} — run: aktoris approve ${ev.approval.id}\n`);
      } else if (ev.type === "run_failed") {
        io.err(`run failed: ${ev.run.error ?? "unknown error"}\n`);
        return 1;
      } else if (ev.type === "run_completed") {
        return 0;
      }
    }
    io.err("stream ended before the run finished\n");
    return 1;
  } catch (err) {
    io.err(`${describeError(err)}\n`);
    return 1;
  }
}

/** Registers an agent manifest on the server so other agents (and schedules) can reference it by slug. */
export async function registerCommand(opts: { manifestPath: string; server: string; io: Io }): Promise<number> {
  try {
    const reg = await new AktorisClient({ baseUrl: opts.server }).agents.register(loadManifest(opts.manifestPath));
    opts.io.out(`registered ${reg.slug}@${reg.version}\n`);
    return 0;
  } catch (err) {
    opts.io.err(`${describeError(err)}\n`);
    return 1;
  }
}
