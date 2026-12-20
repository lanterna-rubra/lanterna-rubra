/** The installation the remediation tests run against: a fake GitHub, a control repo, the API, and the command line. */
import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { FakeGitHub } from "@lanterna-rubra/provider-github/fake";
import { hasOpenRun } from "@lanterna-rubra/store";

import type { IsolationLevel } from "../src/evaluation/isolation.ts";
import type { RemediatorOptions } from "../src/remediation/remediator.ts";
import { issueToken } from "../src/run/broker.ts";
import type { Telemetry } from "../src/telemetry/index.ts";
import { type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";
import { githubKit, providerObserver, rateLimitReporter } from "../src/wiring.ts";
import { createApp } from "./app.ts";
import { appKeys, until } from "./support.ts";

// Responses are checked by the assertions, not by the compiler.
export type Json = any;

export const TOKEN = "omar-token-0123456789abcdef";
export const keys = appKeys();

export const config = (options: { mode?: "read-write"; allowWorkflows?: boolean; remediation?: string } = {}) =>
  `apiVersion: lanterna-rubra/v1
kind: Config
connections:
  - id: main
    provider: github
    organization: acme
${options.mode ? `    mode: ${options.mode}\n` : ""}${options.allowWorkflows ? "    allowWorkflows: true\n" : ""}catalog:
  standard: false
${options.remediation ? `remediation:\n${options.remediation}` : ""}`;

export const license = (version = "1.0.0") => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: has-license
  version: ${version}
  title: Repository has a license
  description: Every repository says under which terms it may be used. Ask @legal, see #12.
  severity: high
  category: licensing
  docsUrl: https://example.com/standards/license
spec:
  check:
    fileExists: LICENSE
  failureMessage: No LICENSE found.
  fix:
    title: Add a LICENSE
    body: Adds the organization's license text.
    createFile:
      path: LICENSE
      template: license.hbs
`;

export const ignoresEnv = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ignores-env
  version: 1.0.0
  title: Local environment files are ignored
  description: A .env file never belongs in version control.
  severity: medium
spec:
  check:
    fileMatches:
      path: .gitignore
      pattern: '^\\.env$'
  fix:
    title: Ignore .env
    body: Adds .env to .gitignore.
    appendLine:
      file: .gitignore
      line: .env
`;

/** A code recipe that fails until the file `FIXED-<id>` exists, with a fix of the caller's making. */
export const code = (id: string, fix: string) => `export default {
  id: "${id}", version: "1.0.0", title: "${id}", description: "A recipe whose fix misbehaves.", severity: "low", inputs: ["content"],
  async check(ctx) {
    return (await ctx.files.exists("FIXED-${id}")) ? { status: "pass" } : { status: "fail", message: "Not fixed yet" };
  },
  async fix(ctx) {
${fix}
  },
};
`;
export const described = `return { title: "A fix", body: "What it does." };`;

export interface World {
  fake: FakeGitHub;
  control: string;
  installation: TestInstallation;
  api(path: string, init?: { method?: string; body?: unknown }): Promise<{ status: number; body: Json }>;
  /** Drive the scheduler until no run is waiting or in progress. */
  settle(): Promise<void>;
  /** A whole run of the given kind. */
  night(kind?: "incremental" | "full"): Promise<Json>;
  repositoryId(name: string): Promise<number>;
  propose(repository: string, recipe: string, body?: Record<string, unknown>): Promise<{ status: number; body: Json }>;
  /** Propose, let it run its course, and return the fix as the API shows it. */
  fix(repository: string, recipe: string, body?: Record<string, unknown>): Promise<Json>;
  read(id: number): Promise<Json>;
  /** Requests that changed something, by kind, since the world began or since `mark`. */
  writes(since?: number): Record<string, number>;
  /** The command line, talking to this installation's API over HTTP while the scheduler is driven. */
  lr(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

const worlds: World[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
export const LR = join(import.meta.dir, "../../cli/src/bin.ts");
/** Take down every world a test made. Each test file registers it: `afterEach(cleanup)`. */
export async function cleanup(): Promise<void> {
  for (const world of worlds.splice(0)) {
    for (const server of servers.splice(0)) await server.stop(true);
    await world.installation.close();
    await world.fake.stop();
    await rm(world.control, { recursive: true, force: true });
  }
}

export async function world(
  options: {
    config?: string;
    files?: Record<string, string>;
    granted?: boolean;
    remediator?: RemediatorOptions | false;
    /** The time, for the fake, the runs, the workers and the remediator alike: a test that lets days pass. */
    clock?: () => Date;
    /** How recipe code is confined. The default of a test installation, unless given. */
    isolation?: IsolationLevel;
    repositories?: Array<{ name: string; files: Record<string, string>; executable?: string[]; archived?: boolean }>;
    /** Secrets for recipes, as the workers hold them. */
    secrets?: Record<string, string>;
    /** What every part measures and traces with. Nothing, unless given. */
    telemetry?: Telemetry;
  } = {},
): Promise<World> {
  const fake = new FakeGitHub({ owner: "acme", appPublicKey: keys.publicKey });
  if (options.granted !== false)
    fake.installationPermissions = { ...fake.installationPermissions, contents: "write", pull_requests: "write" };
  for (const repository of options.repositories ?? [
    {
      name: "api",
      files: { "README.md": "# api\n", ".gitignore": "node_modules\n", "scripts/run.sh": "#!/bin/sh\n" },
      executable: ["scripts/run.sh"],
    },
    { name: "web", files: { "README.md": "# web\n", ".gitignore": "dist\n" } },
    { name: "docs", files: { "README.md": "# docs\n", LICENSE: "MIT\n", ".gitignore": ".env\n" } },
  ])
    fake.addRepository(repository);
  if (options.clock) fake.clock = options.clock;
  fake.start();
  const control = await writeControlRepo({
    "lanterna-rubra.yml": options.config ?? config({ mode: "read-write" }),
    "recipes/has-license.yml": license(),
    "recipes/ignores-env.yml": ignoresEnv,
    "templates/license.hbs": "Copyright (c) the owners of {{repo.name}}\n",
    ...options.files,
  });
  const credentials = { kind: "app" as const, appId: "7", privateKey: keys.privateKey };
  const observe = options.telemetry ? { observe: providerObserver(options.telemetry) } : {};
  let kit: ReturnType<typeof githubKit> | undefined;
  const installation: TestInstallation = await testInstallation({
    control,
    kit: (db) => {
      kit = githubKit({ credentials, apiUrl: fake.url, onRateLimit: rateLimitReporter(db), ...observe });
      return kit;
    },
    // Its own kit, as in a deployment: what the remediator holds, nothing else is handed.
    writeKit: () => githubKit({ credentials, apiUrl: fake.url, ...observe }),
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    broker: { tokenFor: (job) => issueToken(installation.db, kit as ReturnType<typeof githubKit>, job) },
    ...(options.isolation ? { isolation: options.isolation } : {}),
    ...(options.clock ? { scheduler: { now: options.clock } } : {}),
    ...(options.clock || options.secrets
      ? { worker: { ...(options.clock ? { now: options.clock } : {}), ...(options.secrets ? { secrets: options.secrets } : {}) } }
      : {}),
    ...(options.remediator === false
      ? { remediator: false as const }
      : options.remediator === undefined && !options.clock
        ? {}
        : { remediator: { ...options.remediator, ...(options.clock ? { now: options.clock } : {}) } }),
  });
  const app = createApp({
    db: installation.db,
    log: installation.log,
    api: { tokens: [{ name: "omar", token: TOKEN }] },
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
  });
  const api: World["api"] = async (path, init = {}) => {
    const response = await app.request(`/api/v1${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${TOKEN}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  const settle = async () => {
    do await installation.scheduler.tick();
    while (await hasOpenRun(installation.db));
  };
  const repositoryId = async (name: string) =>
    (await installation.db.selectFrom("repository").select("id").where("name", "=", name).executeTakeFirstOrThrow()).id;
  const propose: World["propose"] = async (repository, recipe, body) =>
    api(`/repositories/${await repositoryId(repository)}/recipes/${recipe}/fix`, { method: "POST", ...(body ? { body } : {}) });
  const read = async (id: number) => (await api(`/fixes/${id}`)).body;
  const self: World = {
    fake,
    control,
    installation,
    api,
    settle,
    repositoryId,
    propose,
    read,
    async night(kind = "incremental") {
      const run = await installation.run(kind);
      expect(`${run.status} ${run.error ?? ""}`).toBe("completed ");
      return run;
    },
    async fix(repository, recipe, body) {
      const asked = await propose(repository, recipe, body);
      expect(`${asked.status} ${asked.body.error?.message ?? ""}`).toBe("202 ");
      await settle();
      return read(asked.body.id);
    },
    lr: async () => ({ code: -1, stdout: "", stderr: "" }),
    writes(since = 0) {
      const out: Record<string, number> = {};
      for (const write of fake.git.writes.slice(since)) if (write.status < 400) out[write.kind] = (out[write.kind] ?? 0) + 1;
      return out;
    },
  };
  let served: ReturnType<typeof Bun.serve> | undefined;
  self.lr = async (args) => {
    if (!served) {
      served = app.serve({ hostname: "127.0.0.1", port: 0 });
      servers.push(served);
    }
    const child = Bun.spawn([process.execPath, LR, ...args], {
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", LR_SERVER_URL: `http://127.0.0.1:${served.port}`, LR_API_TOKEN: TOKEN },
      stdout: "pipe",
      stderr: "pipe",
    });
    // A command that waits, waits for runs: somebody has to carry them out meanwhile.
    let exited = false;
    const driver = (async () => {
      while (!exited) {
        await installation.scheduler.tick();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    exited = true;
    await driver;
    await settle();
    return { code, stdout, stderr };
  };
  worlds.push(self);
  return self;
}

/** A world whose first night is over and whose remediator has found out what it may do. */
export async function ready(options: Parameters<typeof world>[0] = {}): Promise<World> {
  const made = await world(options);
  await made.night("full");
  await until(async () => {
    const connection = (await made.api("/remediation")).body.connections[0];
    return connection.declared === "read-only" || connection.checkedAt !== null;
  });
  return made;
}
