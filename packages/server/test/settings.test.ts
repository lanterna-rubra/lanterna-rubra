import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseConfiguration } from "@lanterna-rubra/declarative";

import { MOVED_SETTINGS, type MovedVariable, movedWarnings } from "../src/moved.ts";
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

describe("secrets for recipes", () => {
  const all = { LR_DATABASE_URL: DB, LR_CONTROL_REPO: "/control", LR_API_TOKENS: `ci:${TOKEN}` };
  const worker = { LR_DATABASE_URL: DB, LR_BROKER_URL: "http://scheduler:8080", LR_INTERNAL_TOKEN: TOKEN };

  test("are read where recipes run, from the variables under the prefix and from nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(dir, "jira"), "from-a-file\n");
    const given = { LR_SECRET_SONAR_TOKEN: "abc", LR_SECRET_JIRA_TOKEN_FILE: join(dir, "jira"), SONAR_PASSWORD: "not under the prefix" };
    for (const settings of [readSettings("worker", { ...worker, ...given }), readSettings("all", { ...all, ...given })])
      expect(settings.recipeSecrets).toEqual({ SONAR_TOKEN: "abc", JIRA_TOKEN: "from-a-file" });
    expect(readSettings("worker", worker).recipeSecrets).toEqual({});
    // No setting of the server's own is among them, whatever a recipe declares.
    expect(Object.keys(readSettings("all", { ...all, LR_SECRET_X: "y" }).recipeSecrets)).toEqual(["X"]);
  });

  test("a secret that cannot be read, or is named as none can be, stops the start", () => {
    expect(problems("worker", { ...worker, LR_SECRET_GONE_FILE: "/nowhere/at/all", LR_SECRET_lower: "x" })).toEqual([
      "LR_SECRET_lower: the name of a secret must be upper-case letters, digits and underscores, starting with a letter, at most 64 characters.",
      "LR_SECRET_GONE_FILE: /nowhere/at/all cannot be read (ENOENT).",
    ]);
  });

  test("a role that runs no recipe refuses to be given one", () => {
    const api = { LR_DATABASE_URL: DB, LR_API_TOKENS: `ci:${TOKEN}` };
    expect(problems("api", { ...api, LR_SECRET_SONAR_TOKEN: "abc", LR_SECRET_A_FILE: "/run/secrets/a" })).toEqual([
      "The api role must not be given secrets for recipes (LR_SECRET_A_FILE, LR_SECRET_SONAR_TOKEN): it runs no recipe. Give them to the workers alone.",
    ]);
    const scheduler = { LR_DATABASE_URL: DB, LR_CONTROL_REPO: "/control", LR_INTERNAL_TOKEN: TOKEN, LR_GITHUB_TOKEN: "ghp_x" };
    expect(problems("scheduler", scheduler)).toEqual([]);
    expect(problems("scheduler", { ...scheduler, LR_SECRET_SONAR_TOKEN: "abc" })[0]).toStartWith("The scheduler role must not be given");
    expect(problems("remediator", { ...scheduler, LR_SECRET_SONAR_TOKEN: "abc" }).join("\n")).toContain(
      "The remediator role must not be given",
    );
    // Set and empty is not given.
    expect(problems("api", { ...api, LR_SECRET_SONAR_TOKEN: " " })).toEqual([]);
    // Migrating reads the database and nothing else: what the pod around it was given is not its matter.
    expect(readSettings("migrate", { LR_DATABASE_URL: DB, LR_SECRET_SONAR_TOKEN: "abc" }).recipeSecrets).toEqual({});
  });
});

describe("metrics and traces", () => {
  const api = { LR_DATABASE_URL: DB, LR_API_TOKENS: `ci:${TOKEN}` };

  test("are off unless asked for", () => {
    const settings = readSettings("api", api);
    expect(settings.metricsPort).toBeUndefined();
    expect(settings.tracing).toBeUndefined();
    // How many jobs to trace says nothing without somewhere to send them.
    expect(readSettings("api", { ...api, LR_TRACE_JOB_RATIO: "1", OTEL_SERVICE_NAME: "lr" }).tracing).toBeUndefined();
  });

  test("a port for the metrics, and a collector under the names OpenTelemetry gave", () => {
    expect(readSettings("api", { ...api, LR_METRICS_PORT: "9464" }).metricsPort).toBe(9464);
    expect(readSettings("api", { ...api, LR_METRICS_PORT: "0" }).metricsPort).toBe(0);
    expect(readSettings("api", { ...api, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/" }).tracing).toEqual({
      endpoint: "http://collector:4318",
      serviceName: "lanterna-rubra",
      jobRatio: 0.01,
    });
    const dir = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(dir, "headers"), "authorization=Bearer%20abc,x-scope-orgid=platform\n");
    expect(
      readSettings("worker", {
        LR_DATABASE_URL: DB,
        LR_BROKER_URL: "http://scheduler:8080",
        LR_INTERNAL_TOKEN: TOKEN,
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.com",
        OTEL_EXPORTER_OTLP_HEADERS_FILE: join(dir, "headers"),
        OTEL_SERVICE_NAME: "standards",
        OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=production,team=platform",
        LR_TRACE_JOB_RATIO: "0.25",
      }).tracing,
    ).toEqual({
      endpoint: "https://otlp.example.com",
      serviceName: "standards",
      jobRatio: 0.25,
      headers: { authorization: "Bearer abc", "x-scope-orgid": "platform" },
      resource: { "deployment.environment": "production", team: "platform" },
    });
  });

  test("what cannot be meant is refused, in words", () => {
    expect(
      problems("api", {
        ...api,
        LR_METRICS_PORT: "metrics",
        LR_TRACE_JOB_RATIO: "2",
        OTEL_EXPORTER_OTLP_ENDPOINT: "collector:4317",
        OTEL_EXPORTER_OTLP_HEADERS: "authorization",
        OTEL_RESOURCE_ATTRIBUTES: "=x",
      }),
    ).toEqual([
      'LR_METRICS_PORT: "metrics" is not a whole number between 0 and 65535.',
      'LR_TRACE_JOB_RATIO: "2" is not a number between 0 and 1.',
      "OTEL_EXPORTER_OTLP_ENDPOINT: must be the address of a collector that takes OTLP over HTTP: http://collector:4318.",
      "OTEL_EXPORTER_OTLP_HEADERS: written name=value, separated by commas.",
      "OTEL_RESOURCE_ATTRIBUTES: written name=value, separated by commas.",
    ]);
  });
});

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
      workerStopSeconds: 90,
      providerPointsPerMinute: 700,
      isolation: "process",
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
    ).toEqual([
      "The api role must not be given provider credentials (LR_GITHUB_*): it never reads from the provider. Sign-in has its own, LR_SIGNIN_GITHUB_*, which can read nothing.",
    ]);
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
      readSettings("worker", {
        ...base,
        LR_BROKER_URL: "http://scheduler:8080",
        LR_WORKER_CONCURRENCY: "12",
        LR_WORKER_STOP_SECONDS: "570",
        LR_ISOLATION: "process",
      }),
    ).toMatchObject({ workerConcurrency: 12, workerStopSeconds: 570, isolation: "process", brokerUrl: "http://scheduler:8080" });
  });

  test("the remediator needs an App that may write — its own, or the one that reads — and nobody else is given the key for writing", () => {
    const base = { LR_DATABASE_URL: DB };
    // The App that reads serves; a personal token never writes.
    expect(readSettings("remediator", { ...base, LR_GITHUB_APP_ID: "1", LR_GITHUB_PRIVATE_KEY: "key" }).github).toMatchObject({
      kind: "app",
    });
    expect(problems("remediator", { ...base, LR_GITHUB_TOKEN: "ghp_x" }).join(" ")).toContain(
      "The remediator needs a GitHub App that may write",
    );
    expect(problems("remediator", base).join(" ")).toContain("The remediator needs a GitHub App that may write");
    // An App of its own, with its key from a file.
    const directory = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(directory, "write.pem"), "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n");
    const own = readSettings("remediator", {
      ...base,
      LR_GITHUB_WRITE_APP_ID: "2",
      LR_GITHUB_WRITE_PRIVATE_KEY_FILE: join(directory, "write.pem"),
      LR_GITHUB_WRITE_INSTALLATION_ID: "77",
    });
    expect(own.githubWrite).toMatchObject({ kind: "app", appId: "2", installationId: "77" });
    expect(own.githubWrite?.privateKey).toContain("BEGIN RSA PRIVATE KEY");
    expect(own.github).toBeUndefined();
    // Half of it is a mistake, said as one.
    expect(problems("remediator", { ...base, LR_GITHUB_WRITE_APP_ID: "2" })).toContain(
      "LR_GITHUB_WRITE_PRIVATE_KEY (or LR_GITHUB_WRITE_PRIVATE_KEY_FILE): required together with LR_GITHUB_WRITE_APP_ID.",
    );
    expect(problems("remediator", { ...base, LR_GITHUB_WRITE_PRIVATE_KEY: "key" })).toContain(
      "LR_GITHUB_WRITE_APP_ID: required together with LR_GITHUB_WRITE_PRIVATE_KEY.",
    );
    // No other role may hold it.
    for (const role of ["scheduler", "worker", "api"] as const) {
      expect(problems(role, { ...base, LR_GITHUB_WRITE_APP_ID: "2", LR_GITHUB_WRITE_PRIVATE_KEY: "key" }).join(" ")).toContain(
        `The ${role} role must not be given the credentials for writing (LR_GITHUB_WRITE_*): only the remediator writes.`,
      );
    }
  });

  test("Azure DevOps: a service principal in place of a token — its directory, its id, and a secret or a certificate", () => {
    const base = { LR_DATABASE_URL: DB };
    const scheduler = { ...base, LR_CONTROL_REPO: "/control", LR_INTERNAL_TOKEN: TOKEN };
    const directory = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(directory, "certificate.pem"), "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
    const principal = { LR_AZURE_DEVOPS_TENANT_ID: "tenant", LR_AZURE_DEVOPS_CLIENT_ID: "client" };

    const reads = readSettings("scheduler", { ...scheduler, ...principal, LR_AZURE_DEVOPS_CLIENT_SECRET: "s3cret" });
    expect(reads.azureDevOps).toEqual({ kind: "principal", tenantId: "tenant", clientId: "client", clientSecret: "s3cret" });
    expect(reads.azureDevOpsLoginUrl).toBeUndefined();
    expect(readSettings("scheduler", { ...scheduler, LR_AZURE_DEVOPS_LOGIN_URL: "https://login.example/" }).azureDevOpsLoginUrl).toBe(
      "https://login.example",
    );

    // A certificate is a file, with its key; the remediator's principal is another, under its own names.
    const writes = readSettings("remediator", {
      ...base,
      LR_AZURE_DEVOPS_WRITE_TENANT_ID: "tenant",
      LR_AZURE_DEVOPS_WRITE_CLIENT_ID: "writer",
      LR_AZURE_DEVOPS_WRITE_CERTIFICATE_FILE: join(directory, "certificate.pem"),
    });
    expect(writes.azureDevOpsWrite).toEqual({
      kind: "principal",
      tenantId: "tenant",
      clientId: "writer",
      certificate: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
    });

    // One kind of credential at a time, and all of a principal.
    expect(
      problems("scheduler", { ...scheduler, ...principal, LR_AZURE_DEVOPS_CLIENT_SECRET: "s3cret", LR_AZURE_DEVOPS_TOKEN: "pat" }),
    ).toEqual([
      "LR_AZURE_DEVOPS_TOKEN and a service principal (LR_AZURE_DEVOPS_TENANT_ID, LR_AZURE_DEVOPS_CLIENT_ID) are both given: one kind of credential at a time.",
    ]);
    expect(problems("scheduler", { ...scheduler, LR_AZURE_DEVOPS_CLIENT_SECRET: "s3cret" })).toEqual([
      "LR_AZURE_DEVOPS_TENANT_ID: required for a service principal. The directory (tenant) it is of.",
      "LR_AZURE_DEVOPS_CLIENT_ID: required for a service principal. Its application (client) id.",
    ]);
    expect(problems("scheduler", { ...scheduler, ...principal })).toEqual([
      "A service principal signs in with LR_AZURE_DEVOPS_CLIENT_SECRET or with LR_AZURE_DEVOPS_CERTIFICATE_FILE: one of them is required.",
    ]);
    expect(
      problems("scheduler", {
        ...scheduler,
        ...principal,
        LR_AZURE_DEVOPS_CLIENT_SECRET: "s3cret",
        LR_AZURE_DEVOPS_CERTIFICATE_FILE: join(directory, "certificate.pem"),
      }),
    ).toEqual([
      "A service principal signs in with LR_AZURE_DEVOPS_CLIENT_SECRET or with LR_AZURE_DEVOPS_CERTIFICATE_FILE: one of them, not both.",
    ]);
    // A principal that is not whole is one mistake for a remediator, not two.
    expect(
      problems("remediator", { ...base, LR_AZURE_DEVOPS_WRITE_TENANT_ID: "tenant", LR_AZURE_DEVOPS_WRITE_CLIENT_SECRET: "s3cret" }),
    ).toEqual(["LR_AZURE_DEVOPS_WRITE_CLIENT_ID: required for a service principal. Its application (client) id."]);

    // The roles are as for a token: only the remediator holds the one that writes, a worker and the API none.
    const writer = {
      LR_AZURE_DEVOPS_WRITE_TENANT_ID: "tenant",
      LR_AZURE_DEVOPS_WRITE_CLIENT_ID: "writer",
      LR_AZURE_DEVOPS_WRITE_CLIENT_SECRET: "s3cret",
    };
    expect(problems("scheduler", { ...scheduler, ...writer })).toEqual([
      "The scheduler role must not be given the service principal that writes to Azure DevOps (LR_AZURE_DEVOPS_WRITE_*): only the remediator writes.",
    ]);
    expect(
      problems("worker", {
        ...base,
        LR_BROKER_URL: "http://scheduler:8080",
        LR_INTERNAL_TOKEN: TOKEN,
        ...principal,
        LR_AZURE_DEVOPS_CLIENT_SECRET: "s3cret",
      }),
    ).toEqual([
      "A worker must not be given provider credentials (LR_AZURE_DEVOPS_TENANT_ID, LR_AZURE_DEVOPS_CLIENT_ID): it gets a token per job from the scheduler.",
    ]);
  });

  test("Azure DevOps: a token that reads for the scheduler, one that writes for the remediator, and neither for anybody else", () => {
    const base = { LR_DATABASE_URL: DB };
    const scheduler = { ...base, LR_CONTROL_REPO: "/control", LR_INTERNAL_TOKEN: TOKEN };
    const directory = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(directory, "read"), "read-token\n");
    writeFileSync(join(directory, "write"), "write-token\n");

    const reads = readSettings("scheduler", { ...scheduler, LR_AZURE_DEVOPS_TOKEN_FILE: join(directory, "read") });
    expect(reads.azureDevOps).toEqual({ kind: "token", token: "read-token" });
    expect(reads.azureDevOpsWrite).toBeUndefined();
    expect(reads.azureDevOpsRequestsPerMinute).toBe(600);
    expect(reads.azureDevOpsUrl).toBeUndefined();
    expect(readSettings("scheduler", { ...scheduler, LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE: "0" }).azureDevOpsRequestsPerMinute).toBe(0);

    // The token that writes is enough for a remediator that writes to Azure DevOps alone.
    const writes = readSettings("remediator", { ...base, LR_AZURE_DEVOPS_WRITE_TOKEN_FILE: join(directory, "write") });
    expect(writes.azureDevOpsWrite).toEqual({ kind: "token", token: "write-token" });
    expect(writes.azureDevOps).toBeUndefined();
    // The token that reads is not one that writes.
    expect(problems("remediator", { ...base, LR_AZURE_DEVOPS_TOKEN: "read-token" }).join(" ")).toContain("LR_AZURE_DEVOPS_WRITE_TOKEN");
    // One process for everything holds both.
    const all = readSettings("all", {
      ...base,
      LR_CONTROL_REPO: "/control",
      LR_API_TOKENS: `ci:${TOKEN}`,
      LR_AZURE_DEVOPS_TOKEN: "read-token",
      LR_AZURE_DEVOPS_WRITE_TOKEN: "write-token",
    });
    expect([all.azureDevOps, all.azureDevOpsWrite]).toEqual([
      { kind: "token", token: "read-token" },
      { kind: "token", token: "write-token" },
    ]);

    // No other role may hold the one that writes, and neither a worker nor the API holds any.
    for (const role of ["scheduler", "worker", "api"] as const) {
      expect(problems(role, { ...base, LR_AZURE_DEVOPS_WRITE_TOKEN: "write-token" }).join(" ")).toContain(
        `The ${role} role must not be given the token that writes to Azure DevOps (LR_AZURE_DEVOPS_WRITE_TOKEN): only the remediator writes.`,
      );
    }
    expect(
      problems("worker", { ...base, LR_BROKER_URL: "http://scheduler:8080", LR_INTERNAL_TOKEN: TOKEN, LR_AZURE_DEVOPS_TOKEN: "x" }),
    ).toEqual(["A worker must not be given provider credentials (LR_AZURE_DEVOPS_TOKEN): it gets a token per job from the scheduler."]);
    expect(problems("api", { ...base, LR_API_TOKENS: `ci:${TOKEN}`, LR_AZURE_DEVOPS_TOKEN: "x" })).toEqual([
      "The api role must not be given provider credentials (LR_AZURE_DEVOPS_TOKEN): it never reads from the provider.",
    ]);
  });

  test("sign-in through GitHub: the App's client id and secret, and the address people use", () => {
    const base = { LR_DATABASE_URL: DB, LR_API_TOKENS: `ci:${TOKEN}` };
    // Nothing set: only tokens, a week at most, half a day idle, members allowed.
    expect(readSettings("api", base)).toMatchObject({
      signInUsers: [],
      signInOrganizationMembers: true,
      sessionIdleMinutes: 720,
      sessionMaxHours: 168,
    });
    expect(readSettings("api", base).githubSignIn).toBeUndefined();

    const directory = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(directory, "secret"), "the-client-secret\n");
    // The api role holds these — they read no repository — while it still refuses the App's key.
    const settings = readSettings("api", {
      ...base,
      LR_PUBLIC_URL: "https://lanterna.example.com/",
      LR_SIGNIN_GITHUB_CLIENT_ID: "Iv23abc",
      LR_SIGNIN_GITHUB_CLIENT_SECRET_FILE: join(directory, "secret"),
      LR_SIGNIN_USERS: "octocat, hubot\nmona-lisa",
      LR_SIGNIN_ORG_MEMBERS: "false",
      LR_SESSION_IDLE_MINUTES: "30",
      LR_SESSION_MAX_HOURS: "8",
    });
    expect(settings).toMatchObject({
      publicUrl: "https://lanterna.example.com",
      githubSignIn: { clientId: "Iv23abc", clientSecret: "the-client-secret" },
      signInUsers: ["octocat", "hubot", "mona-lisa"],
      signInOrganizationMembers: false,
      sessionIdleMinutes: 30,
      sessionMaxHours: 8,
    });

    expect(problems("api", { ...base, LR_SIGNIN_GITHUB_CLIENT_ID: "Iv23abc" })).toEqual([
      "LR_SIGNIN_GITHUB_CLIENT_SECRET (or LR_SIGNIN_GITHUB_CLIENT_SECRET_FILE): required together with LR_SIGNIN_GITHUB_CLIENT_ID.",
    ]);
    expect(problems("api", { ...base, LR_SIGNIN_GITHUB_CLIENT_SECRET: "x" })[0]).toStartWith("LR_SIGNIN_GITHUB_CLIENT_ID: required");
    // GitHub sends people back to an exact address: the server must be told which.
    expect(problems("api", { ...base, LR_SIGNIN_GITHUB_CLIENT_ID: "Iv23abc", LR_SIGNIN_GITHUB_CLIENT_SECRET: "x" })[0]).toStartWith(
      "LR_PUBLIC_URL: required for sign-in through GitHub.",
    );
    for (const address of ["lanterna.example.com", "https://lanterna.example.com/ui", "ftp://lanterna.example.com", "https://x.test/?a=1"])
      expect(problems("api", { ...base, LR_PUBLIC_URL: address })[0]).toStartWith("LR_PUBLIC_URL: must be the address");
    expect(problems("api", { ...base, LR_SIGNIN_USERS: "octocat, not_a_login" })[0]).toStartWith('LR_SIGNIN_USERS: "not_a_login"');
    expect(problems("api", { ...base, LR_SIGNIN_ORG_MEMBERS: "yes" })[0]).toStartWith(
      'LR_SIGNIN_ORG_MEMBERS: "yes" is not one of true, false.',
    );
    expect(problems("api", { ...base, LR_SESSION_IDLE_MINUTES: "600", LR_SESSION_MAX_HOURS: "2" })).toEqual([
      "LR_SESSION_IDLE_MINUTES: cannot be longer than LR_SESSION_MAX_HOURS.",
    ]);
  });
});

describe("settings that have moved into the control repo", () => {
  const base = { LR_DATABASE_URL: DB, LR_API_TOKENS: `ci:${TOKEN}`, LR_CONTROL_REPO: "/control", LR_GITHUB_TOKEN: "ghp_x" };
  const read = (body: string) => parseConfiguration(`apiVersion: lanterna-rubra/v1\nkind: Config\n${body}`);

  test("a process knows which of the nine it was given, and still reads each as it did", () => {
    expect(readSettings("all", base).moved).toEqual([]);
    const settings = readSettings("all", {
      ...base,
      LR_BADGES: "true",
      LR_SIGNIN_USERS: "octocat",
      LR_WRITE_REQUESTS_PER_HOUR: "100",
      LR_SESSION_MAX_HOURS: " ",
    });
    expect(settings.moved).toEqual(["LR_WRITE_REQUESTS_PER_HOUR", "LR_SIGNIN_USERS", "LR_BADGES"]);
    expect(settings).toMatchObject({ badges: true, signInUsers: ["octocat"], writeRequestsPerHour: 100, sessionMaxHours: 168 });
    expect(Object.keys(MOVED_SETTINGS)).toHaveLength(9);
  });

  test("the warning names the field, and says whether the variable still decides anything", () => {
    const all = Object.keys(MOVED_SETTINGS) as MovedVariable[];
    // Nothing read yet, or a file without the fields: every variable still holds.
    for (const config of [undefined, read("connections:\n  - id: main\n    provider: github\n    organization: acme\n")]) {
      const said = movedWarnings(all, config);
      expect(said).toHaveLength(9);
      for (const [index, variable] of all.entries())
        expect(said[index]).toStartWith(
          `${variable} is set. This setting is now ${MOVED_SETTINGS[variable]} in the control repo's lanterna-rubra.yml`,
        );
    }
    const written = read(
      "connections:\n  - id: main\n    provider: github\n    organization: acme\n    pacePerMinute: 300\n" +
        "  - id: ado\n    provider: azure-devops\n    organization: contoso\n    project: p\n" +
        "remediation:\n  requestsPerMinute: 30\n" +
        "access:\n  signIn:\n    users: []\n  badges: false\n",
    );
    const used = (variable: MovedVariable) => !(movedWarnings([variable], written)[0] as string).includes("and not used");
    expect(Object.fromEntries(all.map((variable) => [variable, used(variable)]))).toEqual({
      // Every connection at GitHub has a pace; the one at Azure DevOps has none.
      LR_PROVIDER_POINTS_PER_MINUTE: false,
      LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE: true,
      LR_WRITE_REQUESTS_PER_MINUTE: false,
      LR_WRITE_REQUESTS_PER_HOUR: true,
      // Written as empty and as false is written.
      LR_SIGNIN_USERS: false,
      LR_SIGNIN_ORG_MEMBERS: true,
      LR_SESSION_IDLE_MINUTES: true,
      LR_SESSION_MAX_HOURS: true,
      LR_BADGES: false,
    });
    expect(movedWarnings(["LR_BADGES"], written)[0]).toStartWith(
      "LR_BADGES is set, and not used: the control repo's lanterna-rubra.yml has access.badges",
    );
    expect(movedWarnings([], written)).toEqual([]);
  });
});

describe("certificate authorities of the organization's own", () => {
  const all = { LR_DATABASE_URL: DB, LR_CONTROL_REPO: "/control", LR_API_TOKENS: `ci:${TOKEN}` };
  const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

  test("the file the runtime was told to read is checked at start, and its certificates are counted", () => {
    const dir = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(dir, "ca.pem"), `${PEM}${PEM}`);
    expect(readSettings("all", { ...all, NODE_EXTRA_CA_CERTS: join(dir, "ca.pem") }).extraCertificates).toEqual({
      file: join(dir, "ca.pem"),
      count: 2,
    });
    // Not given, or given as nothing — which is what a deployment file does with a value that is not set.
    expect(readSettings("all", all).extraCertificates).toBeUndefined();
    expect(readSettings("all", { ...all, NODE_EXTRA_CA_CERTS: "" }).extraCertificates).toBeUndefined();
  });

  test("one that cannot be read, or holds no certificate, stops the start: the runtime would say nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "lr-settings-"));
    writeFileSync(join(dir, "empty.pem"), "");
    writeFileSync(join(dir, "key.pem"), "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n");
    expect(problems("all", { ...all, NODE_EXTRA_CA_CERTS: "/nowhere/ca.pem" })).toEqual([
      "NODE_EXTRA_CA_CERTS: /nowhere/ca.pem cannot be read (ENOENT). It names the PEM file of the certificate authorities to trust besides the public ones.",
    ]);
    for (const file of ["empty.pem", "key.pem"])
      expect(
        problems("worker", {
          LR_DATABASE_URL: DB,
          LR_BROKER_URL: "http://s:8080",
          LR_INTERNAL_TOKEN: TOKEN,
          NODE_EXTRA_CA_CERTS: join(dir, file),
        }),
      ).toEqual([
        `NODE_EXTRA_CA_CERTS: ${join(dir, file)} holds no certificate. It must be a PEM file: one or more blocks that begin with -----BEGIN CERTIFICATE-----.`,
      ]);
  });
});
