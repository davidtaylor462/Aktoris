import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSpec } from "@aktoris/core";
import { dbContract } from "./contract";
import { createSqliteDb } from "./index";

const spec: AgentSpec = {
  slug: "a",
  version: 1,
  model: { provider: "mock", model: "m" },
  systemPrompt: "hi",
  allowedTools: [],
};

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

dbContract("sqlite", async () => createSqliteDb(":memory:"));

describe("sqlite file databases", () => {
  it("persists across reopen of a file database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aktoris-db-"));
    dirs.push(dir);
    const path = join(dir, "t.db");
    const db1 = createSqliteDb(path);
    const agentId = await db1.saveAgent(spec);
    const run = await db1.createRun({ agentId, input: "persist" });
    db1.close();
    const db2 = createSqliteDb(path);
    expect((await db2.getRun(run.id))?.input).toBe("persist");
    db2.close();
  });
});
