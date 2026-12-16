import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readSettings, type Role, SettingsError } from "../src/settings.ts";

const DB = "postgres://lr:secret@db:5432/lr";
const TOKEN = "0123456789abcdef-token";

function problems(role: Role, env: Record<string, string>): string[] {
  try {
    readSettings(role, env);
    return [];
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return error.problems;
  }
}

describe("start-up settings", () => {
  test("one process: a database, a control repo and API tokens are all it needs", () => {
    const settings = readSettings("all", {
      LR_DATABASE_URL: DB,
      LR_CONTROL_REPO: "https://github.com/acme/control",
      LR_GITHUB_TOKEN: "ghp_x",
      LR_API_TOKENS: `ci:${TOKEN}, dashboard:${TOKEN}2`,
    });
    expect(settings).toMatchObject({
      role: "all",
      databaseUrl: DB,
      controlRepo: "https://github.com/acme/control",
      github: { kind: "token", token: "ghp_x" },
      apiTokens: [
        { name: "ci", token: TOKEN },
        { name: "dashboard", token: `${TOKEN}2` },
      ],
      host: "0.0.0.0",
      port: 8080,
      workerConcurrency: 4,
      providerPointsPerMinute: 700,
      isolation: "sandbox",
      logLevel: "info",
    });
  });

  test("every problem is reported at once, in words an operator can act on", () => {
    expect(problems("all", { LR_PORT: "eighty", LR_ISOLATION: "none", LR_GITHUB_APP_ID: "12", LR_API_TOKENS: "ci:short" })).toEqual([
      "LR_DATABASE_URL: required. The PostgreSQL database, as postgres://user:password@host:5432/database.",
      'LR_PORT: "eighty" is not a whole number between 0 and 65535.',
      'LR_ISOLATION: "none" is not one of process, sandbox.',
      "LR_CONTROL_REPO: required. The control repo: the URL of a repository, or a directory.",
      "LR_GITHUB_PRIVATE_KEY (or LR_GITHUB_PRIVATE_KEY_FILE): required together with LR_GITHUB_APP_ID.",
      "LR_API_TOKENS: each entry is name:token, with a token of at least 16 characters.",
    ]);
    expect(problems("all", { LR_DATABASE_URL: "mysql://db/lr", LR_CONTROL_REPO: "/control" })).toEqual([
      "LR_DATABASE_URL: must start with postgres:// or postgresql://.",
      "LR_API_TOKENS (or LR_API_TOKENS_FILE): required. The tokens the API accepts, as name:token, separated by commas or line breaks.",
    ]);
  });

  test("secrets can come from files, and an App key survives being squeezed into one line", () => {
    const dir = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(dir, "db"), `${DB}\n`);
    writeFileSync(join(dir, "tokens"), `# one per line\nci:${TOKEN}\n\nops:${TOKEN}3\n`);
    const settings = readSettings("all", {
      LR_DATABASE_URL_FILE: join(dir, "db"),
      LR_API_TOKENS_FILE: join(dir, "tokens"),
      LR_CONTROL_REPO: "/control",
      LR_GITHUB_APP_ID: "12",
      LR_GITHUB_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----",
      LR_GITHUB_INSTALLATION_ID: "99",
    });
    expect(settings.databaseUrl).toBe(DB);
    expect(settings.apiTokens.map((token) => token.name)).toEqual(["ci", "ops"]);
    expect(settings.github).toEqual({
      kind: "app",
      appId: "12",
      installationId: "99",
      privateKey: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    });
    expect(
      problems("all", { LR_DATABASE_URL_FILE: join(dir, "missing"), LR_CONTROL_REPO: "/control", LR_API_TOKENS: `ci:${TOKEN}` })[0],
    ).toBe(`LR_DATABASE_URL_FILE: ${join(dir, "missing")} cannot be read (ENOENT).`);
  });

  test("provider credentials are accepted only where a scheduler runs", () => {
    const base = { LR_DATABASE_URL: DB, LR_INTERNAL_TOKEN: TOKEN };
    expect(problems("worker", { ...base, LR_BROKER_URL: "http://scheduler:8080", LR_GITHUB_TOKEN: "ghp_x" })).toEqual([
      "A worker must not be given provider credentials (LR_GITHUB_*): it gets a token per job from the scheduler.",
    ]);
    expect(
      problems("api", { LR_DATABASE_URL: DB, LR_API_TOKENS: `ci:${TOKEN}`, LR_GITHUB_APP_ID: "1", LR_GITHUB_PRIVATE_KEY: "key" }),
    ).toEqual(["The api role must not be given provider credentials (LR_GITHUB_*): it never talks to the provider."]);
    expect(problems("worker", { LR_DATABASE_URL: DB })).toEqual([
      "LR_BROKER_URL: required. Where a scheduler listens, for example http://scheduler:8080.",
      "LR_INTERNAL_TOKEN: required. The secret workers and schedulers share.",
    ]);
    expect(problems("scheduler", { LR_DATABASE_URL: DB, LR_CONTROL_REPO: "/control", LR_GITHUB_TOKEN: "ghp_x" })).toEqual([
      "LR_INTERNAL_TOKEN: required. The secret workers and schedulers share.",
    ]);
    expect(problems("scheduler", { ...base, LR_CONTROL_REPO: "/control", LR_GITHUB_TOKEN: "ghp_x", LR_INTERNAL_TOKEN: "short" })).toEqual([
      "LR_INTERNAL_TOKEN: must be at least 16 characters.",
    ]);
    // The roles that need little, need little.
    expect(readSettings("migrate", { LR_DATABASE_URL: DB }).role).toBe("migrate");
    expect(readSettings("api", { LR_DATABASE_URL: DB, LR_API_TOKENS: `ci:${TOKEN}` }).apiTokens.length).toBe(1);
    expect(
      readSettings("worker", { ...base, LR_BROKER_URL: "http://scheduler:8080", LR_WORKER_CONCURRENCY: "12", LR_ISOLATION: "process" }),
    ).toMatchObject({ workerConcurrency: 12, isolation: "process", brokerUrl: "http://scheduler:8080" });
  });
});
