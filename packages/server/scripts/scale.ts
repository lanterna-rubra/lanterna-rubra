/**
 * Measure Lanterna Rubra at scale (M1 exit conditions Y4 and Y5, tasks ST5 and V7): a whole
 * installation — scheduler, workers and API server as separate processes, a real PostgreSQL —
 * in front of the fake GitHub API serving a generated estate.
 *
 *   bun run scale --repos 10000 --recipes 200
 *
 *   --repos <n>          Repositories in the estate. Default 1000.
 *   --recipes <n>        Recipes in the catalog, the standard ones included. Default 200.
 *   --workers <n>        Worker processes. Default 2.
 *   --concurrency <n>    Jobs per worker at a time. Default 4.
 *   --isolation <level>  process or sandbox. Default sandbox.
 *   --changed <share>    Share of repositories pushed to before the incremental run. Default 0.1.
 *   --nights <n>         Further nights to simulate, each with 1% of repositories pushed to. Default 0.
 *   --core-limit <n>     REST requests the fake allows per hour. Default 12500.
 *   --bin <path>         A compiled server executable. Default: the sources.
 *   --out <file>         Also write the measurements as JSON.
 *
 * Requests to the provider are not paced (LR_PROVIDER_POINTS_PER_MINUTE=0): the numbers are what
 * the engine can do, which the provider's per-minute limits then cap (docs/operations.md).
 *
 * The database is the embedded PostgreSQL of the test suite with durability left on. The numbers
 * describe the machine they were taken on, which the report names.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

process.env.LR_TEST_POSTGRES_DURABLE ??= "1";
const { FakeGitHub, generateEstate } = await import("@lanterna-rubra/provider-github/fake");
const { testDatabase } = await import("@lanterna-rubra/store/testing");
const { sql } = await import("kysely");

const { values } = parseArgs({
  options: {
    repos: { type: "string", default: "1000" },
    recipes: { type: "string", default: "200" },
    workers: { type: "string", default: "2" },
    concurrency: { type: "string", default: "4" },
    isolation: { type: "string", default: "sandbox" },
    changed: { type: "string", default: "0.1" },
    nights: { type: "string", default: "0" },
    "core-limit": { type: "string", default: "12500" },
    bin: { type: "string" },
    out: { type: "string" },
  },
});
const REPOS = Number(values.repos);
const RECIPES = Number(values.recipes);
const WORKERS = Number(values.workers);
const CONCURRENCY = Number(values.concurrency);
const NIGHTS = Number(values.nights);
const CHANGED = Number(values.changed);
const command = values.bin ? [resolve(values.bin)] : [process.execPath, join(import.meta.dir, "../src/bin.ts")];
const API_TOKEN = "scale-token-0123456789abcdef";
const INTERNAL_TOKEN = "scale-internal-0123456789abcdef";
const STANDARD = 14;

/** A catalog of the requested size: declarative recipes of every kind, and some code. */
function generatedRecipes(count: number): Record<string, string> {
  const files: Record<string, string> = {};
  const yaml = (id: string, spec: string, extra = "") =>
    `apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata:\n  id: ${id}\n  version: 1.0.0\n  title: Generated ${id}\n  description: Generated for the scale measurement.\n  severity: low\n${extra}spec:\n${spec}`;
  const paths = [
    "README.md",
    "LICENSE",
    ".gitignore",
    ".github/workflows/ci.yml",
    "CODEOWNERS",
    "package.json",
    "src/main.ts",
    "docs/index.md",
    "Makefile",
    "Dockerfile",
  ];
  for (let index = 0; index < count; index++) {
    const id = `gen-${String(index).padStart(3, "0")}`;
    const path = paths[index % paths.length] as string;
    switch (index % 10) {
      case 0:
      case 1:
      case 2:
        files[`recipes/${id}.yml`] = yaml(id, `  check:\n    fileExists: "${path}"\n`);
        break;
      case 3:
        files[`recipes/${id}.yml`] = yaml(id, `  check:\n    fileAbsent: "vendor-${index}/**"\n`);
        break;
      case 4:
        files[`recipes/${id}.yml`] = yaml(
          id,
          `  appliesTo:\n    fileExists: package.json\n  check:\n    jsonPath: { file: package.json, path: license, equals: MIT }\n`,
        );
        break;
      case 5:
        files[`recipes/${id}.yml`] = yaml(
          id,
          `  check:\n    fileMatches: { path: src/main.ts, pattern: "export const service = \\\\d*${index % 7};" }\n`,
        );
        break;
      case 6:
        files[`recipes/${id}.yml`] = yaml(
          id,
          `  check:\n    setting: { path: defaultBranch.name, equals: ${index % 20 === 6 ? "main" : "trunk"} }\n`,
        );
        break;
      case 7:
        files[`recipes/${id}.yml`] = yaml(id, `  check:\n    setting: { path: visibility, equals: private }\n`);
        break;
      case 8:
        files[`recipes/${id}.ts`] = `export default {
  id: "${id}", version: "1.0.0", title: "Generated ${id}", description: "Counts lines.", severity: "low", inputs: ["content"],
  async check(ctx) {
    let lines = 0;
    for (const file of await ctx.files.glob("src/**/*.ts")) lines += (await ctx.files.read(file)).split("\\n").length;
    return lines < ${50 + index} ? { status: "pass" } : { status: "fail", message: lines + " lines" };
  },
};
`;
        break;
      default:
        files[`recipes/${id}.ts`] = `export default {
  id: "${id}", version: "1.0.0", title: "Generated ${id}", description: "Owners are members.", severity: "low", inputs: ["content", "org"],
  appliesTo: { fileExists: "CODEOWNERS" },
  dependsOn: ["codeowners-exists"],
  async check(ctx) {
    const owners = [...(await ctx.files.read("CODEOWNERS")).matchAll(/@([a-z0-9-]+)/g)].map((match) => match[1]);
    for (const owner of owners) if (!(await ctx.org.exists(owner))) return { status: "fail", message: owner + " is not a member" };
    return { status: "pass" };
  },
};
`;
    }
  }
  return files;
}

interface Child {
  process: ReturnType<typeof Bun.spawn>;
  url: Promise<string>;
  errors: string[];
}
const children: Child[] = [];
function start(role: string, env: Record<string, string>): Child {
  const child = Bun.spawn([...command, role], { env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
  let resolveUrl: (url: string) => void = () => {};
  const url = new Promise<string>((done) => {
    resolveUrl = done;
  });
  const errors: string[] = [];
  void (async () => {
    let buffer = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const entry = JSON.parse(line);
          if (entry.message === "server started") resolveUrl(entry.url);
          if (entry.level === "error") errors.push(line);
        } catch {
          errors.push(line);
        }
      }
    }
  })();
  void (async () => {
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) errors.push(chunk);
  })();
  const handle = { process: child, url, errors };
  children.push(handle);
  return handle;
}

const started = Date.now();
const note = (text: string) => console.error(`[${String(Math.round((Date.now() - started) / 1000)).padStart(5)}s] ${text}`);

const fake = new FakeGitHub({
  owner: "acme",
  rateLimit: { core: Number(values["core-limit"]), graphql: 5000 },
  rateWindowMs: 3_600_000,
}).start();
generateEstate(fake, REPOS);
const control = await mkdtemp(join(tmpdir(), "lr-scale-control-"));
const workDir = await mkdtemp(join(tmpdir(), "lr-scale-work-"));
await Bun.write(
  join(control, "lanterna-rubra.yml"),
  "apiVersion: lanterna-rubra/v1\nkind: Config\nconnections:\n  - id: main\n    provider: github\n    organization: acme\n",
);
for (const [path, text] of Object.entries(generatedRecipes(Math.max(0, RECIPES - STANDARD)))) await Bun.write(join(control, path), text);
const database = await testDatabase({ migrate: false, poolSize: 3 });
const pgSetting = async (name: string) => ((await sql.raw(`show ${name}`).execute(database.db)).rows[0] as Record<string, string>)[name];

// The API's responses are read as they come.
type Json = any;
const measurements: Json = {
  takenAt: new Date().toISOString(),
  machine: { cpu: cpus()[0]?.model, cores: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), os: `${platform()} ${release()}` },
  deployment: {
    workers: WORKERS,
    concurrencyPerWorker: CONCURRENCY,
    isolation: values.isolation,
    server: values.bin ? "compiled executable" : "sources",
    restLimitPerHour: Number(values["core-limit"]),
  },
  estate: { repositories: REPOS, recipes: RECIPES },
  runs: [] as Json[],
  storage: [] as Json[],
};

let exitCode = 0;
try {
  const base = { LR_DATABASE_URL: database.url, LR_HOST: "127.0.0.1", LR_PORT: "0", LR_WORK_DIR: workDir };
  const migration = start("migrate", base);
  if ((await migration.process.exited) !== 0) throw new Error(`migrate failed: ${migration.errors.join("\n")}`);
  measurements.postgres = {
    version: await pgSetting("server_version"),
    sharedBuffers: await pgSetting("shared_buffers"),
    fsync: await pgSetting("fsync"),
    synchronousCommit: await pgSetting("synchronous_commit"),
  };

  const scheduler = start("scheduler", {
    ...base,
    LR_CONTROL_REPO: control,
    LR_GITHUB_TOKEN: "fake-personal-token",
    LR_GITHUB_API_URL: fake.url,
    LR_INTERNAL_TOKEN: INTERNAL_TOKEN,
    LR_PROVIDER_POINTS_PER_MINUTE: "0",
  });
  const schedulerUrl = await scheduler.url;
  for (let index = 0; index < WORKERS; index++) {
    start("worker", {
      ...base,
      LR_BROKER_URL: schedulerUrl,
      LR_INTERNAL_TOKEN: INTERNAL_TOKEN,
      LR_GITHUB_API_URL: fake.url,
      LR_WORKER_CONCURRENCY: String(CONCURRENCY),
      LR_ISOLATION: values.isolation as string,
    });
  }
  const apiUrl = await start("api", { ...base, LR_API_TOKENS: `scale:${API_TOKEN}` }).url;
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${apiUrl}/api/v1${path}`, {
      ...init,
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
    });
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as Json;
  };

  /** p50 and p95 of a common API query, asked while a run is in progress. */
  const latencies: number[] = [];
  const probe = async () => {
    const before = performance.now();
    await api("/repositories?limit=100");
    latencies.push(performance.now() - before);
  };
  const quantile = (list: number[], q: number) =>
    [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))] ?? 0;

  const storage = async (label: string) => {
    const tables = (
      await sql<{
        name: string;
        bytes: number;
        rows: number;
      }>`select relname as name, pg_total_relation_size(oid)::float8 as bytes, reltuples::float8 as rows from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace order by 2 desc`.execute(
        database.db,
      )
    ).rows;
    const total = tables.reduce((sum, table) => sum + table.bytes, 0);
    measurements.storage.push({
      label,
      totalMb: Math.round(total / 2 ** 20),
      tables: Object.fromEntries(
        tables.filter((table) => table.bytes > 2 ** 20).map((table) => [table.name, Math.round(table.bytes / 2 ** 20)]),
      ),
    });
    note(`storage after ${label}: ${Math.round(total / 2 ** 20)} MB`);
  };

  const finish = async (label: string, id: number | undefined) => {
    const requestsBefore = { ...fake.requests };
    latencies.length = 0;
    let run: Json;
    for (;;) {
      await new Promise((done) => setTimeout(done, 1_000));
      await probe();
      if (id === undefined) {
        const status = await api("/status");
        if (status.currentRun !== null || status.lastFinishedRun === null) continue;
        run = status.lastFinishedRun;
      } else {
        run = await api(`/runs/${id}`);
        if (run.status === "pending" || run.status === "running") continue;
      }
      break;
    }
    const failures = children.flatMap((child) => child.errors);
    const record = {
      label,
      id: run.id,
      kind: run.kind,
      status: run.status,
      error: run.error,
      seconds: Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 100) / 10,
      stageSeconds: Object.fromEntries(
        Object.entries(run.health.durationsMs ?? {}).map(([stage, ms]) => [stage, Math.round((ms as number) / 100) / 10]),
      ),
      repositories: run.health.repositories,
      pairs: run.health.pairs,
      evaluations: run.health.evaluations,
      errors: run.health.errors,
      inconsistencies: run.health.inconsistencies,
      apiCalls: run.health.apiCalls,
      providerRequests:
        id === undefined
          ? { ...fake.requests }
          : Object.fromEntries(
              Object.entries(fake.requests)
                .map(([kind, count]): [string, number] => [kind, count - (requestsBefore[kind] ?? 0)])
                .filter(([, count]) => count !== 0),
            ),
      refusedByRateLimit: fake.requests.rate_limited ?? 0,
      apiLatencyMs: { samples: latencies.length, p50: Math.round(quantile(latencies, 0.5)), p95: Math.round(quantile(latencies, 0.95)) },
      errorLogLines: failures.length,
    };
    measurements.runs.push(record);
    note(
      `${label}: ${record.status} in ${record.seconds}s — ${JSON.stringify(record.repositories)} stages ${JSON.stringify(record.stageSeconds)}`,
    );
    if (run.status !== "completed") throw new Error(`${label} ${run.status}: ${run.error}\n${failures.slice(-5).join("\n")}`);
    return run;
  };
  const trigger = async (label: string, kind: "incremental" | "full") => {
    // Runs are a night apart; the provider's hourly window has long since started afresh.
    fake.resetRateLimit();
    return finish(label, (await api("/runs", { method: "POST", body: JSON.stringify({ kind }) })).id);
  };
  const pushTo = (share: number, salt: number) => {
    const every = Math.max(1, Math.round(1 / share));
    let pushed = 0;
    for (let index = salt % every; index < REPOS; index += every) {
      fake.push(`service-${String(index).padStart(5, "0")}`, { "src/main.ts": `export const service = ${index};\n// night ${salt}\n` });
      pushed++;
    }
    return pushed;
  };

  note(
    `estate of ${REPOS} repositories, catalog of ${RECIPES} recipes, ${WORKERS} workers × ${CONCURRENCY}, isolation ${values.isolation}`,
  );
  await finish("first run (full)", undefined);
  await storage("the first run");
  await trigger("incremental, nothing changed", "incremental");
  note(`pushed to ${pushTo(CHANGED, 0)} repositories`);
  await trigger(`incremental, ${Math.round(CHANGED * 100)}% of repositories changed`, "incremental");
  await storage("the incremental runs");
  for (let night = 1; night <= NIGHTS; night++) {
    pushTo(0.01, night);
    await trigger(`night ${night}, 1% changed`, "incremental");
  }
  if (NIGHTS > 0) await storage(`${NIGHTS} more nights`);
  await trigger("full run on demand", "full");
  await storage("the full run");
  measurements.provider = {
    peakRequestsPerSecond: fake.peakPerSecond,
    refusedByRateLimit: fake.requests.rate_limited ?? 0,
    totals: { ...fake.requests },
  };
} catch (error) {
  exitCode = 1;
  console.error((error as Error).message);
} finally {
  for (const child of children) child.process.kill("SIGTERM");
  await Promise.race([Promise.all(children.map((child) => child.process.exited)), new Promise((done) => setTimeout(done, 15_000))]);
  for (const child of children) child.process.kill("SIGKILL");
  await fake.stop();
  await database.close();
  await rm(control, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
}

measurements.totalSeconds = Math.round((Date.now() - started) / 1000);
const text = JSON.stringify(measurements, null, 2);
if (values.out) await Bun.write(resolve(values.out), `${text}\n`);
console.log(text);
process.exit(exitCode);
