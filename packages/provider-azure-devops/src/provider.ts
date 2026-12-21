import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  DEFAULT_MATERIALIZE_LIMITS,
  type MaterializeOptions,
  type MaterializeResult,
  type NormalizedSettings,
  type ObservedRequest,
  type OrgDirectory,
  type ProviderCapabilities,
  ProviderError,
  type ProviderRepository,
  type ProviderTraits,
  type ProviderUsage,
  type PullRequest,
  type RateLimit,
  type RepositoryToken,
  type RepositoryWriter,
  type ScmProvider,
  type WriteAccess,
} from "@lanterna-rubra/core";

import { AzureDevOpsClient, type AzureDevOpsClientOptions, type AzureDevOpsCredential } from "./client.ts";
import { normalizeRepository, type PolicyConfiguration, type RepositoryItem } from "./inventory.ts";
import { repositoryPath, splitFullName } from "./names.ts";
import { AzureDevOpsWriter, pullRequestsOf, writeAccessOf } from "./writer.ts";
import { type EntryModes, extractZip } from "./zip.ts";

/**
 * What is Azure DevOps' whatever the credentials. A pipeline's file may be anywhere and needs
 * no permission of its own; a pull request's description is at most 4,000 characters; a commit
 * made through the API cannot make a file executable; and a label exists by being put on.
 */
export const AZURE_DEVOPS_TRAITS: ProviderTraits = {
  guardedPaths: [],
  pullRequestBodyLimit: 4000,
  fileModes: false,
  labels: "free",
};

export interface AzureDevOpsProviderOptions {
  organization: string;
  /** The one project of the organization that the connection covers. */
  project: string;
  /** What everything is read with. */
  credential: AzureDevOpsCredential;
  /** Where the service is. `https://dev.azure.com` unless a test says otherwise. */
  baseUrl?: string;
  /** Repositories per page of the inventory: the head of each is one request, asked for a page at a time. */
  pageSize?: number;
  /** How many of those requests are in flight at once. */
  concurrency?: number;
  fetch?: typeof fetch;
  onRateLimit?(limit: RateLimit): void;
  onRequest?(request: ObservedRequest): void;
  onWait?(wait: { resource: string; ms: number }): void;
  maxRetries?: number;
  sleep?(ms: number): Promise<void>;
}

const enc = encodeURIComponent;
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The modes of a commit's tree that are not an ordinary file's: executables, links and
 * submodules, by path. Two requests: the commit, for its tree, and the tree, whole.
 */
export async function treeModes(client: AzureDevOpsClient, fullName: string, sha: string, token?: string): Promise<Map<string, string>> {
  const base = repositoryPath(fullName);
  const init = token === undefined ? {} : { token };
  const commit = await client.request("content.commit", `${base}/commits/${sha}`, { ...init, expect: [404] });
  if (commit.status === 404) throw new ProviderError(`The commit ${sha} is not in ${fullName}`, 404);
  const { treeId } = await commit.json<{ treeId: string }>();
  const tree = await client.get<{ treeEntries?: Array<{ mode: string; relativePath: string }> }>(
    "content.tree",
    `${base}/trees/${treeId}?recursive=true`,
    init,
  );
  const modes = new Map<string, string>();
  for (const entry of tree.treeEntries ?? []) {
    // As Git writes them: `100755`, `120000`, `160000` — and `40000` for a directory, `100644` for a file.
    const mode = entry.mode.padStart(6, "0");
    if (mode === "100755" || mode === "120000" || mode === "160000") modes.set(entry.relativePath, mode);
  }
  return modes;
}

/**
 * Download the zip of an exact commit with a token that can read the repository, and unpack
 * it. Usable without a provider object: a worker has a token from the broker and nothing else.
 *
 * A file in LFS is its pointer, as Git holds it and as the other provider's archive has it.
 */
export async function downloadRepository(
  client: AzureDevOpsClient,
  target: { fullName: string; sha: string },
  directory: string,
  options: MaterializeOptions = {},
): Promise<MaterializeResult> {
  if (!COMMIT.test(target.sha)) throw new ProviderError(`Content is fetched by commit, and "${target.sha}" is not one`);
  const limits = { ...DEFAULT_MATERIALIZE_LIMITS, ...options.limits };
  const modes: EntryModes = await treeModes(client, target.fullName, target.sha, options.token);
  const response = await client.request(
    "content.archive",
    `${repositoryPath(target.fullName)}/items?path=${enc("/")}&versionDescriptor.version=${target.sha}` +
      "&versionDescriptor.versionType=commit&resolveLfs=false&$format=zip&download=true",
    { ...(options.token === undefined ? {} : { token: options.token }), headers: { accept: "application/zip" } },
  );
  if (!response.body) throw new ProviderError(`The archive of ${target.fullName}@${target.sha} came back empty`);
  await mkdir(directory, { recursive: true });
  // Beside the files, under a name no repository has: a zip is read from its end, so it is
  // whole on disk before the first file is written. It goes with the directory if this process dies.
  const archive = join(directory, `.lanterna-rubra-archive-${crypto.randomUUID()}.zip`);
  try {
    await save(response.body, archive, limits.maxBytes, target);
    return await extractZip(archive, directory, { limits, modes });
  } finally {
    await rm(archive, { force: true });
  }
}

/** Write a stream to a file, and refuse one that is longer than anything that could be unpacked within the limit. */
async function save(body: ReadableStream<Uint8Array>, path: string, maxBytes: number, target: { fullName: string }): Promise<void> {
  const out = createWriteStream(path, { flags: "wx" });
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      // Compressed, a repository within the limit is no longer than the limit and a little for the archive's own records.
      if (total > maxBytes + 64 * 1024 * 1024)
        throw new ProviderError(`The repository ${target.fullName} is larger than the limit of ${maxBytes} bytes`);
      if (!out.write(value)) await new Promise<void>((resolve) => out.once("drain", resolve));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
  }
}

/** A client that can only fetch content with tokens handed to it. For workers. */
export function contentClient(
  options: Pick<
    AzureDevOpsClientOptions,
    "organization" | "baseUrl" | "fetch" | "onRateLimit" | "onRequest" | "onWait" | "maxRetries" | "sleep"
  >,
): AzureDevOpsClient {
  return new AzureDevOpsClient({
    ...options,
    whenLimited: "throw",
    credential: {
      token: () => {
        throw new ProviderError("This client has no credentials of its own; pass a token with the request");
      },
    },
  });
}

export class AzureDevOpsProvider implements ScmProvider {
  readonly id = "azure-devops" as const;
  readonly capabilities: ProviderCapabilities = {
    ...AZURE_DEVOPS_TRAITS,
    // A token reads whatever its owner reads: there is none for one repository.
    scopedTokens: false,
    customProperties: false,
    pullRequests: true,
  };
  readonly client: AzureDevOpsClient;
  readonly organization: string;
  readonly project: string;
  private readonly pageSize: number;
  private readonly concurrency: number;

  constructor(private readonly options: AzureDevOpsProviderOptions) {
    this.organization = options.organization;
    this.project = options.project;
    this.pageSize = Math.max(1, options.pageSize ?? 50);
    this.concurrency = Math.max(1, options.concurrency ?? 6);
    this.client = new AzureDevOpsClient({
      organization: options.organization,
      credential: options.credential,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.onRateLimit ? { onRateLimit: options.onRateLimit } : {}),
      ...(options.onRequest ? { onRequest: options.onRequest } : {}),
      ...(options.onWait ? { onWait: options.onWait } : {}),
      ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
  }

  private get projectPath(): string {
    return `/${enc(this.project)}`;
  }

  /** Whether a full name is of this connection's project: names are compared as the service compares them, without regard to case. */
  private mine(fullName: string): boolean {
    return splitFullName(fullName).project.toLowerCase() === this.project.toLowerCase();
  }

  /** Every policy configuration of the project. They are read once for all its repositories. */
  private async policies(): Promise<PolicyConfiguration[]> {
    const all: PolicyConfiguration[] = [];
    for await (const part of this.client.list<PolicyConfiguration>(
      "settings.policies",
      `${this.projectPath}/_apis/policy/configurations`,
    )) {
      all.push(...part);
    }
    return all;
  }

  /** The commit a branch points at, or undefined when there is no such branch. One request. */
  private async head(repository: { id: string }, ref: string): Promise<string | undefined> {
    // The filter is a prefix of the name after `refs/`: the exact one is picked here.
    const response = await this.client.request(
      "repository.ref",
      `${this.projectPath}/_apis/git/repositories/${enc(repository.id)}/refs?filter=${enc(ref.replace(/^refs\//, ""))}`,
      { expect: [403, 404] },
    );
    if (response.status !== 200) return undefined;
    const { value } = await response.json<{ value?: Array<{ name: string; objectId: string }> }>();
    return value?.find((item) => item.name === ref)?.objectId;
  }

  async *listRepositories(): AsyncGenerator<ProviderRepository[], void> {
    // The service gives the whole list in one answer, without the head of any branch.
    const { value } = await this.client.get<{ value?: RepositoryItem[] }>("inventory.list", `${this.projectPath}/_apis/git/repositories`);
    const items = [...(value ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    const policies = await this.policies();
    for (let start = 0; start < items.length; start += this.pageSize) {
      const page = items.slice(start, start + this.pageSize);
      const out: ProviderRepository[] = new Array(page.length);
      let next = 0;
      const one = async () => {
        for (let index = next++; index < page.length; index = next++) {
          const item = page[index] as RepositoryItem;
          const head = item.defaultBranch === undefined || item.isDisabled === true ? undefined : await this.head(item, item.defaultBranch);
          out[index] = normalizeRepository(item, policies, head);
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.concurrency, page.length) }, one));
      yield out;
    }
  }

  async getRepository(fullName: string): Promise<ProviderRepository | null> {
    if (!this.mine(fullName)) return null;
    const response = await this.client.request("repository.get", repositoryPath(fullName), { expect: [403, 404] });
    if (response.status !== 200) return null;
    const item = await response.json<RepositoryItem>();
    const policies = await this.policies();
    const head = item.defaultBranch === undefined || item.isDisabled === true ? undefined : await this.head(item, item.defaultBranch);
    return normalizeRepository(item, policies, head);
  }

  async getSettings(fullName: string): Promise<NormalizedSettings> {
    const repository = await this.getRepository(fullName);
    if (!repository) throw new ProviderError(`Repository ${fullName} was not found`, 404);
    return repository.settings;
  }

  /**
   * The teams of the project, by name, and their members by principal name, lower-cased. The
   * members of the directory are everybody who is in a team of the project: its default team
   * is where a project's people are put, and the organization's own list of users is asked of
   * another service, which a token that reads code need not reach.
   */
  async getDirectorySnapshot(): Promise<OrgDirectory> {
    const members = new Set<string>();
    const teams: Record<string, string[]> = {};
    const base = `/_apis/projects/${enc(this.project)}/teams`;
    for await (const page of this.client.paged<{ id: string; name: string }>("directory.teams", base)) {
      for (const team of page) {
        const list = new Set<string>();
        for await (const part of this.client.paged<{ identity?: { uniqueName?: string; isContainer?: boolean } }>(
          "directory.team_members",
          `${base}/${enc(team.id)}/members`,
        )) {
          for (const member of part) {
            const name = member.identity?.uniqueName?.toLowerCase();
            // A group inside a team is not a person.
            if (name === undefined || name === "" || member.identity?.isContainer === true) continue;
            list.add(name);
            members.add(name);
          }
        }
        teams[team.name] = [...list].sort();
      }
    }
    return { members: [...members].sort(), teams };
  }

  async resolveCommit(fullName: string, ref: string): Promise<string> {
    const refuse = (status = 404) => new ProviderError(`"${ref}" does not name a commit in ${fullName}`, status);
    if (!this.mine(fullName)) throw refuse();
    const base = repositoryPath(fullName);
    if (COMMIT.test(ref)) {
      const response = await this.client.request("repository.commit", `${base}/commits/${ref}`, { expect: [400, 404] });
      if (response.status !== 200) throw refuse(response.status);
      return ref;
    }
    const names = ref.startsWith("refs/") ? [ref] : [`refs/heads/${ref}`, `refs/tags/${ref}`];
    for (const name of names) {
      const response = await this.client.request("repository.ref", `${base}/refs?filter=${enc(name.slice("refs/".length))}&peelTags=true`, {
        expect: [400, 404],
      });
      if (response.status !== 200) throw refuse(response.status);
      const { value } = await response.json<{ value?: Array<{ name: string; objectId: string; peeledObjectId?: string }> }>();
      const found = value?.find((item) => item.name === name);
      // A tag with a message of its own points at a tag object: the commit is what it peels to.
      if (found) return found.peeledObjectId ?? found.objectId;
    }
    throw refuse();
  }

  materialize(target: { fullName: string; sha: string }, directory: string, options: MaterializeOptions = {}): Promise<MaterializeResult> {
    return downloadRepository(this.client, target, directory, options);
  }

  /**
   * The token everything is read with: the service has none that reads one repository only, and
   * `capabilities` says so. A personal access token is handed over as it is; a service
   * principal's is the one it holds now, which runs out within the hour.
   */
  async mintToken(_fullName: string): Promise<RepositoryToken> {
    const token = await this.options.credential.token();
    const expiresAt = this.options.credential.expiresAt?.();
    return expiresAt === undefined ? { token } : { token, expiresAt };
  }

  usage(): ProviderUsage {
    return { requests: { ...this.client.requests }, rateLimits: this.client.rateLimits() };
  }

  writeAccess(): Promise<WriteAccess> {
    return writeAccessOf(this.client, this.project);
  }

  async openWriter(fullName: string): Promise<RepositoryWriter> {
    if (!this.mine(fullName)) throw new ProviderError(`${fullName} is not a repository of the project ${this.project}`);
    return new AzureDevOpsWriter(this.client, fullName);
  }

  pullRequests(ids: readonly string[]): Promise<Map<string, PullRequest>> {
    return pullRequestsOf(this.client, this.project, ids);
  }
}

/**
 * `<project>/<repository>` and the organization, from the address of a repository at Azure
 * DevOps Services — `https://dev.azure.com/<organization>/<project>/_git/<repository>`, with
 * or without a user before the host; undefined when it is not one. `baseUrl` is where the
 * service is when it is somewhere else, as it is for a test.
 */
export function parseRepositoryReference(reference: string, baseUrl?: string): { organization: string; fullName: string } | undefined {
  let url: URL;
  try {
    url = new URL(reference);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const parts = url.pathname.split("/").filter((part) => part !== "");
  let decoded: string[];
  try {
    decoded = parts.map((part) => decodeURIComponent(part));
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  let organization: string | undefined;
  let rest: string[];
  if (host === "dev.azure.com" || (baseUrl !== undefined && sameOrigin(url, baseUrl))) {
    organization = decoded[0];
    rest = decoded.slice(1);
  } else if (host.endsWith(".visualstudio.com")) {
    // The older address of the same service: the organization is the first label of the host.
    organization = host.slice(0, -".visualstudio.com".length);
    rest = decoded[0]?.toLowerCase() === "defaultcollection" ? decoded.slice(1) : decoded;
  } else {
    return undefined;
  }
  if (organization === undefined || organization === "") return undefined;
  // <project>/_git/<repository>, or _git/<repository> for the repository that has its project's name.
  const git = rest.indexOf("_git");
  if (git === -1 || git > 1 || rest.length !== git + 2) return undefined;
  // As it is written: a repository's name may itself end in `.git`, so nothing is taken off here.
  const repository = rest[git + 1] as string;
  const project = git === 0 ? repository : (rest[0] as string);
  if (repository === "" || project.includes("/") || repository.includes("/")) return undefined;
  return { organization, fullName: `${project}/${repository}` };
}

const sameOrigin = (url: URL, other: string): boolean => {
  try {
    return new URL(other).origin === url.origin;
  } catch {
    return false;
  }
};

/** Whether an address is at Azure DevOps Services at all: what decides which provider a URL is for. */
export function isAzureDevOpsUrl(reference: string, baseUrl?: string): boolean {
  try {
    if (baseUrl !== undefined && sameOrigin(new URL(reference), baseUrl)) return true;
    const host = new URL(reference).hostname.toLowerCase();
    return host === "dev.azure.com" || host.endsWith(".visualstudio.com");
  } catch {
    return false;
  }
}
