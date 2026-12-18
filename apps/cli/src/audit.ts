import { AktorisClient } from "@aktoris/sdk";
import { describeError, type Io } from "./run";

/** Exit 0 if the hash chain verifies (and matches any anchor), 1 otherwise. Prints the head to anchor externally. */
export async function auditVerifyCommand(opts: { server: string; io: Io; expectedHead?: string; expectedCount?: number }): Promise<number> {
  try {
    const res = await new AktorisClient({ baseUrl: opts.server }).audit.verify({ expectedHead: opts.expectedHead, expectedCount: opts.expectedCount });
    if (res.ok) {
      opts.io.out(`audit chain OK: ${res.count} events, head ${res.head ?? "(empty)"}\n`);
      return 0;
    }
    opts.io.err(`AUDIT CHAIN BROKEN at event #${res.failure.index} (${res.failure.id}): ${res.failure.reason}\n`);
    return 1;
  } catch (e) {
    opts.io.err(`${describeError(e)}\n`);
    return 1;
  }
}
