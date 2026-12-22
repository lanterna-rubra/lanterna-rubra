import type {
  MaterializeLimits,
  MaterializeResult,
  ObservedRequest,
  OwnershipResolver,
  ProviderTraits,
  RepositoryToken,
  ScmProvider,
} from "@lanterna-rubra/core";
import type { Db } from "@lanterna-rubra/store";

import type { Logger } from "./log.ts";
import type { Telemetry } from "./telemetry/index.ts";

/** A connection as the server knows it: which provider, which organization. */
export interface ConnectionRef {
  id: string;
  provider: string;
  organization: string;
  /** The project of the organization the connection covers, where the provider has projects. */
  project?: string | null;
  apiUrl?: string | null;
}

export interface ContentRequest {
  fullName: string;
  sha: string;
  directory: string;
  token: string;
  limits?: Partial<MaterializeLimits>;
}

/**
 * The seam between the server and source-control providers. The rest of the server is written
 * against this and imports no provider.
 */
export interface ProviderKit {
  /**
   * The provider of a connection, with the installation's own credentials. Used where those
   * credentials live: the scheduler. Throws when this process holds none.
   */
  provider(connection: ConnectionRef): ScmProvider;
  /**
   * Download the content of one commit using a token obtained from the broker. Used by workers,
   * which hold no credentials of their own.
   */
  fetchContent(connection: ConnectionRef, request: ContentRequest): Promise<MaterializeResult>;
  /**
   * What fetching one repository's content costs against the provider's per-minute limit, the
   * token included, in the provider's own points. Default 1.
   */
  contentCost?(connection: ConnectionRef): number;
  /**
   * What fetching one repository's content is, in requests by kind, as a run counts them — where
   * it is not GitHub's one token and one archive. Azure DevOps mints no token, and asks three times.
   */
  contentRequests?(connection: ConnectionRef): Record<string, number>;
  /**
   * How many of those points a minute may see for the connection, where the provider's own
   * number is not the installation's own. A connection's `pacePerMinute` comes before either. 0: no pacing.
   */
  contentBudget?(connection: ConnectionRef): number | undefined;
  /** What is true of the connection's provider whatever credentials this process holds. */
  traits(connection: ConnectionRef): ProviderTraits;
}

/** What a worker holds when it asks for a token: a scan job, or a fix it is generating. */
export interface TokenRequest {
  id: number;
  workerId: string;
  /** `job` unless said otherwise. */
  kind?: "job" | "fix";
  /** Aborted when the asker stops: a broker that is waiting for its scheduler gives up at once. */
  signal?: AbortSignal;
}

/**
 * Where a worker gets the read token for the repository of what it holds. There is no other
 * kind of token to ask for here: a worker never writes.
 */
export interface TokenBroker {
  tokenFor(request: TokenRequest): Promise<RepositoryToken>;
}

/** A resolved state of the control repo: what it is, and how to obtain its files. */
export interface ControlSnapshot {
  /** Identifies the content: equal keys mean equal files. */
  key: string;
  /** The commit, when the control repo is under version control. */
  commit?: string;
  /**
   * True when the files are someone's working directory: dependencies are already installed
   * there and nothing is installed by the server.
   */
  preinstalled: boolean;
  /** Put the files under `directory`, or return the directory they already are in. */
  fetch(directory: string): Promise<string>;
}

export interface ControlSource {
  describe(): string;
  resolve(): Promise<ControlSnapshot>;
  /**
   * The same control repo at another ref — a branch, a tag or a commit — for `lr preview`.
   * Absent where there is no such thing: a directory that is not under version control.
   */
  at?(ref: string): ControlSource;
}

export interface CoreDeps {
  db: Db;
  log: Logger;
  /** Scratch space for builds and workspaces. Everything under it may be deleted. */
  workDir: string;
  /** Who owns a repository. Nobody, unless a deployment supplies a resolver. */
  ownership?: OwnershipResolver;
  /** What the process measures and traces. Nothing, unless it was handed something. */
  telemetry?: Telemetry;
}

/** What is told of the requests a kit makes: each one, and each wait for a limit of the provider. */
export interface ProviderObserver {
  onRequest(connectionId: string, request: ObservedRequest): void;
  onWait(connectionId: string, wait: { resource: string; ms: number }): void;
}

/**
 * What the requests for the control repo are counted under, where a connection's are counted
 * under its id: they are made before there is any connection, and this is no id a connection can have.
 */
export const CONTROL_REQUESTS = "(control)";
