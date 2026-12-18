import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { AgentSpec, RunEvent } from "@aktoris/core";

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

export interface RunOptions {
  manifestPath?: string;
  resumeId?: string;
  input?: string;
  server: string;
  io: Io;
}

export function loadManifest(path: string): AgentSpec {
  const text = readFileSync(path, "utf8");
  const raw: unknown = extname(path) === ".json" ? JSON.parse(text) : parseYaml(text);
  return AgentSpec.parse(raw);
}

/** Parses an SSE byte stream into RunEvents. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<RunEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = chunk.split("\n").find((l) => l.startsWith("data: "));
      if (data) yield RunEvent.parse(JSON.parse(data.slice(6)));
    }
  }
}

function describeError(err: unknown): string {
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
  const base = opts.server.replace(/\/+$/, "");
  try {
    let runId = opts.resumeId;
    if (!runId) {
      if (!opts.manifestPath) throw new Error("agent manifest path required");
      if (opts.input === undefined) throw new Error("--input is required");
      const agent = loadManifest(opts.manifestPath);
      const res = await fetch(`${base}/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent, input: opts.input }),
      }).catch((e: unknown) => {
        throw new Error(`cannot connect to server at ${base}: ${describeError(e)}`);
      });
      if (!res.ok) throw new Error(`server rejected run (HTTP ${res.status}): ${await res.text()}`);
      runId = ((await res.json()) as { id: string }).id;
      io.err(`run ${runId}\n`);
    }

    const stream = await fetch(`${base}/v1/runs/${runId}/stream`).catch((e: unknown) => {
      throw new Error(`cannot connect to server at ${base}: ${describeError(e)}`);
    });
    if (!stream.ok || !stream.body) throw new Error(`stream failed (HTTP ${stream.status})`);

    for await (const ev of readEvents(stream.body)) {
      if (ev.type === "step_completed") {
        if (ev.step.type === "tool_call") {
          const input = ev.step.input as { name: string };
          const out = ev.step.output as { decision: { action: string }; result: { text: string } };
          io.out(`[tool ${input.name}] ${out.decision.action}: ${out.result.text}\n`);
        } else {
          const out = ev.step.output as { text?: string } | null;
          if (out?.text) io.out(`${out.text}\n`);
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
