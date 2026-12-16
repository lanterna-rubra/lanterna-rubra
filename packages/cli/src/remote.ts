import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AttributeValue,
  type ContentSource,
  DirectoryContent,
  MemoryContent,
  type NormalizedSettings,
  type OrgDirectory,
  ProviderError,
  providerMetadataAttributes,
  type RepoInfo,
  repoInfoOf,
} from "@lanterna-rubra/core";
import { apiUrlForHost, GitHubProvider, parseRepositoryReference } from "@lanterna-rubra/provider-github";

import { type Io, UsageError } from "./io.ts";

/** Whether `--repo` names a repository at a provider rather than a directory. */
export function isRemoteReference(repo: string | undefined): repo is string {
  return repo !== undefined && (/^https?:\/\//i.test(repo) || /^git@[^:]+:/.test(repo));
}

export interface RemoteTarget {
  /** How the repository is shown: its URL. */
  display: string;
  repo: RepoInfo;
  content: ContentSource;
  settings: NormalizedSettings;
  /** Absent when the token cannot read the organization's members. */
  org?: OrgDirectory;
  /** Remove the downloaded files. */
  dispose(): Promise<void>;
}

/**
 * Fetch everything recipes can read about one repository at GitHub — the files of its default
 * branch's head commit, its settings and the organization directory — with the user's own token.
 * Nothing is written to the repository, and what is downloaded is removed afterwards.
 */
export async function fetchRemoteTarget(reference: string, attributes: Record<string, AttributeValue>, io: Io): Promise<RemoteTarget> {
  const parsed = parseRepositoryReference(reference);
  if (!parsed) throw new UsageError(`--repo: ${reference} is not the URL of a repository (https://github.com/<owner>/<repository>)`);
  const token = io.env.GITHUB_TOKEN ?? io.env.GH_TOKEN;
  if (!token) {
    throw new UsageError(
      "--repo names a remote repository, which is read with your own token: set GITHUB_TOKEN (for example GITHUB_TOKEN=$(gh auth token)).",
    );
  }
  // The token goes to github.com, or to the API the user named — never to whatever host a URL happens to carry.
  const apiUrl = io.env.LR_GITHUB_API_URL;
  if (apiUrl === undefined && parsed.host !== undefined && apiUrlForHost(parsed.host) !== apiUrlForHost(undefined)) {
    throw new UsageError(
      `--repo: ${parsed.host} is not github.com. For GitHub Enterprise Server, set LR_GITHUB_API_URL to its API (https://${parsed.host}/api/v3).`,
    );
  }
  const owner = parsed.fullName.split("/")[0] as string;
  const provider = new GitHubProvider({ owner, auth: { kind: "token", token }, apiUrl: apiUrl ?? apiUrlForHost(undefined) });

  let directory: string | undefined;
  const dispose = async () => {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  };
  try {
    const repository = await provider.getRepository(parsed.fullName);
    if (!repository) throw new UsageError(`--repo: ${parsed.fullName} does not exist, or the token cannot read it`);

    let content: ContentSource = new MemoryContent({});
    if (repository.headSha !== undefined) {
      directory = await mkdtemp(join(tmpdir(), "lr-remote-"));
      await provider.materialize({ fullName: repository.fullName, sha: repository.headSha }, directory);
      content = new DirectoryContent(directory, { enumerate: "walk" });
    }

    let org: OrgDirectory | undefined;
    try {
      org = await provider.getDirectorySnapshot();
    } catch (error) {
      // Members and teams need a permission many personal tokens lack. Recipes that read them
      // are then reported as skipped, with the reason — nothing is guessed.
      if (!(error instanceof ProviderError)) throw error;
    }

    const target: RemoteTarget = {
      display: repository.url,
      repo: repoInfoOf(provider.id, repository, {
        ...providerMetadataAttributes.resolve(repository, { id: "local", organization: owner }),
        ...attributes,
      }),
      content,
      settings: repository.settings,
      dispose,
    };
    if (org !== undefined) target.org = org;
    return target;
  } catch (error) {
    await dispose();
    if (error instanceof ProviderError) throw new UsageError(`--repo: ${error.message}`);
    throw error;
  }
}
