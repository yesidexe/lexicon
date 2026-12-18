import path from "node:path";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

export type AppDatabase = PgDatabase<PgQueryResultHKT, typeof schema>;

declare global {
  var __lexiconDbPromise: Promise<AppDatabase> | undefined;
}

async function createDatabase(): Promise<AppDatabase> {
  const databaseUrl = process.env.DATABASE_URL?.trim();

  if (databaseUrl) {
    const [{ neon }, { drizzle }] = await Promise.all([
      import("@neondatabase/serverless"),
      import("drizzle-orm/neon-http"),
    ]);
    const client = neon(databaseUrl);
    return drizzle({ client, schema }) as unknown as AppDatabase;
  }

  const [{ PGlite }, { drizzle }] = await Promise.all([
    import("@electric-sql/pglite"),
    import("drizzle-orm/pglite"),
  ]);

  const dataDir =
    process.env.PGLITE_MEMORY === "1"
      ? undefined
      : path.join(process.cwd(), ".local-pg");
  const client = dataDir ? new PGlite(dataDir) : new PGlite();
  await client.waitReady;
  return drizzle({ client, schema }) as unknown as AppDatabase;
}

export function getDb(): Promise<AppDatabase> {
  if (!globalThis.__lexiconDbPromise) {
    globalThis.__lexiconDbPromise = createDatabase();
  }
  return globalThis.__lexiconDbPromise;
}

export function resetDbForTest(): void {
  globalThis.__lexiconDbPromise = undefined;
}
