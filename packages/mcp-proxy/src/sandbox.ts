import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type SandboxLanguage = "python" | "node" | "sh";

export interface ExecRequest {
  language: SandboxLanguage;
  code: string;
  timeoutMs?: number;
}

export interface ExecResult {
  /** null when the process was killed (timeout). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Output exceeded the cap and was cut. */
  truncated: boolean;
}

/** Runs untrusted, model-written code. Implementations decide how much isolation they actually provide. */
export interface SandboxDriver {
  readonly name: string;
  exec(req: ExecRequest): Promise<ExecResult>;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes: number;
}
/** Process runner, injectable so drivers are testable without Docker or a real interpreter. */
export type Spawner = (command: string, args: string[], opts: SpawnOptions) => Promise<ExecResult>;

export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

export const nodeSpawner: Spawner = (command, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const take = (which: "out" | "err") => (chunk: Buffer) => {
      const room = opts.maxOutputBytes - bytes;
      if (room <= 0) {
        truncated = true;
        return;
      }
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (chunk.length > room) truncated = true;
      bytes += piece.length;
      if (which === "out") stdout += piece.toString("utf8");
      else stderr += piece.toString("utf8");
    };
    child.stdout.on("data", take("out"));
    child.stderr.on("data", take("err"));
    const done = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut, truncated });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.on("error", (err) => {
      stderr += `failed to start: ${err.message}`;
      done(127);
    });
    child.on("close", (code) => done(code));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.stdin ?? "");
  });

function clampTimeout(ms: number | undefined): number {
  return Math.min(Math.max(ms ?? DEFAULT_TIMEOUT_MS, 100), MAX_TIMEOUT_MS);
}

export interface DockerSandboxOptions {
  /** Image per language. Defaults to small official images. Pin by digest in production. */
  images?: Partial<Record<SandboxLanguage, string>>;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  dockerBin?: string;
  maxOutputBytes?: number;
  spawner?: Spawner;
}

const DEFAULT_IMAGES: Record<SandboxLanguage, string> = {
  python: "python:3.12-alpine",
  node: "node:22-alpine",
  sh: "alpine:3.20",
};
const INTERPRETER: Record<SandboxLanguage, string[]> = {
  python: ["python", "-"],
  node: ["node", "-"],
  sh: ["sh", "-s"],
};

/**
 * Runs each snippet in a throwaway container: no network, no host mounts, no inherited environment (so no
 * credentials), read-only root, all capabilities dropped, non-root, CPU/memory/pid limits. The code travels on
 * stdin, never on the command line.
 */
export class DockerSandboxDriver implements SandboxDriver {
  readonly name = "docker";
  private readonly spawner: Spawner;
  private readonly bin: string;
  constructor(private readonly opts: DockerSandboxOptions = {}) {
    this.spawner = opts.spawner ?? nodeSpawner;
    this.bin = opts.dockerBin ?? "docker";
  }

  /** The exact `docker run` argv for a request. Exposed for tests and audits of the isolation flags. */
  buildArgs(req: ExecRequest, containerName: string): string[] {
    const image = this.opts.images?.[req.language] ?? DEFAULT_IMAGES[req.language];
    return [
      "run", "--rm", "-i",
      "--name", containerName,
      "--network", "none",
      "--memory", this.opts.memory ?? "256m",
      "--memory-swap", this.opts.memory ?? "256m",
      "--cpus", this.opts.cpus ?? "1",
      "--pids-limit", String(this.opts.pidsLimit ?? 128),
      "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,size=64m",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--user", "65534:65534",
      "--workdir", "/tmp",
      image,
      ...INTERPRETER[req.language],
    ];
  }

  async exec(req: ExecRequest): Promise<ExecResult> {
    const timeoutMs = clampTimeout(req.timeoutMs);
    const name = `aktoris-sbx-${randomUUID()}`;
    const result = await this.spawner(this.bin, this.buildArgs(req, name), {
      // The docker CLI itself gets only what it needs to find the daemon; nothing from the agent's environment.
      env: dockerClientEnv(),
      stdin: req.code,
      timeoutMs,
      maxOutputBytes: this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    });
    if (result.timedOut) {
      // Killing the CLI does not stop the container: do it explicitly.
      await this.spawner(this.bin, ["kill", name], { env: dockerClientEnv(), timeoutMs: 10_000, maxOutputBytes: 4096 }).catch(() => undefined);
    }
    return result;
  }
}

function dockerClientEnv(): Record<string, string> {
  const keep = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"];
  return Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
}

const LOCAL_COMMAND: Record<SandboxLanguage, [string, string[]]> = {
  python: ["python3", ["-"]],
  node: [process.execPath, ["-"]],
  sh: ["/bin/sh", ["-s"]],
};

/**
 * DEV ONLY. Runs code as a child process of the server with a scrubbed environment, a throwaway working directory,
 * a timeout and an output cap. It does NOT isolate the filesystem, network or other processes: the code runs with the
 * server's privileges. Never enable it for untrusted agents; use DockerSandboxDriver.
 */
export class LocalRestrictedDriver implements SandboxDriver {
  readonly name = "local-restricted";
  private readonly spawner: Spawner;
  constructor(private readonly opts: { spawner?: Spawner; maxOutputBytes?: number } = {}) {
    this.spawner = opts.spawner ?? nodeSpawner;
  }
  async exec(req: ExecRequest): Promise<ExecResult> {
    const dir = await mkdtemp(join(tmpdir(), "aktoris-exec-"));
    try {
      const [cmd, args] = LOCAL_COMMAND[req.language];
      return await this.spawner(cmd, args, {
        cwd: dir,
        env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, LANG: "C.UTF-8" },
        stdin: req.code,
        timeoutMs: clampTimeout(req.timeoutMs),
        maxOutputBytes: this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Renders a result for the model: exit status first, then bounded stdout/stderr. */
export function formatExecResult(r: ExecResult): { text: string; isError: boolean } {
  const head = r.timedOut ? "timed out and was killed" : `exit code ${r.exitCode}`;
  const parts = [head];
  if (r.stdout) parts.push(`stdout:\n${r.stdout}`);
  if (r.stderr) parts.push(`stderr:\n${r.stderr}`);
  if (r.truncated) parts.push("[output truncated]");
  return { text: parts.join("\n"), isError: r.timedOut || r.exitCode !== 0 };
}
