import { secretMask } from "@lanterna-rubra/core";
import { storedConfigurationOrNone } from "@lanterna-rubra/declarative";
import { lastReadCatalogVersionId, migrate, openDatabase, pendingMigrations, poolStats } from "@lanterna-rubra/store";

import { followAccess } from "./api/access.ts";
import { type ApiToken, createApp } from "./api/app.ts";
import type { SignInSettings } from "./api/auth.ts";
import { openApiDocument } from "./api/openapi.ts";
import { embeddedUi } from "./api/ui-embedded.ts";
import type { ProviderKit } from "./deps.ts";
import { closeToOthers } from "./evaluation/confine.ts";
import { Worker, type WorkerOptions } from "./evaluation/worker.ts";
import { collectInstallation } from "./installation-metrics.ts";
import { createLogger, type Logger } from "./log.ts";
import { movedWarnings } from "./moved.ts";
import { Remediator, type RemediatorOptions } from "./remediation/remediator.ts";
import { backfillHistory } from "./run/backfill.ts";
import { httpBroker, localBroker, Pacer } from "./run/broker.ts";
import { Scheduler, type SchedulerOptions } from "./run/scheduler.ts";
import { readSettings, type Role, ROLES, type ServerSettings, SettingsError } from "./settings.ts";
import { createTelemetry, serveMetrics, type Telemetry } from "./telemetry/index.ts";
import { ENGINE_VERSION } from "./version.ts";
import { controlSourceFor, providerObserver, rateLimitReporter, readKit, signInProvidersFor, writeKit } from "./wiring.ts";

export interface RunningServer {
  /** Where the process listens, e.g. `http://127.0.0.1:8080`. */
  url: string;
  /** Where its metrics are served, when they are: `http://127.0.0.1:9464/metrics`. */
  metricsUrl?: string;
  telemetry: Telemetry;
  scheduler?: Scheduler;
  worker?: Worker;
  remediator?: Remediator;
  /** Finish what is in flight and release everything. */
  stop(): Promise<void>;
}

export interface StartOptions {
  log?: Logger;
  scheduler?: SchedulerOptions;
  worker?: Partial<WorkerOptions>;
  remediator?: RemediatorOptions;
  /** Measure and trace with this, instead of what the settings ask for. For tests. */
  telemetry?: Telemetry;
}

/** Start the components of a role in this process. */
export async function startServer(settings: ServerSettings, options: StartOptions = {}): Promise<RunningServer> {
  const log =
    options.log ??
    createLogger({ level: settings.logLevel, fields: { role: settings.role }, mask: secretMask(Object.values(settings.recipeSecrets)) });
  const schedules = settings.role === "scheduler" || settings.role === "all";
  const works = settings.role === "worker" || settings.role === "all";
  const serves = settings.role === "api" || settings.role === "all";
  const remediates = settings.role === "remediator" || settings.role === "all";
  // A pool sized for what the role does: a worker slot holds one connection at a time.
  const db = openDatabase({
    url: settings.databaseUrl,
    poolSize: (works ? settings.workerConcurrency + 2 : 0) + (schedules ? 4 : 0) + (serves ? 8 : 0) + (remediates ? 3 : 0),
    applicationName: `lanterna-rubra-${settings.role}`,
  });
  const closers: Array<() => Promise<void>> = [() => db.destroy()];
  // Off unless asked for: without a port nothing is counted, without a collector nothing is traced.
  const telemetry =
    options.telemetry ??
    createTelemetry({
      metrics: settings.metricsPort !== undefined,
      ...(settings.tracing ? { tracing: settings.tracing } : {}),
      role: settings.role,
      version: ENGINE_VERSION,
      ...(works ? { isolation: settings.isolation } : {}),
      mask: secretMask(Object.values(settings.recipeSecrets)),
      onExportFailure: (message) => log.warn("spans could not be exported; they are dropped", { error: message }),
    });
  // Stopped after every component: what they did while they stopped is still sent.
  closers.push(() => telemetry.stop());
  telemetry.registry.onCollect(() => {
    const pool = poolStats(db);
    if (!pool) return;
    telemetry.metrics.databaseConnections.set({ state: "in_use" }, pool.inUse);
    telemetry.metrics.databaseConnections.set({ state: "idle" }, pool.idle);
    telemetry.metrics.databaseConnections.set({ state: "waiting" }, pool.waiting);
  });
  const close = async () => {
    for (const closer of closers.reverse()) await closer().catch(() => {});
  };

  try {
    if (settings.role === "all") {
      // One process, one database: bring the schema up to date instead of asking for a second step.
      const { applied } = await migrate(db);
      if (applied.length > 0) log.info("database migrated", { applied });
      // And, once, the history of an installation from before scores and findings — before
      // anything is served or run, so that no run starts on half of it.
      await backfillHistory(db, { log });
    } else {
      const pending = await pendingMigrations(db);
      if (pending.length > 0)
        throw new SettingsError([
          `The database schema is behind this version (${pending.join(", ")}). Run "lanterna-rubra migrate" first.`,
        ]);
    }

    // A setting that has moved into the control repo, still given here: said once, with where it is now.
    if (settings.moved.length > 0) {
      const last = await lastReadCatalogVersionId(db);
      const stored =
        last === undefined ? undefined : await db.selectFrom("catalog_version").select("config").where("id", "=", last).executeTakeFirst();
      for (const message of movedWarnings(settings.moved, storedConfigurationOrNone(stored?.config))) log.warn(message);
    }

    // Provider credentials exist only where a scheduler runs.
    const kit: ProviderKit = readKit(settings, schedules, { onRateLimit: rateLimitReporter(db), observe: providerObserver(telemetry) });
    const core = { db, log, workDir: settings.workDir, telemetry };
    const pacer = new Pacer(settings.providerPointsPerMinute);

    let scheduler: Scheduler | undefined;
    if (schedules) {
      scheduler = new Scheduler(
        { ...core, kit, control: controlSourceFor(settings, undefined, providerObserver(telemetry)) },
        options.scheduler,
      );
      const started = scheduler;
      closers.push(() => started.stop());
      // What is a fact of the installation is served by the scheduler that leads, and by no other process.
      collectInstallation(telemetry, db, () => started.leading);
    }

    // The one component that writes to the provider, with credentials nothing else is handed:
    // its own kit, so that a scheduler in the same process cannot reach for them by mistake.
    let remediator: Remediator | undefined;
    if (remediates) {
      const writes = writeKit(settings, { onRateLimit: rateLimitReporter(db), observe: providerObserver(telemetry) });
      remediator = new Remediator(
        { ...core, kit: writes },
        { pace: { perMinute: settings.writeRequestsPerMinute, perHour: settings.writeRequestsPerHour }, ...options.remediator },
      );
      const started = remediator;
      closers.push(() => started.stop());
    }

    let worker: Worker | undefined;
    if (works) {
      const broker =
        settings.role === "all" ? localBroker(db, kit, pacer) : httpBroker(settings.brokerUrl as string, settings.internalToken as string);
      worker = new Worker(
        { ...core, kit, broker },
        {
          concurrency: settings.workerConcurrency,
          isolation: settings.isolation,
          secrets: settings.recipeSecrets,
          stopMs: settings.workerStopSeconds * 1000,
          ...options.worker,
        },
      );
      // Refuses to start when the configured isolation level cannot be had.
      await worker.start();
      const started = worker;
      closers.push(() => started.stop());
    }

    const tokens: ApiToken[] = settings.apiTokens;
    // Who signs in, for how long, and whether badges are served follow the control repo, with no
    // restart. What the process was started with holds for a field the file does not have.
    const access = followAccess(db, {
      users: settings.signInUsers,
      organizationMembers: settings.signInOrganizationMembers,
      idleMinutes: settings.sessionIdleMinutes,
      maxHours: settings.sessionMaxHours,
      badges: settings.badges,
    });
    const signIn: SignInSettings = {
      providers: signInProvidersFor(settings),
      ...(settings.publicUrl === undefined ? {} : { publicUrl: settings.publicUrl }),
      access,
    };
    const app = createApp({
      db,
      log,
      telemetry,
      ...(serves ? { api: { tokens, signIn, badges: async () => (await access()).badges }, ui: embeddedUi } : {}),
      ...(schedules && settings.role !== "all" && settings.internalToken !== undefined
        ? { broker: { kit, internalToken: settings.internalToken, pacer } }
        : {}),
    });
    const http = app.serve({ hostname: settings.host, port: settings.port });
    closers.push(async () => void (await http.stop(true)));
    let metricsUrl: string | undefined;
    if (settings.metricsPort !== undefined) {
      const metrics = serveMetrics(telemetry, { hostname: settings.host, port: settings.metricsPort }, (error) =>
        log.warn("a part of the metrics page could not be read", { error: error.message }),
      );
      closers.push(async () => void (await metrics.stop(true)));
      metricsUrl = `http://${settings.host === "0.0.0.0" ? "127.0.0.1" : settings.host}:${metrics.port}/metrics`;
    }

    scheduler?.start();
    remediator?.start();
    const url = `http://${settings.host === "0.0.0.0" ? "127.0.0.1" : settings.host}:${http.port}`;
    if (serves && embeddedUi["index.html"] === undefined) {
      log.warn("this build carries no web UI; the API is served without it (bun run build:ui, then start again)");
    }
    if (settings.extraCertificates !== undefined) {
      log.info("certificate authorities of your own are trusted, besides the public ones", {
        file: settings.extraCertificates.file,
        certificates: settings.extraCertificates.count,
      });
    }
    log.info("server started", {
      version: ENGINE_VERSION,
      url,
      isolation: works ? settings.isolation : undefined,
      metrics: metricsUrl,
      traces: settings.tracing?.endpoint,
    });
    return {
      url,
      ...(metricsUrl === undefined ? {} : { metricsUrl }),
      telemetry,
      ...(scheduler ? { scheduler } : {}),
      ...(worker ? { worker } : {}),
      ...(remediator ? { remediator } : {}),
      stop: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const USAGE = `lanterna-rubra ${ENGINE_VERSION}

Usage: lanterna-rubra <role>

Roles:
  all         API, scheduler, worker and remediator in one process; migrates the database at start-up
  api         the REST API
  scheduler   starts runs and drives them; issues repository tokens to workers
  worker      evaluates repositories and generates fixes
  remediator  opens pull requests and follows them; the only role that writes to the provider
  migrate     bring the database schema up to date, then exit

Other commands:
  openapi     print the OpenAPI document of the API
  healthcheck exit 0 when the server on this machine (LR_PORT) is ready; for container health checks
  version     print the version

Configuration is read from the environment (LR_DATABASE_URL, LR_CONTROL_REPO, ...) and from
lanterna-rubra.yml in the control repo. See docs/configuration.md.
`;

/** Write to a stream and wait until it is flushed: the process exits right after, and a pipe must not be cut short. */
function print(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve) => stream.write(text, () => resolve()));
}

/** The command line of the server executable. Resolves with the exit code when the process should end. */
export async function main(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    await print(process.stdout, USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    await print(process.stdout, `${ENGINE_VERSION}\n`);
    return 0;
  }
  if (command === "healthcheck") {
    // For container health checks: is the server in this container ready?
    try {
      const response = await fetch(`http://127.0.0.1:${env.LR_PORT?.trim() || "8080"}/readyz`, { signal: AbortSignal.timeout(5_000) });
      return response.ok ? 0 : 1;
    } catch {
      return 1;
    }
  }
  if (command === "openapi") {
    await print(process.stdout, `${JSON.stringify(openApiDocument(), null, 2)}\n`);
    return 0;
  }
  if (!ROLES.includes(command as Role)) {
    await print(process.stderr, `lanterna-rubra: unknown role "${command}"\n\n${USAGE}`);
    return 2;
  }

  let settings: ServerSettings;
  try {
    settings = readSettings(command as Role, env);
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    await print(
      process.stderr,
      `lanterna-rubra: the configuration is not valid\n${error.problems.map((problem) => `  ${problem}`).join("\n")}\n`,
    );
    return 2;
  }
  const log = createLogger({
    level: settings.logLevel,
    fields: { role: settings.role },
    mask: secretMask(Object.values(settings.recipeSecrets)),
  });

  // What this process holds — the database address, a provider key, the secrets for recipes —
  // is in its environment and its memory. Recipe code runs as the same user: from here on no
  // other process of that user can read either.
  const closed = closeToOthers();
  if (closed.done) log.debug("this process is closed to the other processes of its user", { how: closed.detail });
  else if (process.platform === "linux")
    log.warn("this process could not be closed to the other processes of its user: they can read its environment", { why: closed.detail });

  if (settings.role === "migrate") {
    const db = openDatabase({ url: settings.databaseUrl, poolSize: 3, applicationName: "lanterna-rubra-migrate" });
    try {
      const { applied } = await migrate(db);
      log.info(applied.length > 0 ? "database migrated" : "database is up to date", { applied });
      // What a migration cannot do in one statement: the history of an installation that ran
      // before scores and findings existed. Done once; taken up where it stopped if interrupted.
      await backfillHistory(db, { log });
      return 0;
    } catch (error) {
      log.error("migration failed", { error: (error as Error).message });
      return 1;
    } finally {
      await db.destroy();
    }
  }

  let server: RunningServer;
  try {
    server = await startServer(settings, { log });
  } catch (error) {
    if (error instanceof SettingsError) await print(process.stderr, `lanterna-rubra: ${error.problems.join("\n")}\n`);
    log.error("the server could not start", { error: (error as Error).message });
    return 1;
  }
  return new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = (signal: string) => {
      if (stopping) return;
      stopping = true;
      log.info("shutting down", { signal });
      void server.stop().then(() => resolve(0));
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  });
}
