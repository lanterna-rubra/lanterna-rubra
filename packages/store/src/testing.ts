/**
 * A PostgreSQL database for tests.
 *
 * With `LR_TEST_DATABASE_URL` set, databases are created on that server. Otherwise a private
 * PostgreSQL server is started from the binaries of the `embedded-postgres` development
 * dependency: a real server, so that locking, `SKIP LOCKED` and several connections behave as
 * they do in production. One server serves the whole test run.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pg from "pg";

import { type Db, migrate, openDatabase } from "./db.ts";

interface TestServer {
  /** Connection URL of the server's maintenance database. */
  url: string;
  stop(): Promise<void>;
}

const GLOBAL_KEY = "__lanternaRubraTestPostgres";
const globals = globalThis as unknown as Record<string, Promise<TestServer> | undefined>;

/** Runs in its own process: `<parent pid> <directory>`. */
const WATCHDOG = `
const { readFileSync, rmSync } = require("node:fs");
const [parent, directory] = process.argv.slice(-2);
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const tick = () => {
  if (alive(parent)) return void setTimeout(tick, 500);
  let pid;
  try { pid = readFileSync(directory + "/data/postmaster.pid", "utf8").split("\\n")[0]; } catch {}
  if (pid && alive(pid)) { try { process.kill(Number(pid), "SIGINT"); } catch {} return void setTimeout(tick, 200); }
  rmSync(directory, { recursive: true, force: true });
};
tick();
`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

async function startEmbedded(): Promise<TestServer> {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const directory = mkdtempSync(join(tmpdir(), "lr-postgres-"));
  const port = await freePort();
  const errors: string[] = [];
  const server = new EmbeddedPostgres({
    databaseDir: join(directory, "data"),
    user: "postgres",
    password: "postgres",
    port,
    persistent: false,
    // Durability is of no use to a database that lives for one test run. Measurements that
    // should resemble a real server ask for PostgreSQL's defaults with LR_TEST_POSTGRES_DURABLE=1.
    postgresFlags: [
      ...(process.env.LR_TEST_POSTGRES_DURABLE ? [] : ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"]),
      "-c",
      "max_connections=300",
    ],
    onLog: () => {},
    onError: (message) => void errors.push(String(message)),
  });
  try {
    await server.initialise();
    await server.start();
  } catch (error) {
    throw new Error(`The test PostgreSQL server could not be started: ${(error as Error).message}\n${errors.slice(-5).join("\n")}`, {
      cause: error,
    });
  }
  // The server must not outlive the test run, however the run ends. A watchdog process waits
  // for this process to disappear, then stops the server and removes its directory; a normal
  // exit also asks the server to stop right away.
  const pidFile = join(directory, "data", "postmaster.pid");
  const postmaster = () => {
    try {
      return Number(readFileSync(pidFile, "utf8").split("\n")[0]);
    } catch {
      return undefined;
    }
  };
  const watchdog = Bun.spawn([process.execPath, "-e", WATCHDOG, String(process.pid), directory], {
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env, BUN_BE_BUN: "1" },
  });
  watchdog.unref();
  process.once("exit", () => {
    const pid = postmaster();
    if (pid) {
      try {
        // SIGINT is PostgreSQL's "fast shutdown": disconnect clients and stop.
        process.kill(pid, "SIGINT");
      } catch {
        // Already gone.
      }
    }
  });
  const stop = async () => {
    await server.stop().catch(() => {});
  };
  return { url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`, stop };
}

/** The server every test database lives on. Started on first use. */
export function testServer(): Promise<TestServer> {
  const external = process.env.LR_TEST_DATABASE_URL;
  globals[GLOBAL_KEY] ??= external ? Promise.resolve({ url: external, stop: async () => {} }) : startEmbedded();
  return globals[GLOBAL_KEY] as Promise<TestServer>;
}

export interface TestDatabase {
  url: string;
  db: Db;
  /** Cut every connection to the database, as a network failure or a database restart would. Returns how many were cut. */
  terminateConnections(): Promise<number>;
  /** Close the pool and drop the database. */
  close(): Promise<void>;
}

let sequence = 0;

/** A fresh, empty database with the current schema. */
export async function testDatabase(options: { migrate?: boolean; poolSize?: number } = {}): Promise<TestDatabase> {
  const server = await testServer();
  const name = `lr_test_${process.pid}_${Date.now().toString(36)}_${sequence++}`;
  const admin = new pg.Client({ connectionString: server.url });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(server.url);
  url.pathname = `/${name}`;
  const db = openDatabase({ url: url.href, poolSize: options.poolSize ?? 10, applicationName: "lanterna-rubra-test" });
  if (options.migrate !== false) await migrate(db);
  return {
    url: url.href,
    db,
    async terminateConnections() {
      const killer = new pg.Client({ connectionString: server.url });
      await killer.connect();
      try {
        const result = await killer.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [name]);
        return result.rowCount ?? 0;
      } finally {
        await killer.end();
      }
    },
    async close() {
      await db.destroy();
      const cleaner = new pg.Client({ connectionString: server.url });
      await cleaner.connect();
      try {
        await cleaner.query(`drop database if exists ${name} with (force)`);
      } finally {
        await cleaner.end();
      }
    },
  };
}
