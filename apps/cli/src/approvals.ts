import type { Approval } from "@aktoris/core";
import type { Io } from "./run";

const base = (server: string) => server.replace(/\/+$/, "");

async function api(server: string, path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${base(server)}${path}`, init);
  } catch (e) {
    throw new Error(`cannot connect to server at ${base(server)}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Prints pending approvals, one per line: `<id>  <runId>  <tool>  <args-json>`. */
export async function approvalsCommand(opts: { server: string; io: Io; all?: boolean }): Promise<number> {
  try {
    const res = await api(opts.server, `/v1/approvals${opts.all ? "" : "?status=pending"}`);
    if (!res.ok) throw new Error(`server error (HTTP ${res.status})`);
    const rows = (await res.json()) as Approval[];
    if (rows.length === 0) opts.io.err("no pending approvals\n");
    for (const a of rows) {
      const status = opts.all ? `  [${a.status}]` : "";
      opts.io.out(`${a.id}  ${a.runId}  ${a.toolName}  ${JSON.stringify(a.args)}${status}\n`);
    }
    return 0;
  } catch (e) {
    opts.io.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

export async function decideCommand(opts: {
  server: string;
  id: string;
  decision: "approve" | "reject";
  by: string;
  io: Io;
}): Promise<number> {
  try {
    const res = await api(opts.server, `/v1/approvals/${encodeURIComponent(opts.id)}/${opts.decision}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decidedBy: opts.by }),
    });
    if (res.status === 404) throw new Error(`approval not found: ${opts.id}`);
    if (res.status === 409) throw new Error(`approval ${opts.id} was already decided`);
    if (!res.ok) throw new Error(`server error (HTTP ${res.status}): ${await res.text()}`);
    const a = (await res.json()) as Approval;
    opts.io.err(`${a.status}: ${a.toolName} (run ${a.runId})\n`);
    return 0;
  } catch (e) {
    opts.io.err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
