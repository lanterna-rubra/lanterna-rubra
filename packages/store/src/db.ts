import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { type MigrationResult, Migrator } from "kysely/migration";
import pg from "pg";

import { type Database, MIGRATIONS } from "./schema.ts";

// 64-bit integers arrive as strings by default. Every such column here is an identifier or a
// counter far below 2^53, so plain numbers are safe and much easier to work with.
pg.types.setTypeParser(20, Number);
// A `date` is a calendar day, not a moment: it stays the `YYYY-MM-DD` it is stored as.
pg.types.setTypeParser(1082, (value: string) => value);

export type Db = Kysely<Database>;
export type Tx = Transaction<Database>;
export type Querier = Db | Tx;

export interface OpenOptions {
  /** `postgres://user:password@host:port/database` */
  url: string;
  /** Connections in the pool. Each worker slot needs one at a time; the scheduler needs a few. */
  poolSize?: number;
  applicationName?: string;
}

/** Open a connection pool. The caller closes it with `db.destroy()`. */
export function openDatabase(options: OpenOptions): Db {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.poolSize ?? 10,
    application_name: options.applicationName ?? "lanterna-rubra",
    idleTimeoutMillis: 30_000,
  });
  // A connection that breaks must not take the process down. The pool listens for the errors of
  // idle connections and reports them here; it does not listen to one that is checked out —
  // inside a transaction, between two statements — whose error would otherwise be uncaught.
  // Whoever was using the connection learns of it from the query that fails; the pool discards
  // the connection, and the next query gets a new one.
  pool.on("error", () => {});
  pool.on("connect", (client) => {
    client.on("error", () => {});
  });
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  pools.set(db, pool);
  return db;
}

const pools = new WeakMap<Db, pg.Pool>();

/** What the pool of a database says of itself, for a process that reports it. Undefined for one opened some other way. */
export function poolStats(db: Db): { inUse: number; idle: number; waiting: number } | undefined {
  const pool = pools.get(db);
  if (!pool) return undefined;
  return { inUse: pool.totalCount - pool.idleCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

/** Apply every migration that has not been applied yet. Safe to run repeatedly and concurrently. */
export async function migrate(db: Db): Promise<{ applied: string[] }> {
  const migrator = new Migrator({ db, provider: { getMigrations: async () => MIGRATIONS } });
  const { error, results } = await migrator.migrateToLatest();
  const applied = (results ?? []).filter((result: MigrationResult) => result.status === "Success").map((result) => result.migrationName);
  if (error) throw error instanceof Error ? error : new Error(String(error));
  return { applied };
}

/** Names of migrations the database has not seen. Empty when it is up to date. */
export async function pendingMigrations(db: Db): Promise<string[]> {
  const migrator = new Migrator({ db, provider: { getMigrations: async () => MIGRATIONS } });
  try {
    return (await migrator.getMigrations()).filter((migration) => migration.executedAt === undefined).map((migration) => migration.name);
  } catch {
    return Object.keys(MIGRATIONS);
  }
}

export async function ping(db: Db): Promise<boolean> {
  try {
    await sql`select 1`.execute(db);
    return true;
  } catch {
    return false;
  }
}

/** A value for a `jsonb` column. Arrays in particular must not reach the driver as arrays. */
export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** Split a list so that no statement carries more bind parameters than PostgreSQL accepts. */
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}
