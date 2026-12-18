import { describe, expect, it } from "vitest";
import { DockerSandboxDriver, LocalRestrictedDriver, formatExecResult, nodeSpawner, type ExecResult, type Spawner } from "./sandbox";

const ok: ExecResult = { exitCode: 0, stdout: "hi\n", stderr: "", timedOut: false, truncated: false };

function recorder(result: ExecResult = ok) {
  const calls: Array<{ command: string; args: string[]; opts: Parameters<Spawner>[2] }> = [];
  const spawner: Spawner = async (command, args, opts) => (calls.push({ command, args, opts }), result);
  return { calls, spawner };
}

describe("DockerSandboxDriver", () => {
  it("runs code in a locked-down container: no network, no mounts, no caps, read-only, non-root, limited", async () => {
    const r = recorder();
    const driver = new DockerSandboxDriver({ spawner: r.spawner });
    const out = await driver.exec({ language: "python", code: "print('hi')" });
    expect(out).toEqual(ok);
    const { command, args, opts } = r.calls[0]!;
    expect(command).toBe("docker");
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(args.slice(0, 3)).toEqual(["run", "--rm", "-i"]);
    expect(flag("--network")).toBe("none");
    expect(flag("--cap-drop")).toBe("ALL");
    expect(flag("--security-opt")).toBe("no-new-privileges");
    expect(flag("--user")).toBe("65534:65534");
    expect(flag("--memory")).toBe("256m");
    expect(flag("--pids-limit")).toBe("128");
    expect(args).toContain("--read-only");
    expect(args.slice(-3)).toEqual(["python:3.12-alpine", "python", "-"]);
    // What must never be there.
    for (const banned of ["--privileged", "-v", "--volume", "--mount", "-e", "--env", "--env-file", "--network=host", "--pid", "--cap-add"]) {
      expect(args).not.toContain(banned);
    }
    // Code goes over stdin, never argv.
    expect(opts.stdin).toBe("print('hi')");
    expect(args.join(" ")).not.toContain("print('hi')");
  });

  it("does not leak the server's environment (API keys, secrets) to the docker client", async () => {
    process.env.AKTORIS_TEST_SECRET = "s3cr3t";
    try {
      const r = recorder();
      await new DockerSandboxDriver({ spawner: r.spawner }).exec({ language: "sh", code: "env" });
      expect(Object.keys(r.calls[0]!.opts.env ?? {})).not.toContain("AKTORIS_TEST_SECRET");
    } finally {
      delete process.env.AKTORIS_TEST_SECRET;
    }
  });

  it("selects images per language and honours overrides and limits", async () => {
    const r = recorder();
    const d = new DockerSandboxDriver({ spawner: r.spawner, images: { node: "node@sha256:abc" }, memory: "64m", cpus: "0.5", pidsLimit: 16 });
    await d.exec({ language: "node", code: "1" });
    await d.exec({ language: "sh", code: "true" });
    const [node, sh] = r.calls.map((c) => c.args);
    expect(node!.slice(-3)).toEqual(["node@sha256:abc", "node", "-"]);
    expect(node![node!.indexOf("--memory") + 1]).toBe("64m");
    expect(node![node!.indexOf("--cpus") + 1]).toBe("0.5");
    expect(sh!.slice(-3)).toEqual(["alpine:3.20", "sh", "-s"]);
  });

  it("clamps the timeout and kills the named container when the run times out", async () => {
    const r = recorder({ ...ok, exitCode: null, timedOut: true });
    const d = new DockerSandboxDriver({ spawner: r.spawner });
    const out = await d.exec({ language: "sh", code: "sleep 999", timeoutMs: 10_000_000 });
    expect(out.timedOut).toBe(true);
    expect(r.calls[0]!.opts.timeoutMs).toBe(120_000);
    const name = r.calls[0]!.args[r.calls[0]!.args.indexOf("--name") + 1]!;
    expect(r.calls[1]!.args).toEqual(["kill", name]);
  });

  it("uses a fresh container name per run", async () => {
    const r = recorder();
    const d = new DockerSandboxDriver({ spawner: r.spawner });
    await d.exec({ language: "sh", code: "a" });
    await d.exec({ language: "sh", code: "b" });
    const names = r.calls.map((c) => c.args[c.args.indexOf("--name") + 1]);
    expect(new Set(names).size).toBe(2);
  });
});

describe("LocalRestrictedDriver", () => {
  it("passes a scrubbed environment and a throwaway cwd to the process", async () => {
    process.env.AKTORIS_TEST_SECRET = "s3cr3t";
    try {
      const r = recorder();
      await new LocalRestrictedDriver({ spawner: r.spawner }).exec({ language: "python", code: "x" });
      const { opts } = r.calls[0]!;
      expect(Object.keys(opts.env!).sort()).toEqual(["HOME", "LANG", "PATH", "TMPDIR"]);
      expect(opts.cwd).toMatch(/aktoris-exec-/);
    } finally {
      delete process.env.AKTORIS_TEST_SECRET;
    }
  });

  it("really runs code, captures output, reports exit codes, and never sees the server's secrets", async () => {
    process.env.AKTORIS_TEST_SECRET = "s3cr3t";
    try {
      const d = new LocalRestrictedDriver();
      const okRun = await d.exec({ language: "sh", code: "echo hello; echo oops 1>&2" });
      expect(okRun).toMatchObject({ exitCode: 0, stdout: "hello\n", stderr: "oops\n", timedOut: false });
      expect((await d.exec({ language: "sh", code: "exit 3" })).exitCode).toBe(3);
      const env = await d.exec({ language: "sh", code: 'echo "[$AKTORIS_TEST_SECRET]"' });
      expect(env.stdout).toBe("[]\n");
    } finally {
      delete process.env.AKTORIS_TEST_SECRET;
    }
  });

  it("kills runaway processes at the timeout", async () => {
    const t0 = Date.now();
    const out = await new LocalRestrictedDriver().exec({ language: "sh", code: "while true; do :; done", timeoutMs: 300 });
    expect(out).toMatchObject({ timedOut: true, exitCode: null });
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe("nodeSpawner", () => {
  it("caps output and flags truncation", async () => {
    const out = await nodeSpawner("/bin/sh", ["-c", "yes aaaaaaaaaa | head -c 100000"], { timeoutMs: 5000, maxOutputBytes: 1000, env: { PATH: "/usr/bin:/bin" } });
    expect(out.stdout.length).toBe(1000);
    expect(out.truncated).toBe(true);
  });
  it("reports a missing binary as a failed start, not a crash", async () => {
    const out = await nodeSpawner("/no/such/binary", [], { timeoutMs: 1000, maxOutputBytes: 100 });
    expect(out.exitCode).toBe(127);
    expect(out.stderr).toMatch(/failed to start/);
  });
});

describe("formatExecResult", () => {
  it("marks non-zero exits and timeouts as errors and includes bounded streams", () => {
    expect(formatExecResult(ok)).toEqual({ text: "exit code 0\nstdout:\nhi\n", isError: false });
    expect(formatExecResult({ ...ok, exitCode: 2, stderr: "bad", stdout: "" })).toEqual({ text: "exit code 2\nstderr:\nbad", isError: true });
    expect(formatExecResult({ ...ok, exitCode: null, timedOut: true }).isError).toBe(true);
    expect(formatExecResult({ ...ok, truncated: true }).text).toMatch(/\[output truncated\]/);
  });
});
