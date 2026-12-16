/**
 * Support for tests of the server: a provider kit over in-memory providers, and an installation
 * — database, scheduler, workers — that runs in the test process.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { MemoryProvider, SandboxProcess, ScmProvider } from "@lanterna-rubra/core";
import { createRun, type Db, getRun, type RunKind, type RunRow } from "@lanterna-rubra/store";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { localBroker } from "./broker.ts";
import { directoryControlSource } from "./control.ts";
import type { ControlSource, ProviderKit, TokenBroker } from "./deps.ts";
import type { IsolationLevel } from "./isolation.ts";
import { type Logger, memoryLogger } from "./log.ts";
import type { PipelineDeps } from "./pipeline.ts";
import { Scheduler, type SchedulerOptions } from "./scheduler.ts";
import { Worker, type WorkerOptions } from "./worker.ts";

/** A kit in which every connection is served by a provider object held by the test. */
export function providerKit(providers: Record<string, ScmProvider>): ProviderKit {
  const find = (id: string) => {
    const provider = providers[id];
    if (!provider) throw new Error(`No provider is configured for connection "${id}"`);
    return provider;
  };
  return {
    provider: (connection) => find(connection.id),
    fetchContent: (connection, request) => {
      const options: Parameters<MemoryProvider["materialize"]>[2] = { token: request.token };
      if (request.limits !== undefined) options.limits = request.limits;
      return find(connection.id).materialize({ fullName: request.fullName, sha: request.sha }, request.directory, options);
    },
  };
}

/** Write a control repo into a new temporary directory. */
export async function writeControlRepo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lr-control-"));
  await updateControlRepo(root, files);
  return root;
}

export async function updateControlRepo(root: string, files: Record<string, string | null>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    if (content === null) {
      await rm(target, { force: true });
    } else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  }
}

export function configYaml(extra = ""): string {
  return `apiVersion: lanterna-rubra/v1\nkind: Config\nconnections:\n  - id: main\n    provider: github\n    organization: acme\n${extra}`;
}

export interface TestInstallationOptions {
  control: ControlSource | string;
  /** The providers, or a function that builds them once the database exists. */
  kit: ProviderKit | ((db: Db) => ProviderKit);
  isolation?: IsolationLevel;
  workers?: number;
  worker?: Partial<WorkerOptions>;
  scheduler?: SchedulerOptions;
  broker?: TokenBroker;
  spawn?: () => SandboxProcess | Promise<SandboxProcess>;
}

export interface TestInstallation {
  db: Db;
  database: TestDatabase;
  deps: PipelineDeps;
  log: Logger;
  logs: Array<Record<string, unknown>>;
  scheduler: Scheduler;
  workers: Worker[];
  workDir: string;
  addWorker(options?: Partial<WorkerOptions>): Promise<Worker>;
  /** Create a run and drive it to its end. */
  run(kind?: RunKind, params?: { repositoryId?: number; recipeId?: string }): Promise<RunRow>;
  close(): Promise<void>;
}

export async function testInstallation(options: TestInstallationOptions): Promise<TestInstallation> {
  const database = await testDatabase({ poolSize: 20 });
  const workDir = await mkdtemp(join(tmpdir(), "lr-work-"));
  const { log, lines } = memoryLogger();
  const control = typeof options.control === "string" ? directoryControlSource(options.control) : options.control;
  const kit = typeof options.kit === "function" ? options.kit(database.db) : options.kit;
  const deps: PipelineDeps = { db: database.db, log, workDir, kit, control };
  const scheduler = new Scheduler(deps, { tickMs: 50, pollMs: 25, leaseMs: 5_000, ...options.scheduler });
  const workers: Worker[] = [];
  const addWorker = async (extra: Partial<WorkerOptions> = {}) => {
    const workerOptions: WorkerOptions = {
      isolation: options.isolation ?? "process",
      concurrency: 2,
      pollMs: 25,
      leaseMs: 5_000,
      ...options.worker,
      ...extra,
    };
    if (options.spawn && !workerOptions.spawn) workerOptions.spawn = options.spawn;
    const worker = new Worker({ ...deps, broker: options.broker ?? localBroker(database.db, kit) }, workerOptions);
    await worker.start();
    workers.push(worker);
    return worker;
  };
  for (let index = 0; index < (options.workers ?? 1); index++) await addWorker();
  return {
    db: database.db,
    database,
    deps,
    log,
    logs: lines,
    scheduler,
    workers,
    workDir,
    addWorker,
    async run(kind = "incremental", params = {}) {
      const created = await createRun(database.db, { kind, trigger: "api", requestedBy: "test", params });
      for (;;) {
        await scheduler.tick();
        const run = (await getRun(database.db, created.id)) as RunRow;
        if (run.status === "completed" || run.status === "failed") return run;
      }
    },
    async close() {
      await Promise.all(workers.map((worker) => worker.stop().catch(() => {})));
      await database.close();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}
