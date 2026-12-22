import { generateKeyPairSync } from "node:crypto";
/**
 * Measure Lanterna Rubra at scale (M1 exit conditions Y4 and Y5, tasks ST5 and V7; M2 exit
 * condition Z11, tasks UPG5, RSV4, SNP5 and V11; M3 exit condition W13, task DEP3): a whole
 * installation — scheduler, workers, API server and, when fixes are measured, a remediator, as
 * separate processes, with a real PostgreSQL — in front of the fake GitHub API serving a
 * generated estate.
 *
 *   bun run scale --repos 10000 --recipes 200 --policies 50 --exemptions 1000 --pull-requests 2000
 *
 *   --repos <n>          Repositories in the estate. Default 1000.
 *   --recipes <n>        Recipes in the catalog. Default 200. With policies, fourteen of them
 *                        are those of a package of recipes the control repo names — recipes
 *                        that read settings, the organization and the clock — as an
 *                        installation's would be; without, a package's recipes apply
 *                        nowhere, and every recipe is one of the control repo's own.
 *   --policies <n>       Policies in the control repo. Default 0: none, every recipe enforced.
 *   --exemptions <n>     Exemptions in the control repo. Default 0.
 *   --pull-requests <n>  Measure remediation (W13): a recipe with a fix that every repository
 *                        fails, a campaign that opens this many pull requests, then a night
 *                        on which nothing happened to them, a night after people merged,
 *                        closed and pushed to some, and a run that opens --max-new more at the
 *                        pace of a deployment. Default 0: fixes are not measured.
 *   --max-new <n>        Pull requests the last of those runs opens. Default 50, the default
 *                        limit of a run.
 *   --scene-batch <n>    Pull requests each campaign that sets the scene opens, in one run. Default
 *                        500, the most a campaign may.
 *   --upgrade            At the end, put the database in the state of an installation from
 *                        before scores and findings, its history spread over as many days as
 *                        there were runs, and time the derivation of that history by `migrate`.
 *   --workers <n>        Worker processes. Default 2.
 *   --concurrency <n>    Jobs per worker at a time. Default 4.
 *   --isolation <level>  process or sandbox. Default sandbox.
 *   --changed <share>    Share of repositories pushed to before the incremental run. Default 0.1.
 *   --nights <n>         Further nights to simulate, each with 1% of repositories pushed to. Default 0.
 *   --core-limit <n>     REST requests the fake allows per hour. Default 12500.
 *   --observed           Metrics and traces on, as an operator would have them: every process
 *                        serves its metrics and is read every fifteen seconds, and sends
 *                        its spans to a collector on this machine that counts them.
 *   --job-ratio <share>  With --observed: the share of jobs traced though nothing went wrong
 *                        with them. Default 0.01, the server's.
 *   --bin <path>         A compiled server executable. Default: the sources.
 *   --out <file>         Also write the measurements as JSON.
 *
 * Requests to the provider are not paced (`pacePerMinute: 0` on the connection): the numbers are what
 * the engine can do, which the provider's per-minute limits then cap (docs/operations.md).
 *
 * The database is the embedded PostgreSQL of the test suite with durability left on. The numbers
 * describe the machine they were taken on, which the report names.
 */
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

process.env.LR_TEST_POSTGRES_DURABLE ??= "1";
const { FakeGitHub, generateEstate } = await import("@lanterna-rubra/provider-github/fake");
const { testDatabase } = await import("@lanterna-rubra/store/testing");
const { standardRecipes } = await import("@lanterna-rubra/standard-catalog");
const { sql } = await import("kysely");

const { values } = parseArgs({
  options: {
    repos: { type: "string", default: "1000" },
    recipes: { type: "string", default: "200" },
    policies: { type: "string", default: "0" },
    exemptions: { type: "string", default: "0" },
    upgrade: { type: "boolean", default: false },
    "pull-requests": { type: "string", default: "0" },
    "max-new": { type: "string", default: "50" },
    "scene-batch": { type: "string", default: "500" },
    workers: { type: "string", default: "2" },
    concurrency: { type: "string", default: "4" },
    isolation: { type: "string", default: "sandbox" },
    changed: { type: "string", default: "0.1" },
    nights: { type: "string", default: "0" },
    "core-limit": { type: "string", default: "12500" },
    observed: { type: "boolean", default: false },
    "job-ratio": { type: "string", default: "0.01" },
    bin: { type: "string" },
    out: { type: "string" },
  },
});
const REPOS = Number(values.repos);
const RECIPES = Number(values.recipes);
const POLICIES = Number(values.policies);
const EXEMPTIONS = Number(values.exemptions);
const TEAMS = 25;
const WORKERS = Number(values.workers);
const CONCURRENCY = Number(values.concurrency);
const NIGHTS = Number(values.nights);
const PULLS = Number(values["pull-requests"]);
const MAX_NEW = Number(values["max-new"]);
/** The most a campaign may open in a run, which the API holds every campaign to. */
const CAMPAIGN_RATE_LIMIT = 500;
const SCENE_BATCH = Math.min(CAMPAIGN_RATE_LIMIT, Number(values["scene-batch"]));
const FIX_RECIPE = "gen-fix-notice";
const OWNERS_RECIPE = "gen-codeowners-exists";
const CHANGED = Number(values.changed);
const command = values.bin ? [resolve(values.bin)] : [process.execPath, join(import.meta.dir, "../src/bin.ts")];
const API_TOKEN = "scale-token-0123456789abcdef";
const INTERNAL_TOKEN = "scale-internal-0123456789abcdef";
// The package of recipes the tests run with, named as an installation names one. Its recipes
// apply where a policy names them, so it is part of the catalog only when there are policies.
const PACKAGE = "@lanterna-rubra/standard-catalog";
// A package's recipes go by its namespace in a catalog, which its name gives.
const NAMESPACE = "standard-catalog";
const PACKAGED = Number(values.policies) > 0 ? standardRecipes.length : 0;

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
  // One recipe in ten depends on another. What it depends on is a recipe of the control repo's
  // own, and one of the count: a catalog with such a recipe has it, whatever packages it names.
  const depended = count >= 10;
  if (depended) files[`recipes/${OWNERS_RECIPE}.yml`] = yaml(OWNERS_RECIPE, `  check:\n    fileExists: "CODEOWNERS"\n`);
  for (let index = 0; index < count - (depended ? 1 : 0); index++) {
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
  dependsOn: ["${OWNERS_RECIPE}"],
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

/** A recipe every generated repository fails, with a fix: what the pull requests of the measurement are for. */
const fixRecipe: Record<string, string> = {
  [`recipes/${FIX_RECIPE}.yml`]: `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${FIX_RECIPE}
  version: 1.0.0
  title: Generated recipe with a fix
  description: Generated for the scale measurement.
  severity: low
spec:
  check:
    fileExists: NOTICE
  fix:
    title: Add a NOTICE
    body: Adds the notice every repository carries.
    createFile:
      path: NOTICE
      template: notice.hbs
`,
  "templates/notice.hbs": "This is {{repo.name}}, of the acme estate.\n",
};

const repositoryName = (index: number) => `service-${String(index).padStart(5, "0")}`;

/**
 * Policies as an organization of some size writes them: one that applies every recipe to every
 * repository, and the rest saying otherwise for a team, a tier or a kind of repository — some
 * recipes only advised there, some weighing more, a few repositories left out by name.
 */
function generatedPolicies(count: number, recipeIds: readonly string[]): Record<string, string> {
  const files: Record<string, string> = {};
  const document = (name: string, priority: number, body: string) =>
    `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: ${name}\n  priority: ${priority}\nspec:\n${body}`;
  if (count === 0) return files;
  files["policies/baseline.yml"] = document(
    "baseline",
    0,
    `  recipes:\n${recipeIds.map((id) => `    - { id: ${id}, enforcement: enforced }`).join("\n")}\n`,
  );
  for (let index = 1; index < count; index++) {
    const selector =
      index % 3 === 0
        ? `tier: "${1 + (index % 3)}"`
        : index % 3 === 1
          ? `team: team-${String(index % TEAMS).padStart(2, "0")}`
          : `topics: ${index % 2 === 0 ? "backend" : "frontend"}`;
    const exclude = index % 5 === 0 ? `\n    exclude:\n      - repo: "github:acme/service-${String(index).padStart(3, "0")}*"` : "";
    const entries = Array.from({ length: 10 }, (_unused, at) => {
      const id = recipeIds[(index * 7 + at * 13) % recipeIds.length] as string;
      return at % 2 === 0
        ? `    - { id: ${id}, enforcement: advisory }`
        : `    - { id: ${id}, enforcement: enforced, weight: ${2 + (at % 4)} }`;
    });
    files[`policies/p-${String(index).padStart(3, "0")}.yml`] = document(
      `p-${String(index).padStart(3, "0")}`,
      index * 10,
      `  selector:\n    attributes: { ${selector} }${exclude}\n  recipes:\n${[...new Set(entries)].join("\n")}\n`,
    );
  }
  return files;
}

/** Exemptions as they accumulate: nine in ten name one repository; the rest a pattern of names or a team. */
function generatedExemptions(count: number, recipeIds: readonly string[], repositories: number): Record<string, string> {
  const files: Record<string, string> = {};
  const expires = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  for (let index = 0; index < count; index++) {
    const name = `x-${String(index).padStart(5, "0")}`;
    const repos =
      index % 20 === 0
        ? `["github:acme/service-${String(index % 100).padStart(3, "0")}*"]`
        : index % 20 === 1
          ? `{ attributes: { team: team-${String(index % TEAMS).padStart(2, "0")} } }`
          : `["github:acme/${repositoryName((index * 37) % repositories)}"]`;
    files[`exemptions/${name}.yml`] =
      `apiVersion: lanterna-rubra/v1\nkind: Exemption\nmetadata:\n  name: ${name}\nspec:\n  recipe: ${recipeIds[(index * 11) % recipeIds.length]}\n  repos: ${repos}\n  reason: Generated for the scale measurement.\n  expires: ${expires(20 + (index % 150))}\n`;
  }
  return files;
}

interface Child {
  process: ReturnType<typeof Bun.spawn>;
  url: Promise<string>;
  errors: string[];
  /** Where the process serves its metrics, once it said so. */
  metrics?: string;
}

// With --observed: a collector that counts what it is sent, and the settings that point every process at it.
const observed = { spans: 0, batches: 0, scrapes: 0, series: {} as Record<string, number> };
const collector = values.observed
  ? Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: unknown[] }> }> };
        observed.batches++;
        for (const resource of body.resourceSpans ?? [])
          for (const scope of resource.scopeSpans ?? []) observed.spans += scope.spans?.length ?? 0;
        return Response.json({});
      },
    })
  : undefined;
const observing: Record<string, string> = collector
  ? {
      LR_METRICS_PORT: "0",
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
      LR_TRACE_JOB_RATIO: values["job-ratio"] as string,
    }
  : {};
const children: Child[] = [];
function start(role: string, env: Record<string, string>): Child {
  const child = Bun.spawn([...command, role], {
    env: { PATH: process.env.PATH ?? "", ...(role === "migrate" ? {} : observing), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  let resolveUrl: (url: string) => void = () => {};
  const url = new Promise<string>((done) => {
    resolveUrl = done;
  });
  const errors: string[] = [];
  const handle: Child = { process: child, url, errors };
  void (async () => {
    let buffer = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const entry = JSON.parse(line);
          if (entry.message === "server started") {
            handle.metrics = entry.metrics;
            resolveUrl(entry.url);
          }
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
  children.push(handle);
  return handle;
}
// Read as a Prometheus would: every process, every fifteen seconds.
const scraper = values.observed
  ? setInterval(() => {
      for (const child of children) {
        if (child.metrics === undefined || child.process.exitCode !== null) continue;
        void fetch(child.metrics)
          .then((response) => response.text())
          .then((page) => {
            observed.scrapes++;
            const role = /lr_build_info\{[^}]*role="([a-z]+)"/.exec(page)?.[1] ?? "unknown";
            observed.series[role] = Math.max(
              observed.series[role] ?? 0,
              page.split("\n").filter((line) => line !== "" && !line.startsWith("#")).length,
            );
          })
          .catch(() => {});
      }
    }, 15_000)
  : undefined;

const started = Date.now();
const note = (text: string) => console.error(`[${String(Math.round((Date.now() - started) / 1000)).padStart(5)}s] ${text}`);

// The remediator writes as a GitHub App; everything else reads with a token, as in the measurements before it.
const appKey = PULLS > 0 ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : undefined;
const fake = new FakeGitHub({
  owner: "acme",
  rateLimit: { core: Number(values["core-limit"]), graphql: 5000 },
  rateWindowMs: 3_600_000,
  ...(appKey ? { appPublicKey: appKey.publicKey.export({ type: "spki", format: "pem" }).toString() } : {}),
});
if (PULLS > 0) fake.installationPermissions = { ...fake.installationPermissions, contents: "write", pull_requests: "write" };
fake.start();
generateEstate(fake, REPOS);
// What policies and roll-ups select by: a team and a tier for every repository.
if (POLICIES > 0 || EXEMPTIONS > 0) {
  for (let index = 0; index < REPOS; index++) {
    fake.update(repositoryName(index), {
      properties: { team: `team-${String(index % TEAMS).padStart(2, "0")}`, tier: String(1 + (index % 3)) },
    });
  }
}
const control = await mkdtemp(join(tmpdir(), "lr-scale-control-"));
const workDir = await mkdtemp(join(tmpdir(), "lr-scale-work-"));
/**
 * The control repo's file. While the scene of the remediation is set, writing is not paced
 * either: a month of nights is not what is measured there.
 */
const configuration = (scene: boolean) =>
  `apiVersion: lanterna-rubra/v1\nkind: Config\nconnections:\n  - id: main\n    provider: github\n    organization: acme\n    pacePerMinute: 0\n${
    PULLS > 0 ? "    mode: read-write\n" : ""
  }${PACKAGED > 0 ? `catalog:\n  packages:\n    - "${PACKAGE}"\n` : ""}${POLICIES > 0 || EXEMPTIONS > 0 ? "rollups:\n  dimensions: [team, tier, topics]\n" : ""}${
    // The limits of a run are lifted for the campaigns that set the scene; their rate is what bounds each run.
    PULLS > 0
      ? `remediation:\n  maxNewPerRun: ${Math.max(Math.min(PULLS, SCENE_BATCH), MAX_NEW)}\n  maxNewPerRecipePerRun: ${Math.max(Math.min(PULLS, SCENE_BATCH), MAX_NEW)}\n${
          scene ? "  requestsPerMinute: 1000000\n  requestsPerHour: 1000000\n" : ""
        }`
      : ""
  }`;
await Bun.write(join(control, "lanterna-rubra.yml"), configuration(PULLS > 0));
const generated = {
  ...generatedRecipes(Math.max(0, RECIPES - PACKAGED - (PULLS > 0 ? 1 : 0))),
  ...(PULLS > 0 ? { [`recipes/${FIX_RECIPE}.yml`]: fixRecipe[`recipes/${FIX_RECIPE}.yml`] as string } : {}),
};
if (PULLS > 0) await Bun.write(join(control, "templates/notice.hbs"), fixRecipe["templates/notice.hbs"] as string);
if (PACKAGED > 0) {
  // What an install leaves in a control repo that is a directory: the package, where it is looked for.
  await Bun.write(
    join(control, "package.json"),
    `${JSON.stringify({ name: "control", private: true, dependencies: { [PACKAGE]: "*" } })}\n`,
  );
  await mkdir(join(control, "node_modules", "@lanterna-rubra"), { recursive: true });
  await symlink(resolve(import.meta.dir, "../../standard-catalog"), join(control, "node_modules", PACKAGE), "dir");
}
const recipeIds = [
  ...(PACKAGED > 0 ? standardRecipes.map((recipe) => `${NAMESPACE}.${recipe.id}`) : []),
  ...Object.keys(generated).map((path) => path.replace(/^recipes\/|\.(yml|ts)$/g, "")),
].sort();
for (const [path, text] of Object.entries({
  ...generated,
  ...generatedPolicies(POLICIES, recipeIds),
  ...generatedExemptions(EXEMPTIONS, recipeIds, REPOS),
}))
  await Bun.write(join(control, path), text);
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
    observed: values.observed
      ? { metrics: "every process, read every 15 s", traces: "to a collector on the machine", jobRatio: Number(values["job-ratio"]) }
      : false,
  },
  estate: { repositories: REPOS, recipes: RECIPES, policies: POLICIES, exemptions: EXEMPTIONS },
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
  // And of the two pages people open most (Z11): each asks for several things at once, and is
  // there when the slowest of them has come.
  const pages: Record<"overview" | "repository", number[]> = { overview: [], repository: [] };
  let sampleRepository: number | undefined;
  // Each request of a page apart, by its path without what varies: which one a slow page waits for.
  const requestTimes = new Map<string, number[]>();
  const timed = async (into: number[], requests: string[]) => {
    const before = performance.now();
    await Promise.all(
      requests.map(async (path) => {
        await api(path);
        const name = path.replace(/\?.*$/, "").replace(/\/\d+/g, "/{id}");
        if (!requestTimes.has(name)) requestTimes.set(name, []);
        requestTimes.get(name)?.push(performance.now() - before);
      }),
    );
    into.push(performance.now() - before);
  };
  const probe = async () => {
    await timed(latencies, ["/repositories?limit=100"]);
    await timed(pages.overview, [
      "/status",
      "/rollups/all/trend?value=all&limit=500",
      "/annotations?limit=500",
      "/findings/summary",
      "/recipes",
      "/movers?limit=5",
      "/rollups?limit=500",
      "/repositories?inScope=true&sort=score&limit=50",
    ]);
    if (sampleRepository === undefined) {
      const scored = await api("/repositories?inScope=true&sort=score&limit=50");
      sampleRepository = scored.items.at(-1)?.id;
    }
    if (sampleRepository !== undefined) {
      const id = sampleRepository;
      await timed(pages.repository, [
        `/repositories/${id}`,
        `/repositories/${id}/trend?limit=500`,
        `/repositories/${id}/policies`,
        `/repositories/${id}/badge`,
        `/repositories/${id}/results?limit=200`,
      ]);
    }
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

  /** The most requests that arrived within any stretch of the given length. */
  const peakWithin = (writes: readonly { at: number }[], ms: number): number => {
    let peak = 0;
    for (let last = 0, first = 0; last < writes.length; last++) {
      while ((writes[last] as { at: number }).at - (writes[first] as { at: number }).at >= ms) first++;
      peak = Math.max(peak, last - first + 1);
    }
    return peak;
  };

  const finish = async (label: string, id: number | undefined) => {
    const requestsBefore = { ...fake.requests };
    const writesBefore = fake.git.writes.length;
    latencies.length = 0;
    pages.overview.length = 0;
    pages.repository.length = 0;
    requestTimes.clear();
    let run: Json;
    for (;;) {
      await Bun.sleep(1_000);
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
    const stageSeconds = (name: string) => {
      const stage = run.stages[name];
      return stage?.finishedAt ? Math.round((Date.parse(stage.finishedAt) - Date.parse(stage.startedAt)) / 100) / 10 : 0;
    };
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
      confirmed: run.health.confirmed,
      // What policies and exemptions made of it, and how long deriving it and the day's snapshot took.
      derivation: {
        resolveSeconds: stageSeconds("resolve"),
        // The day's snapshot, and the pruning of old evaluation records.
        finalizeSeconds: stageSeconds("finalize"),
        seconds: Math.round((stageSeconds("resolve") + stageSeconds("finalize")) * 10) / 10,
        ...(run.stages.resolve?.detail
          ? Object.fromEntries(
              ["derived", "pairs", "updated", "retired", "transitions", "findingsOpened", "findingsClosed", "scored", "unscored"].map(
                (key) => [key, run.stages.resolve.detail[key]],
              ),
            )
          : {}),
        exemptions: run.health.exemptions,
        snapshot: run.stages.finalize?.detail?.snapshot,
      },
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
      ...(PULLS > 0
        ? {
            remediation: run.health.remediation,
            writeRequests: {
              total: fake.git.writes.length - writesBefore,
              byKind: fake.git.writes.slice(writesBefore).reduce<Record<string, number>>((out, write) => {
                out[write.kind] = (out[write.kind] ?? 0) + 1;
                return out;
              }, {}),
              // The most that arrived within any sixty seconds, and within any hour, by the time each arrived.
              peakInAMinute: peakWithin(fake.git.writes.slice(writesBefore), 60_000),
              peakInAnHour: peakWithin(fake.git.writes.slice(writesBefore), 3_600_000),
            },
          }
        : {}),
      apiLatencyMs: { samples: latencies.length, p50: Math.round(quantile(latencies, 0.5)), p95: Math.round(quantile(latencies, 0.95)) },
      pageLatencyMs: Object.fromEntries(
        Object.entries(pages).map(([page, list]) => [
          page,
          {
            samples: list.length,
            p50: Math.round(quantile(list, 0.5)),
            p95: Math.round(quantile(list, 0.95)),
            max: Math.round(Math.max(0, ...list)),
          },
        ]),
      ),
      requestLatencyMs: Object.fromEntries(
        [...requestTimes].map(([name, list]) => [name, { p50: Math.round(quantile(list, 0.5)), p95: Math.round(quantile(list, 0.95)) }]),
      ),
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
      fake.push(repositoryName(index), { "src/main.ts": `export const service = ${index};\n// night ${salt}\n` });
      pushed++;
    }
    return pushed;
  };

  note(
    `estate of ${REPOS} repositories, catalog of ${RECIPES} recipes, ${WORKERS} workers × ${CONCURRENCY}, isolation ${values.isolation}`,
  );
  await finish("first run (full)", undefined);
  await storage("the first run");
  // What the policies and exemptions made of the results.
  measurements.governed = Object.fromEntries(
    (
      await sql<{ what: string; n: number }>`
        select coalesce(enforcement, 'not applied') || ', ' || effective_status as what, count(*)::int as n from result_state group by 1 order by 1`.execute(
        database.db,
      )
    ).rows.map((row) => [row.what, row.n]),
  );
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

  if (PULLS > 0 && appKey) {
    // W13: what remediation costs with many pull requests open. Everything before this ran with
    // the connection declared read-write and no remediator: read-only, as the runs said.
    const quiet = measurements.runs.find((run: Json) => run.label === "incremental, nothing changed");
    const appEnv = {
      ...base,
      LR_GITHUB_APP_ID: "7",
      LR_GITHUB_PRIVATE_KEY: appKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      LR_GITHUB_API_URL: fake.url,
    };
    const waitFor = async (what: string, test: () => Promise<boolean>) => {
      for (let waited = 0; !(await test()); waited++) {
        if (waited > 240) throw new Error(`Waited two minutes for ${what}`);
        await Bun.sleep(500);
      }
    };
    const count = async (where: string) =>
      Number((await sql<{ n: string }>`select count(*) as n from fix_attempt where ${sql.raw(where)}`.execute(database.db)).rows[0]?.n);
    const led = async (not?: string) => {
      const status = await api("/remediation");
      return (
        status.remediator.leader !== null &&
        status.remediator.leader !== not &&
        status.connections.every((connection: Json) => connection.mode === "read-write")
      );
    };
    const remediation: Json = { pullRequestsAskedFor: PULLS, maxNew: MAX_NEW };
    measurements.remediation = remediation;

    // The scene: a campaign opens the pull requests, by a remediator the control repo does not
    // pace — a month of nights is not what is measured here. The provider's hourly budget is
    // refilled meanwhile.
    start("remediator", appEnv);
    await waitFor("a connection that can be written to", () => led());
    const refill = setInterval(() => fake.resetRateLimit(), 1_000);
    // A campaign opens at most ${CAMPAIGN_RATE_LIMIT} in a run: the scene is set by as many campaigns as that takes, one run each.
    try {
      for (let left = PULLS, part = 1; left > 0; part++) {
        const rate = Math.min(left, SCENE_BATCH);
        const begun = await api("/campaigns", {
          method: "POST",
          body: JSON.stringify({ name: `Setting the scene, part ${part}`, recipeId: FIX_RECIPE, rate }),
        });
        await finish(`setting the scene, part ${part}: a campaign opens ${rate} pull requests, not paced`, begun.runId);
        await api(`/campaigns/${begun.id}/pause`, { method: "POST", body: JSON.stringify({ reason: "The scene is set." }) });
        const open = await count("state = 'open'");
        if (open !== PULLS - left + rate)
          throw new Error(`Part ${part} of the scene left ${open} pull requests open, not ${PULLS - left + rate}`);
        left -= rate;
      }
    } finally {
      clearInterval(refill);
    }
    remediation.open = await count("state = 'open'");
    note(`${remediation.open} pull requests are open`);
    await storage(`${remediation.open} pull requests`);

    // From here on, the remediator of a deployment: paced as by default. The control repo says
    // so, and a run reads it — one that is not among the nights compared below, since a change
    // to the control repo has recipes of packages evaluated again.
    await Bun.write(join(control, "lanterna-rubra.yml"), configuration(false));
    await trigger("the control repo leaves the pace of writing to the default", "incremental");

    const beyond = (run: Json) =>
      Object.fromEntries(
        Object.entries(run.providerRequests as Record<string, number>)
          .map(([kind, requests]): [string, number] => [kind, requests - (quiet?.providerRequests?.[kind] ?? 0)])
          .filter(([, requests]) => requests !== 0),
      );
    const summary = (label: string) => {
      const run = measurements.runs.find((item: Json) => item.label === label);
      return {
        run: run.id,
        seconds: run.seconds,
        remediateSeconds: run.stageSeconds.remediate,
        reconciled: run.remediation?.reconciled,
        providerRequests: run.providerRequests,
        // Against the night without a pull request, on which nothing had changed either.
        providerRequestsBeyondAQuietNight: beyond(run),
        writeRequests: run.writeRequests,
      };
    };
    let label = `night with ${remediation.open} pull requests open, nothing happened to any`;
    await trigger(label, "incremental");
    remediation.quietNight = summary(label);

    // People: of every hundred pull requests five are merged, two closed, and one gets a commit of its owner's.
    const open = (
      await sql<{ name: string; pr_number: number; branch: string }>`
        select r.name, a.pr_number, a.branch from fix_attempt a join repository r on r.id = a.repository_id
        where a.state = 'open' order by a.id`.execute(database.db)
    ).rows;
    const people = { merged: 0, closed: 0, pushedTo: 0 };
    open.forEach((pull, index) => {
      if (index % 100 < 5) {
        fake.git.merge(pull.name, pull.pr_number);
        people.merged++;
      } else if (index % 100 < 7) {
        fake.git.close(pull.name, pull.pr_number, "alice");
        people.closed++;
      } else if (index % 100 === 7) {
        fake.git.pushTo(pull.name, pull.branch, { NOTICE: "Our own notice.\n" }, "bob");
        people.pushedTo++;
      }
    });
    remediation.people = people;
    label = `night after people merged ${people.merged}, closed ${people.closed} and pushed to ${people.pushedTo}`;
    await trigger(label, "incremental");
    remediation.afterPeople = summary(label);

    // A run that opens as many as a run may by default, at the pace of a deployment.
    fake.resetRateLimit();
    const more = await api("/campaigns", {
      method: "POST",
      body: JSON.stringify({ name: "The limit of a run", recipeId: FIX_RECIPE, rate: MAX_NEW }),
    });
    label = `a run that opens ${MAX_NEW} pull requests, paced`;
    await finish(label, more.runId);
    await api(`/campaigns/${more.id}/pause`, { method: "POST", body: JSON.stringify({ reason: "Measured." }) });
    remediation.openingRun = {
      ...summary(label),
      opened: await count(`campaign_id = ${Number(more.id)} and opened_at is not null`),
      pace: { perMinute: 60, perHour: 400 },
      githubRefusesBeyond: { perMinute: 80, perHour: 500 },
    };
    remediation.fixesByState = Object.fromEntries(
      (
        await sql<{ state: string; n: number }>`select state, count(*)::int as n from fix_attempt group by 1 order by 1`.execute(
          database.db,
        )
      ).rows.map((row) => [row.state, row.n]),
    );
    await storage("remediation");
  }

  // SNP5: what a night of snapshots weighs. The runs above all fell on one day, and a day has
  // one snapshot — so the day's snapshot is copied to thirty days before it, as thirty nights
  // would have left it, and the three tables are weighed.
  const weigh = async () => {
    await sql`vacuum analyze repo_score_daily, rollup_daily, recipe_daily`.execute(database.db);
    const rows = await sql<{ name: string; bytes: number; rows: number }>`
      select relname as name, pg_total_relation_size(oid)::float8 as bytes, reltuples::float8 as rows
      from pg_class where relname in ('repo_score_daily', 'rollup_daily', 'recipe_daily')`.execute(database.db);
    return Object.fromEntries(rows.rows.map((row) => [row.name, { mb: Math.round((row.bytes / 2 ** 20) * 10) / 10, rows: row.rows }]));
  };
  const oneDay = await weigh();
  await sql`
    insert into repo_score_daily (day, repository_id, score, grade, passed_weight, failed_weight, failing, advisory_failing, metrics)
    select day - n, repository_id, score, grade, passed_weight, failed_weight, failing, advisory_failing, metrics
    from repo_score_daily, generate_series(1, 30) as n`.execute(database.db);
  await sql`
    insert into rollup_daily (day, dimension, value, score, repositories, unscored, grades, metrics)
    select day - n, dimension, value, score, repositories, unscored, grades, metrics from rollup_daily, generate_series(1, 30) as n`.execute(
    database.db,
  );
  await sql`
    insert into recipe_daily (day, recipe_id, enforced, advisory, compliance, metrics)
    select day - n, recipe_id, enforced, advisory, compliance, metrics from recipe_daily, generate_series(1, 30) as n`.execute(database.db);
  const month = await weigh();
  const monthMb = Object.values(month).reduce((sum, table) => sum + table.mb, 0);
  measurements.snapshots = {
    oneDay,
    thirtyOneDays: month,
    mbPerDay: Math.round((monthMb / 31) * 100) / 100,
    mbPerYear: Math.round((monthMb / 31) * 365),
  };
  note(`snapshots: ${monthMb.toFixed(1)} MB for 31 days, about ${measurements.snapshots.mbPerYear} MB a year`);
  // The latency of the pages with a month of history to draw, and no run in the way.
  latencies.length = 0;
  pages.overview.length = 0;
  pages.repository.length = 0;
  for (let index = 0; index < 30; index++) await probe();
  measurements.pagesWithAMonthOfHistory = Object.fromEntries(
    Object.entries(pages).map(([page, list]) => [
      page,
      { samples: list.length, p50: Math.round(quantile(list, 0.5)), p95: Math.round(quantile(list, 0.95)) },
    ]),
  );

  if (values.upgrade) {
    // UPG2: an installation from before scores and findings, with its history a day per run.
    await sql`update result_transition set at = at - make_interval(days => ((select max(id) from run) - run_id + 1)::int)`.execute(
      database.db,
    );
    await sql`update run set stages = stages - 'resolve'`.execute(database.db);
    for (const table of ["finding", "repo_score_daily", "rollup_daily", "recipe_daily", "repository_score", "backfill"]) {
      await sql.raw(`delete from ${table}`).execute(database.db);
    }
    await sql`update result_state set enforcement = null, weight = null, policy = null, exemption_id = null`.execute(database.db);
    await sql`vacuum analyze`.execute(database.db);
    const before = performance.now();
    const upgrade = start("migrate", base);
    if ((await upgrade.process.exited) !== 0) throw new Error(`the derivation of history failed: ${upgrade.errors.join("\n")}`);
    const seconds = Math.round((performance.now() - before) / 100) / 10;
    const state = (await sql<{ state: Json }>`select state from backfill`.execute(database.db)).rows[0]?.state ?? {};
    measurements.upgrade = {
      seconds,
      transitions: Number((await sql<{ n: string }>`select count(*) as n from result_transition`.execute(database.db)).rows[0]?.n ?? 0),
      firstDay: state.firstDay,
      lastDay: state.lastDay,
      repositories: state.repositories,
      findings: state.findings,
      repositoryDays: state.repositoryDays,
      repositoryDaysPerSecond: seconds > 0 ? Math.round(state.repositoryDays / seconds) : null,
    };
    note(`history derived in ${seconds}s: ${state.repositoryDays} repository-days, ${state.findings} findings`);
  }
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
  await Promise.race([Promise.all(children.map((child) => child.process.exited)), Bun.sleep(15_000)]);
  for (const child of children) child.process.kill("SIGKILL");
  if (scraper) clearInterval(scraper);
  // The processes sent what they still held when they were asked to stop.
  if (collector) {
    measurements.observed = {
      spansReceived: observed.spans,
      batches: observed.batches,
      scrapes: observed.scrapes,
      seriesPerProcess: observed.series,
    };
    await collector.stop(true);
  }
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
