import { AktorisClient, AktorisError } from "@aktoris/sdk";
import { describeError, type Io } from "./run";

/** Prints pending approvals, one per line: `<id>  <runId>  <tool>  <args-json>`. */
export async function approvalsCommand(opts: { server: string; io: Io; all?: boolean }): Promise<number> {
  try {
    const rows = await new AktorisClient({ baseUrl: opts.server }).approvals.list(opts.all ? undefined : "pending");
    if (rows.length === 0) opts.io.err("no pending approvals\n");
    for (const a of rows) {
      const status = opts.all ? `  [${a.status}]` : "";
      opts.io.out(`${a.id}  ${a.runId}  ${a.toolName}  ${JSON.stringify(a.args)}${status}\n`);
    }
    return 0;
  } catch (e) {
    opts.io.err(`${describeError(e)}\n`);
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
  const client = new AktorisClient({ baseUrl: opts.server });
  try {
    const a = await (opts.decision === "approve" ? client.approvals.approve(opts.id, opts.by) : client.approvals.reject(opts.id, opts.by));
    opts.io.err(`${a.status}: ${a.toolName} (run ${a.runId})\n`);
    return 0;
  } catch (e) {
    if (e instanceof AktorisError && e.status === 404) opts.io.err(`approval not found: ${opts.id}\n`);
    else if (e instanceof AktorisError && e.status === 409) opts.io.err(`approval ${opts.id} was already decided\n`);
    else opts.io.err(`${describeError(e)}\n`);
    return 1;
  }
}
