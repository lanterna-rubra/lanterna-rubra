import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApiToken } from "./api/app.ts";
import type { IsolationLevel } from "./isolation.ts";
import type { LogLevel } from "./log.ts";

export const ROLES = ["api", "scheduler", "worker", "all", "migrate"] as const;
export type Role = (typeof ROLES)[number];

export type GitHubCredentials =
  { kind: "app"; appId: string; privateKey: string; installationId?: string } | { kind: "token"; token: string };

/** Everything a server process is told at start-up. The rest lives in the control repo. */
export interface ServerSettings {
  role: Role;
  databaseUrl: string;
  /** A directory, or the URL of a repository. */
  controlRepo?: string;
  controlRef?: string;
  github?: GitHubCredentials;
  githubApiUrl?: string;
  apiTokens: ApiToken[];
  internalToken?: string;
  brokerUrl?: string;
  host: string;
  port: number;
  workerConcurrency: number;
  /** Provider rate-limit points the installation may spend per minute and connection on repository content. 0: no pacing. */
  providerPointsPerMinute: number;
  isolation: IsolationLevel;
  workDir: string;
  logLevel: LogLevel;
}

/** The start-up settings are wrong. `problems` are complete sentences for the operator. */
export class SettingsError extends Error {
  override readonly name = "SettingsError";
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
  }
}

type Env = Record<string, string | undefined>;

/**
 * Read the bootstrap settings of a role from the environment. Secrets may be given directly or,
 * with a `_FILE` suffix, as the path of a file that holds them — which is how container
 * platforms mount them.
 */
export function readSettings(role: Role, env: Env = process.env): ServerSettings {
  const problems: string[] = [];
  const plain = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === "" ? undefined : value;
  };
  const secret = (name: string): string | undefined => {
    const direct = plain(name);
    if (direct !== undefined) return direct;
    const file = plain(`${name}_FILE`);
    if (file === undefined) return undefined;
    try {
      return readFileSync(file, "utf8").trim();
    } catch (error) {
      problems.push(`${name}_FILE: ${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
      return undefined;
    }
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = plain(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name}: "${raw}" is not a whole number between ${min} and ${max}.`);
      return fallback;
    }
    return value;
  };
  const oneOf = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const raw = plain(name);
    if (raw === undefined) return fallback;
    if (!allowed.includes(raw as T)) {
      problems.push(`${name}: "${raw}" is not one of ${allowed.join(", ")}.`);
      return fallback;
    }
    return raw as T;
  };

  const databaseUrl = secret("LR_DATABASE_URL");
  if (databaseUrl === undefined)
    problems.push("LR_DATABASE_URL: required. The PostgreSQL database, as postgres://user:password@host:5432/database.");
  else if (!/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push("LR_DATABASE_URL: must start with postgres:// or postgresql://.");

  const settings: ServerSettings = {
    role,
    databaseUrl: databaseUrl ?? "",
    apiTokens: [],
    host: plain("LR_HOST") ?? "0.0.0.0",
    port: integer("LR_PORT", 8080, 0, 65_535),
    workerConcurrency: integer("LR_WORKER_CONCURRENCY", 4, 1, 256),
    providerPointsPerMinute: integer("LR_PROVIDER_POINTS_PER_MINUTE", 700, 0, 100_000),
    isolation: oneOf("LR_ISOLATION", ["process", "sandbox"] as const, "sandbox"),
    workDir: plain("LR_WORK_DIR") ?? join(tmpdir(), "lanterna-rubra"),
    logLevel: oneOf("LR_LOG_LEVEL", ["debug", "info", "warn", "error"] as const, "info"),
  };

  const schedules = role === "scheduler" || role === "all";
  const serves = role === "api" || role === "all";

  const controlRepo = plain("LR_CONTROL_REPO");
  if (controlRepo !== undefined) settings.controlRepo = controlRepo;
  else if (schedules) problems.push("LR_CONTROL_REPO: required. The control repo: the URL of a repository, or a directory.");
  const controlRef = plain("LR_CONTROL_REF");
  if (controlRef !== undefined) settings.controlRef = controlRef;

  const appId = plain("LR_GITHUB_APP_ID");
  const privateKey = secret("LR_GITHUB_PRIVATE_KEY");
  const token = secret("LR_GITHUB_TOKEN");
  if (appId !== undefined || privateKey !== undefined) {
    if (appId === undefined) problems.push("LR_GITHUB_APP_ID: required together with LR_GITHUB_PRIVATE_KEY.");
    else if (privateKey === undefined)
      problems.push("LR_GITHUB_PRIVATE_KEY (or LR_GITHUB_PRIVATE_KEY_FILE): required together with LR_GITHUB_APP_ID.");
    else {
      // A key pasted into one environment variable often has its line breaks escaped.
      settings.github = { kind: "app", appId, privateKey: privateKey.replaceAll("\\n", "\n") };
      const installationId = plain("LR_GITHUB_INSTALLATION_ID");
      if (installationId !== undefined) settings.github.installationId = installationId;
    }
  } else if (token !== undefined) {
    settings.github = { kind: "token", token };
  }
  const githubApiUrl = plain("LR_GITHUB_API_URL");
  if (githubApiUrl !== undefined) settings.githubApiUrl = githubApiUrl.replace(/\/+$/, "");

  const tokens = secret("LR_API_TOKENS");
  for (const entry of (tokens ?? "").split(/[\n,]/)) {
    const item = entry.trim();
    if (item === "" || item.startsWith("#")) continue;
    const separator = item.indexOf(":");
    const name = separator > 0 ? item.slice(0, separator).trim() : "";
    const value = separator > 0 ? item.slice(separator + 1).trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || value.length < 16) {
      problems.push("LR_API_TOKENS: each entry is name:token, with a token of at least 16 characters.");
      break;
    }
    settings.apiTokens.push({ name, token: value });
  }
  if (serves && tokens === undefined)
    problems.push(
      "LR_API_TOKENS (or LR_API_TOKENS_FILE): required. The tokens the API accepts, as name:token, separated by commas or line breaks.",
    );

  const internalToken = secret("LR_INTERNAL_TOKEN");
  if (internalToken !== undefined) {
    if (internalToken.length < 16) problems.push("LR_INTERNAL_TOKEN: must be at least 16 characters.");
    settings.internalToken = internalToken;
  }
  const brokerUrl = plain("LR_BROKER_URL");
  if (brokerUrl !== undefined) settings.brokerUrl = brokerUrl;
  if (role === "worker") {
    if (brokerUrl === undefined) problems.push("LR_BROKER_URL: required. Where a scheduler listens, for example http://scheduler:8080.");
    if (internalToken === undefined) problems.push("LR_INTERNAL_TOKEN: required. The secret workers and schedulers share.");
    if (settings.github !== undefined)
      problems.push("A worker must not be given provider credentials (LR_GITHUB_*): it gets a token per job from the scheduler.");
  }
  if (role === "api" && settings.github !== undefined)
    problems.push("The api role must not be given provider credentials (LR_GITHUB_*): it never talks to the provider.");
  if (role === "scheduler" && internalToken === undefined)
    problems.push("LR_INTERNAL_TOKEN: required. The secret workers and schedulers share.");

  if (problems.length > 0) throw new SettingsError(problems);
  return settings;
}
