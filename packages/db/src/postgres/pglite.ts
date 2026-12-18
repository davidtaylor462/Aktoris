import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { Db } from "../adapter";
import { createPgDb } from "./client";

/** In-process PostgreSQL (WASM). Real Postgres semantics without a server: used for tests and zero-install demos. */
export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const client = new PGlite(dataDir);
  await client.waitReady;
  return createPgDb(drizzle(client), () => client.close());
}
