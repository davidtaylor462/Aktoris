import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { Db } from "../adapter";
import { createPgDb } from "./client";

/** Production PostgreSQL via node-postgres. `url` is a standard connection string (DATABASE_URL). */
export async function createPostgresDb(url: string, opts: { max?: number } = {}): Promise<Db> {
  const pool = new Pool({ connectionString: url, max: opts.max ?? 10 });
  try {
    return await createPgDb(drizzle(pool), () => pool.end());
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}
