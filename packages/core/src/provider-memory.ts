import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { sha256Hex } from "./canonical.ts";
import type { OrgDirectory } from "./host.ts";
import type { AttributeValue, NormalizedSettings, ProviderId } from "./model/index.ts";
import {
  type MaterializeOptions,
  type MaterializeResult,
  NotImplementedError,
  type ProviderCapabilities,
  ProviderError,
  type ProviderRepository,
  type ProviderUsage,
  type PullRequest,
  type RepositoryToken,
  type RepositoryWriter,
  type ScmProvider,
  type WriteAccess,
} from "./provider.ts";

export interface MemoryRepository {
  name: string;
  files: Record<string, string>;
  archived?: boolean;
  disabled?: boolean;
  empty?: boolean;
  fork?: boolean;
  topics?: string[];
  languages?: string[];
  properties?: Record<string, AttributeValue>;
  settings?: NormalizedSettings;
  visibility?: string;
  defaultBranch?: string;
  pushedAt?: string;
}

interface Stored extends MemoryRepository {
  id: string;
  revision: number;
}

/**
 * A provider whose estate lives in memory. It exists to show that the engine depends on the
 * `ScmProvider` interface and on nothing GitHub-specific, and to test the server without HTTP.
 */
export class MemoryProvider implements ScmProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities = {
    scopedTokens: false,
    customProperties: true,
    pullRequests: false,
    guardedPaths: [".github/workflows/"],
    pullRequestBodyLimit: 60_000,
    fileModes: true,
    labels: "listed",
  };
  readonly requests: Record<string, number> = {};
  directory: OrgDirectory;
  /** Repository names whose content cannot be fetched, to play a provider outage. */
  readonly unavailable = new Set<string>();
  private readonly repositories = new Map<string, Stored>();
  private nextId = 1;

  constructor(
    readonly owner: string,
    options: { repositories?: MemoryRepository[]; directory?: OrgDirectory; pageSize?: number; id?: ProviderId } = {},
  ) {
    this.id = options.id ?? "github";
    this.pageSize = options.pageSize ?? 100;
    this.directory = options.directory ?? { members: [], teams: {} };
    for (const repository of options.repositories ?? []) this.add(repository);
  }

  private readonly pageSize: number;

  private count(kind: string): void {
    this.requests[kind] = (this.requests[kind] ?? 0) + 1;
  }

  add(repository: MemoryRepository): this {
    this.repositories.set(repository.name, { ...repository, files: { ...repository.files }, id: String(this.nextId++), revision: 1 });
    return this;
  }

  private stored(name: string): Stored {
    const repository = this.repositories.get(name);
    if (!repository) throw new ProviderError(`Repository ${this.owner}/${name} was not found`, 404);
    return repository;
  }

  headSha(name: string): string {
    const repository = this.stored(name);
    return sha256Hex(`${this.owner}/${repository.id}@${repository.revision}`).slice(0, 40);
  }

  push(name: string, changes: Record<string, string | null>): string {
    const repository = this.stored(name);
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete repository.files[path];
      else repository.files[path] = content;
    }
    repository.revision++;
    repository.empty = false;
    return this.headSha(name);
  }

  update(name: string, changes: Partial<Omit<MemoryRepository, "name" | "files">>): void {
    Object.assign(this.stored(name), changes);
  }

  rename(from: string, to: string): void {
    const repository = this.stored(from);
    this.repositories.delete(from);
    repository.name = to;
    this.repositories.set(to, repository);
  }

  remove(name: string): void {
    this.repositories.delete(name);
  }

  private describe(repository: Stored): ProviderRepository {
    const out: ProviderRepository = {
      id: repository.id,
      owner: this.owner,
      name: repository.name,
      fullName: `${this.owner}/${repository.name}`,
      url: `memory://${this.owner}/${repository.name}`,
      visibility: repository.visibility ?? "private",
      archived: repository.archived ?? false,
      disabled: repository.disabled ?? false,
      empty: repository.empty ?? false,
      fork: repository.fork ?? false,
      topics: [...(repository.topics ?? [])].sort(),
      languages: [...(repository.languages ?? [])],
      properties: { ...(repository.properties ?? {}) },
      settings: { visibility: repository.visibility ?? "private", ...(repository.settings ?? {}) },
    };
    if (repository.pushedAt !== undefined) {
      out.pushedAt = repository.pushedAt;
      out.settings.lastPushAt = repository.pushedAt;
    }
    if (!out.empty) {
      out.defaultBranch = repository.defaultBranch ?? "main";
      out.headSha = this.headSha(repository.name);
      out.settings.defaultBranch = { name: out.defaultBranch, ...(out.settings.defaultBranch ?? {}) };
    }
    return out;
  }

  async *listRepositories(): AsyncGenerator<ProviderRepository[], void> {
    const all = [...this.repositories.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
    for (let start = 0; start < all.length || start === 0; start += this.pageSize) {
      this.count("inventory.page");
      yield all.slice(start, start + this.pageSize).map((repository) => this.describe(repository));
      if (start + this.pageSize >= all.length) return;
    }
  }

  private byFullName(fullName: string): Stored | undefined {
    const [owner, name] = fullName.split("/");
    return owner === this.owner && name !== undefined ? this.repositories.get(name) : undefined;
  }

  async getRepository(fullName: string): Promise<ProviderRepository | null> {
    this.count("repository.get");
    const repository = this.byFullName(fullName);
    return repository ? this.describe(repository) : null;
  }

  async getSettings(fullName: string): Promise<NormalizedSettings> {
    const repository = await this.getRepository(fullName);
    if (!repository) throw new ProviderError(`Repository ${fullName} was not found`, 404);
    return repository.settings;
  }

  async getDirectorySnapshot(): Promise<OrgDirectory> {
    this.count("directory");
    return { members: [...this.directory.members], teams: { ...(this.directory.teams ?? {}) } };
  }

  async resolveCommit(fullName: string, ref: string): Promise<string> {
    this.count("repository.commit");
    const repository = this.byFullName(fullName);
    if (!repository || repository.empty) throw new ProviderError(`"${ref}" does not name a commit in ${fullName}`, 404);
    const head = this.headSha(repository.name);
    if (ref !== head && ref !== (repository.defaultBranch ?? "main") && ref !== "HEAD") {
      throw new ProviderError(`"${ref}" does not name a commit in ${fullName}`, 422);
    }
    return head;
  }

  async materialize(
    target: { fullName: string; sha: string },
    directory: string,
    options: MaterializeOptions = {},
  ): Promise<MaterializeResult> {
    this.count("content.archive");
    if (!/^[0-9a-f]{40,64}$/.test(target.sha)) throw new ProviderError(`Content is fetched by commit, and "${target.sha}" is not one`);
    const repository = this.byFullName(target.fullName);
    if (!repository || this.headSha(repository.name) !== target.sha)
      throw new ProviderError(`${target.fullName}@${target.sha} was not found`, 404);
    if (this.unavailable.has(repository.name)) throw new ProviderError(`content.archive: 503 unavailable`, 503, true);
    if (options.token !== undefined && options.token !== `memory-token:${repository.name}`) throw new ProviderError("Bad credentials", 401);
    let bytes = 0;
    for (const [path, content] of Object.entries(repository.files)) {
      const file = join(directory, path);
      await mkdir(dirname(file), { recursive: true });
      bytes += await Bun.write(file, content);
    }
    return { files: Object.keys(repository.files).length, bytes, skipped: [] };
  }

  async mintToken(fullName: string): Promise<RepositoryToken> {
    this.count("token");
    const repository = this.byFullName(fullName);
    if (!repository) throw new ProviderError(`Repository ${fullName} was not found`, 404);
    return { token: `memory-token:${repository.name}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  }

  usage(): ProviderUsage {
    return { requests: { ...this.requests }, rateLimits: [] };
  }

  /** An estate in memory has nowhere to open a pull request: it is read-only, and says so. */
  async writeAccess(): Promise<WriteAccess> {
    return { granted: false, missing: [], workflows: false, reason: "This provider does not deliver fixes." };
  }

  openWriter(): Promise<RepositoryWriter> {
    return Promise.reject(new NotImplementedError("Delivering fixes in memory"));
  }

  async pullRequests(): Promise<Map<string, PullRequest>> {
    return new Map();
  }
}
