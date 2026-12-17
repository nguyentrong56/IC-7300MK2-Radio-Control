// The database: Postgres through node-postgres when DATABASE_URL is set,
// otherwise PGlite (Postgres compiled to WebAssembly, in this process) in
// PGLITE_DIR, so development and unit tests need nothing installed. The
// schema and queries are the same for both.

import { MIGRATIONS } from "./migrations";

export interface Queryable {
  /** Runs one statement with $1, $2... parameters and returns its rows. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Runs fn in a transaction; it commits if fn resolves and rolls back if it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly kind: "postgres" | "pglite";
}

/** Opens the database named by the environment and brings its schema up to date. */
export async function openDb(env: { DATABASE_URL?: string; PGLITE_DIR?: string } = { DATABASE_URL: process.env.DATABASE_URL, PGLITE_DIR: process.env.PGLITE_DIR }): Promise<Db> {
  const db = env.DATABASE_URL ? await openPostgres(env.DATABASE_URL) : await openPglite(env.PGLITE_DIR);
  await migrate(db);
  return db;
}

export async function openPostgres(url: string): Promise<Db> {
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: url, max: 10 });
  pool.on("error", (e) => console.error("postgres:", e.message));
  await pool.query("select 1");
  return {
    kind: "postgres",
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn({ query: async <R,>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as R[] });
        await client.query("commit");
        return out;
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** dir: a folder to keep the data in; omit for a database in memory. */
export async function openPglite(dir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dir) (await import("node:fs")).mkdirSync(dir, { recursive: true });
  const pg = dir ? await PGlite.create(dir) : await PGlite.create();
  return {
    kind: "pglite",
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pg.query<T>(sql, params)).rows;
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      return pg.transaction((t) => fn({ query: async <R,>(sql: string, params: unknown[] = []) => (await t.query<R>(sql, params)).rows }));
    },
    close: () => pg.close(),
  };
}

/** Applies the migrations this database has not seen, in order, each in its own transaction. */
export async function migrate(db: Db) {
  await db.query(`create table if not exists schema_migrations (version integer primary key, name text not null, applied_at timestamptz not null default now())`);
  const done = new Set((await db.query<{ version: number }>("select version from schema_migrations")).map((r) => Number(r.version)));
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue;
    await db.tx(async (q) => {
      // Two processes starting at once: the second waits here, then finds it done.
      if (db.kind === "postgres") await q.query("lock table schema_migrations in exclusive mode");
      const again = await q.query("select 1 from schema_migrations where version = $1", [m.version]);
      if (again.length) return;
      for (const stmt of m.up) await q.query(stmt);
      await q.query("insert into schema_migrations (version, name) values ($1, $2)", [m.version, m.name]);
    });
  }
}

/** ISO string for a timestamp column (pg and PGlite return Date). */
export function iso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
}

/** A jsonb column as a JS value (both drivers parse jsonb already; strings are tolerated). */
export function json<T>(v: unknown): T {
  return (typeof v === "string" ? JSON.parse(v) : v) as T;
}
