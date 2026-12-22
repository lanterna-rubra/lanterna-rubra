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
  type ScmProvider,
} from "@lanterna-rubra/core";
import {
  AzureDevOpsProvider,
  isAzureDevOpsUrl,
  parseRepositoryReference as parseAzureDevOpsReference,
  personalAccessToken,
} from "@lanterna-rubra/provider-azure-devops";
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

/** The provider a URL is at, the repository it names there, and what the connection would be. */
interface Remote {
  provider: ScmProvider;
  /** The names to ask for, in order: the first that exists is the repository. */
  fullNames: string[];
  connection: { id: string; organization: string; project?: string };
}

/** A repository at Azure DevOps, read with the token in `AZURE_DEVOPS_EXT_PAT` — the variable Azure's own command line reads. */
function azureDevOpsRemote(reference: string, io: Io): Remote {
  const baseUrl = io.env.LR_AZURE_DEVOPS_URL;
  const parsed = parseAzureDevOpsReference(reference, baseUrl);
  if (!parsed)
    throw new UsageError(
      `--repo: ${reference} is not the URL of a repository (https://dev.azure.com/<organization>/<project>/_git/<repository>)`,
    );
  const token = io.env.AZURE_DEVOPS_EXT_PAT ?? io.env.LR_AZURE_DEVOPS_TOKEN;
  if (!token) {
    throw new UsageError(
      "--repo names a repository at Azure DevOps, which is read with your own token: set AZURE_DEVOPS_EXT_PAT to a personal access token that reads code.",
    );
  }
  const [project, name] = parsed.fullName.split("/") as [string, string];
  const provider = new AzureDevOpsProvider({
    organization: parsed.organization,
    project,
    credential: personalAccessToken(token),
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
  // An address copied from a clone command may end in `.git`, and so may a repository's own name.
  const fullNames = name.toLowerCase().endsWith(".git")
    ? [parsed.fullName, `${project}/${name.slice(0, -".git".length)}`]
    : [parsed.fullName];
  return { provider, fullNames, connection: { id: "local", organization: parsed.organization, project } };
}

function githubRemote(reference: string, io: Io): Remote {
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
  return { provider, fullNames: [parsed.fullName], connection: { id: "local", organization: owner } };
}

/**
 * Fetch everything recipes can read about one repository at a provider — the files of its
 * default branch's head commit, its settings and the organization directory — with the user's
 * own token. Which provider, the host of the URL says. Nothing is written to the repository,
 * and what is downloaded is removed afterwards.
 */
export async function fetchRemoteTarget(reference: string, attributes: Record<string, AttributeValue>, io: Io): Promise<RemoteTarget> {
  const { provider, fullNames, connection } = isAzureDevOpsUrl(reference, io.env.LR_AZURE_DEVOPS_URL)
    ? azureDevOpsRemote(reference, io)
    : githubRemote(reference, io);

  let directory: string | undefined;
  const dispose = async () => {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  };
  try {
    let repository: Awaited<ReturnType<ScmProvider["getRepository"]>> = null;
    for (const fullName of fullNames) repository ??= await provider.getRepository(fullName);
    if (!repository) throw new UsageError(`--repo: ${fullNames[0]} does not exist, or the token cannot read it`);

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
        ...providerMetadataAttributes.resolve(repository, connection),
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
