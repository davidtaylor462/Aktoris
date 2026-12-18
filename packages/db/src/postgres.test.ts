import { afterAll } from "vitest";
import type { Db } from "./adapter";
import { dbContract } from "./contract";
import { createPgliteDb } from "./postgres/pglite";

const opened: Db[] = [];
afterAll(async () => {
  await Promise.all(opened.map((d) => d.close()));
});

// Real PostgreSQL semantics (identity columns, FOR UPDATE SKIP LOCKED, advisory locks) on PGlite.
dbContract("postgres (pglite)", async () => {
  const db = await createPgliteDb();
  opened.push(db);
  return db;
});
