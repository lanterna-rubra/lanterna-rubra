import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EXTRA_CERTIFICATES_VARIABLE, readSecrets, SECRET_ENV_PREFIX, type Secrets, withoutTrailingSlashes } from "@lanterna-rubra/core";

import type { ApiToken } from "./api/app.ts";
import type { IsolationLevel } from "./evaluation/isolation.ts";
import type { LogLevel } from "./log.ts";
import { MOVED_SETTINGS, type MovedVariable } from "./moved.ts";
import { parsePairs } from "./telemetry/otlp.ts";

export const ROLES = ["api", "scheduler", "worker", "remediator", "all", "migrate"] as const;
export type Role = (typeof ROLES)[number];

/**
 * How Azure DevOps is asked: with a personal access token, which is somebody's, or as a service
 * principal of Microsoft Entra ID, which is nobody's and whose tokens last about an hour.
 */
export type AzureDevOpsCredentials =
  | { kind: "token"; token: string }
  | {
      kind: "principal";
      tenantId: string;
      clientId: string;
      /** A client secret. This, or a certificate. */
      clientSecret?: string;
      /** A certificate with its private key, as PEM. */
      certificate?: string;
    };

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
  /** A second GitHub App, for writing alone. Read by the remediator and by nothing else. */
  githubWrite?: Extract<GitHubCredentials, { kind: "app" }>;
  githubApiUrl?: string;
  /** What Azure DevOps is read with. */
  azureDevOps?: AzureDevOpsCredentials;
  /** What writes to Azure DevOps. Read by the remediator and by nothing else. */
  azureDevOpsWrite?: AzureDevOpsCredentials;
  /** Where Azure DevOps is, when it is not `https://dev.azure.com`: a stand-in, for a test. */
  azureDevOpsUrl?: string;
  /** Where Microsoft Entra ID is, when it is not `https://login.microsoftonline.com`: another cloud's, or a stand-in. */
  azureDevOpsLoginUrl?: string;
  apiTokens: ApiToken[];
  /** The address people reach the server at, e.g. https://lanterna.example.com. */
  publicUrl?: string;
  /** Sign-in through GitHub: the client id and secret of the GitHub App. */
  githubSignIn?: { clientId: string; clientSecret: string };
  /** Logins that may sign in whether or not they are members of a connected organization. */
  signInUsers: string[];
  /** Whether members of the connected organizations may sign in. */
  signInOrganizationMembers: boolean;
  sessionIdleMinutes: number;
  sessionMaxHours: number;
  /** Serve score badges without sign-in, at addresses that cannot be guessed. */
  badges: boolean;
  internalToken?: string;
  brokerUrl?: string;
  host: string;
  port: number;
  /** Where `GET /metrics` is served. Unset: nowhere, and nothing is counted. */
  metricsPort?: number;
  /** Where spans are sent, over OTLP. Unset: nothing is traced. */
  tracing?: {
    endpoint: string;
    headers?: Record<string, string>;
    serviceName: string;
    resource?: Record<string, string>;
    /** The share of jobs whose spans are exported though nothing went wrong with them. */
    jobRatio: number;
  };
  workerConcurrency: number;
  /** How long a worker that is asked to stop goes on with what it holds, before it gives the rest back. */
  workerStopSeconds: number;
  /** Provider rate-limit points the installation may spend per minute and connection on repository content. 0: no pacing. */
  providerPointsPerMinute: number;
  /** Requests for repository content the installation may make per minute and connection at Azure DevOps. 0: no pacing. */
  azureDevOpsRequestsPerMinute: number;
  /** Requests that create content the remediator makes on one connection, at most: in a minute and in an hour. */
  writeRequestsPerMinute: number;
  writeRequestsPerHour: number;
  isolation: IsolationLevel;
  workDir: string;
  logLevel: LogLevel;
  /**
   * Secrets for recipes, by name: what `LR_SECRET_<NAME>` holds. Read by the roles that run
   * recipes, and by nothing else; a recipe is handed the ones it declares.
   */
  recipeSecrets: Secrets;
  /** The variables this process was given whose setting is now a field of the control repo's file. */
  moved: MovedVariable[];
  /**
   * Certificate authorities besides the ones the runtime carries: the file it was told to read
   * them from when it started, and how many certificates the file holds.
   */
  extraCertificates?: { file: string; count: number };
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
/** The variables a credential of Azure DevOps came from, for a message. */
const azureNamed = (credentials: AzureDevOpsCredentials): string =>
  credentials.kind === "token" ? "LR_AZURE_DEVOPS_TOKEN" : "LR_AZURE_DEVOPS_TENANT_ID, LR_AZURE_DEVOPS_CLIENT_ID";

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

  // The runtime reads this file itself, when it starts, and says nothing of one it cannot read:
  // every request would then fail on a certificate, with nothing to say why. So it is checked here.
  const certificatesFile = plain(EXTRA_CERTIFICATES_VARIABLE);
  let extraCertificates: ServerSettings["extraCertificates"];
  if (certificatesFile !== undefined) {
    try {
      const count = readFileSync(certificatesFile, "utf8").split("-----BEGIN CERTIFICATE-----").length - 1;
      if (count === 0)
        problems.push(
          `${EXTRA_CERTIFICATES_VARIABLE}: ${certificatesFile} holds no certificate. It must be a PEM file: one or more blocks that begin with -----BEGIN CERTIFICATE-----.`,
        );
      else extraCertificates = { file: certificatesFile, count };
    } catch (error) {
      problems.push(
        `${EXTRA_CERTIFICATES_VARIABLE}: ${certificatesFile} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}). It names the PEM file of the certificate authorities to trust besides the public ones.`,
      );
    }
  }

  const settings: ServerSettings = {
    role,
    databaseUrl: databaseUrl ?? "",
    apiTokens: [],
    moved: (Object.keys(MOVED_SETTINGS) as MovedVariable[]).filter((name) => plain(name) !== undefined),
    signInUsers: [],
    signInOrganizationMembers: oneOf("LR_SIGNIN_ORG_MEMBERS", ["true", "false"] as const, "true") === "true",
    sessionIdleMinutes: integer("LR_SESSION_IDLE_MINUTES", 720, 5, 43_200),
    sessionMaxHours: integer("LR_SESSION_MAX_HOURS", 168, 1, 8_760),
    badges: oneOf("LR_BADGES", ["true", "false"] as const, "false") === "true",
    host: plain("LR_HOST") ?? "0.0.0.0",
    port: integer("LR_PORT", 8080, 0, 65_535),
    workerConcurrency: integer("LR_WORKER_CONCURRENCY", 4, 1, 256),
    workerStopSeconds: integer("LR_WORKER_STOP_SECONDS", 90, 1, 86_400),
    providerPointsPerMinute: integer("LR_PROVIDER_POINTS_PER_MINUTE", 700, 0, 100_000),
    azureDevOpsRequestsPerMinute: integer("LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE", 600, 0, 100_000),
    // GitHub refuses more than 80 requests that create content in a minute and 500 in an hour; the defaults stay under both.
    writeRequestsPerMinute: integer("LR_WRITE_REQUESTS_PER_MINUTE", 60, 5, 1_000_000),
    writeRequestsPerHour: integer("LR_WRITE_REQUESTS_PER_HOUR", 400, 5, 1_000_000),
    // Recipes are an organization's own reviewed code: a separate process without credentials is the
    // ordinary level, and the operating system's sandbox is asked for where more is wanted.
    isolation: oneOf("LR_ISOLATION", ["process", "sandbox"] as const, "process"),
    workDir: plain("LR_WORK_DIR") ?? join(tmpdir(), "lanterna-rubra"),
    logLevel: oneOf("LR_LOG_LEVEL", ["debug", "info", "warn", "error"] as const, "info"),
    recipeSecrets: {},
  };

  // Secrets for recipes belong where recipes run, and nowhere else.
  if (role === "worker" || role === "all") {
    const read = readSecrets(env);
    settings.recipeSecrets = read.secrets;
    problems.push(...read.problems);
  } else if (role !== "migrate") {
    const given = Object.keys(env).filter((name) => name.startsWith(SECRET_ENV_PREFIX) && plain(name) !== undefined);
    if (given.length > 0)
      problems.push(
        `The ${role} role must not be given secrets for recipes (${given.sort().join(", ")}): it runs no recipe. Give them to the workers alone.`,
      );
  }

  if (plain("LR_METRICS_PORT") !== undefined) settings.metricsPort = integer("LR_METRICS_PORT", 0, 0, 65_535);

  // Traces go by the names OpenTelemetry gave these settings, so that whatever sets them for
  // the other services of a cluster sets them here.
  const otlpEndpoint = plain("OTEL_EXPORTER_OTLP_ENDPOINT");
  const ratioText = plain("LR_TRACE_JOB_RATIO");
  const jobRatio = ratioText === undefined ? 0.01 : Number(ratioText);
  if (!(jobRatio >= 0 && jobRatio <= 1)) problems.push(`LR_TRACE_JOB_RATIO: "${ratioText}" is not a number between 0 and 1.`);
  if (otlpEndpoint !== undefined) {
    if (!/^https?:\/\//i.test(otlpEndpoint))
      problems.push("OTEL_EXPORTER_OTLP_ENDPOINT: must be the address of a collector that takes OTLP over HTTP: http://collector:4318.");
    const headers = parsePairs(secret("OTEL_EXPORTER_OTLP_HEADERS"));
    if (headers === undefined) problems.push("OTEL_EXPORTER_OTLP_HEADERS: written name=value, separated by commas.");
    const resource = parsePairs(plain("OTEL_RESOURCE_ATTRIBUTES"));
    if (resource === undefined) problems.push("OTEL_RESOURCE_ATTRIBUTES: written name=value, separated by commas.");
    settings.tracing = {
      endpoint: withoutTrailingSlashes(otlpEndpoint),
      serviceName: plain("OTEL_SERVICE_NAME") ?? "lanterna-rubra",
      jobRatio: jobRatio >= 0 && jobRatio <= 1 ? jobRatio : 0,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(resource && Object.keys(resource).length > 0 ? { resource } : {}),
    };
  }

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
  if (githubApiUrl !== undefined) settings.githubApiUrl = withoutTrailingSlashes(githubApiUrl);

  // The remediator writes. It may do so as the same App, or as one of its own — so that the key
  // that can open pull requests is on one machine and nowhere else.
  const remediates = role === "remediator" || role === "all";
  const writeAppId = plain("LR_GITHUB_WRITE_APP_ID");
  const writeKey = secret("LR_GITHUB_WRITE_PRIVATE_KEY");
  if (writeAppId !== undefined || writeKey !== undefined) {
    if (!remediates)
      problems.push(`The ${role} role must not be given the credentials for writing (LR_GITHUB_WRITE_*): only the remediator writes.`);
    else if (writeAppId === undefined) problems.push("LR_GITHUB_WRITE_APP_ID: required together with LR_GITHUB_WRITE_PRIVATE_KEY.");
    else if (writeKey === undefined)
      problems.push("LR_GITHUB_WRITE_PRIVATE_KEY (or LR_GITHUB_WRITE_PRIVATE_KEY_FILE): required together with LR_GITHUB_WRITE_APP_ID.");
    else {
      settings.githubWrite = { kind: "app", appId: writeAppId, privateKey: writeKey.replaceAll("\\n", "\n") };
      const installationId = plain("LR_GITHUB_WRITE_INSTALLATION_ID");
      if (installationId !== undefined) settings.githubWrite.installationId = installationId;
    }
  }

  // Azure DevOps: a token that reads, and one that writes, which the remediator alone is given.
  // Each is a personal access token or a service principal of Microsoft Entra ID, never both.
  const azureCredentials = (names: {
    token: string;
    tenantId: string;
    clientId: string;
    clientSecret: string;
    certificate: string;
  }): AzureDevOpsCredentials | undefined => {
    const token = secret(names.token);
    const tenantId = plain(names.tenantId);
    const clientId = plain(names.clientId);
    const clientSecret = secret(names.clientSecret);
    const certificate = secret(names.certificate);
    if ([tenantId, clientId, clientSecret, certificate].every((value) => value === undefined))
      return token === undefined ? undefined : { kind: "token", token };
    const before = problems.length;
    if (token !== undefined)
      problems.push(
        `${names.token} and a service principal (${names.tenantId}, ${names.clientId}) are both given: one kind of credential at a time.`,
      );
    if (tenantId === undefined) problems.push(`${names.tenantId}: required for a service principal. The directory (tenant) it is of.`);
    if (clientId === undefined) problems.push(`${names.clientId}: required for a service principal. Its application (client) id.`);
    if ((clientSecret === undefined) === (certificate === undefined))
      problems.push(
        `A service principal signs in with ${names.clientSecret} or with ${names.certificate}_FILE: ${clientSecret === undefined ? "one of them is required" : "one of them, not both"}.`,
      );
    if (problems.length > before || tenantId === undefined || clientId === undefined) return undefined;
    return {
      kind: "principal",
      tenantId,
      clientId,
      ...(clientSecret === undefined ? {} : { clientSecret }),
      ...(certificate === undefined ? {} : { certificate: certificate.replaceAll("\\n", "\n") }),
    };
  };
  const azureProblems = problems.length;
  const azureReads = azureCredentials({
    token: "LR_AZURE_DEVOPS_TOKEN",
    tenantId: "LR_AZURE_DEVOPS_TENANT_ID",
    clientId: "LR_AZURE_DEVOPS_CLIENT_ID",
    clientSecret: "LR_AZURE_DEVOPS_CLIENT_SECRET",
    certificate: "LR_AZURE_DEVOPS_CERTIFICATE",
  });
  if (azureReads !== undefined) settings.azureDevOps = azureReads;
  const azureWrites = azureCredentials({
    token: "LR_AZURE_DEVOPS_WRITE_TOKEN",
    tenantId: "LR_AZURE_DEVOPS_WRITE_TENANT_ID",
    clientId: "LR_AZURE_DEVOPS_WRITE_CLIENT_ID",
    clientSecret: "LR_AZURE_DEVOPS_WRITE_CLIENT_SECRET",
    certificate: "LR_AZURE_DEVOPS_WRITE_CERTIFICATE",
  });
  if (azureWrites !== undefined) {
    if (!remediates)
      problems.push(
        azureWrites.kind === "token"
          ? `The ${role} role must not be given the token that writes to Azure DevOps (LR_AZURE_DEVOPS_WRITE_TOKEN): only the remediator writes.`
          : `The ${role} role must not be given the service principal that writes to Azure DevOps (LR_AZURE_DEVOPS_WRITE_*): only the remediator writes.`,
      );
    else settings.azureDevOpsWrite = azureWrites;
  }
  // Credentials that were given and are not usable are one mistake, and said once.
  const azureMistaken = problems.length > azureProblems;
  const azureDevOpsUrl = plain("LR_AZURE_DEVOPS_URL");
  if (azureDevOpsUrl !== undefined) settings.azureDevOpsUrl = withoutTrailingSlashes(azureDevOpsUrl);
  const azureDevOpsLoginUrl = plain("LR_AZURE_DEVOPS_LOGIN_URL");
  if (azureDevOpsLoginUrl !== undefined) settings.azureDevOpsLoginUrl = withoutTrailingSlashes(azureDevOpsLoginUrl);

  if (
    role === "remediator" &&
    settings.githubWrite === undefined &&
    settings.github?.kind !== "app" &&
    settings.azureDevOpsWrite === undefined &&
    !azureMistaken
  )
    problems.push(
      "The remediator needs a GitHub App that may write: LR_GITHUB_WRITE_APP_ID and LR_GITHUB_WRITE_PRIVATE_KEY, or LR_GITHUB_APP_ID and LR_GITHUB_PRIVATE_KEY. A personal token never writes. Or, where it writes to Azure DevOps alone, what writes there: LR_AZURE_DEVOPS_WRITE_TOKEN, or a service principal (LR_AZURE_DEVOPS_WRITE_TENANT_ID, LR_AZURE_DEVOPS_WRITE_CLIENT_ID and its secret or certificate).",
    );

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

  const publicUrl = plain("LR_PUBLIC_URL");
  if (publicUrl !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(publicUrl);
    } catch {
      // Reported below.
    }
    if (
      !parsed ||
      !/^https?:$/.test(parsed.protocol) ||
      withoutTrailingSlashes(parsed.pathname) !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    )
      problems.push("LR_PUBLIC_URL: must be the address people reach the server at, without a path: https://lanterna.example.com.");
    else settings.publicUrl = parsed.origin;
  }
  const clientId = plain("LR_SIGNIN_GITHUB_CLIENT_ID");
  const clientSecret = secret("LR_SIGNIN_GITHUB_CLIENT_SECRET");
  if (clientId !== undefined || clientSecret !== undefined) {
    if (clientId === undefined)
      problems.push(
        "LR_SIGNIN_GITHUB_CLIENT_ID: required together with LR_SIGNIN_GITHUB_CLIENT_SECRET. The App's Client ID, not its App ID.",
      );
    else if (clientSecret === undefined)
      problems.push(
        "LR_SIGNIN_GITHUB_CLIENT_SECRET (or LR_SIGNIN_GITHUB_CLIENT_SECRET_FILE): required together with LR_SIGNIN_GITHUB_CLIENT_ID.",
      );
    else {
      settings.githubSignIn = { clientId, clientSecret };
      if (serves && publicUrl === undefined)
        problems.push(
          "LR_PUBLIC_URL: required for sign-in through GitHub. The address people reach the server at; <that address>/auth/github/callback must be a callback URL of the App.",
        );
    }
  }
  for (const entry of (plain("LR_SIGNIN_USERS") ?? "").split(/[\s,]+/)) {
    if (entry === "") continue;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(entry)) {
      problems.push(`LR_SIGNIN_USERS: "${entry}" is not a login. Give logins separated by commas.`);
      break;
    }
    settings.signInUsers.push(entry);
  }
  if (settings.sessionIdleMinutes > settings.sessionMaxHours * 60)
    problems.push("LR_SESSION_IDLE_MINUTES: cannot be longer than LR_SESSION_MAX_HOURS.");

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
    if (settings.azureDevOps !== undefined)
      problems.push(
        `A worker must not be given provider credentials (${azureNamed(settings.azureDevOps)}): it gets a token per job from the scheduler.`,
      );
  }
  if (role === "api" && settings.github !== undefined)
    problems.push(
      "The api role must not be given provider credentials (LR_GITHUB_*): it never reads from the provider. Sign-in has its own, LR_SIGNIN_GITHUB_*, which can read nothing.",
    );
  if (role === "api" && settings.azureDevOps !== undefined)
    problems.push(
      `The api role must not be given provider credentials (${azureNamed(settings.azureDevOps)}): it never reads from the provider.`,
    );
  if (role === "scheduler" && internalToken === undefined)
    problems.push("LR_INTERNAL_TOKEN: required. The secret workers and schedulers share.");

  if (extraCertificates !== undefined) settings.extraCertificates = extraCertificates;

  if (problems.length > 0) throw new SettingsError(problems);
  return settings;
}
