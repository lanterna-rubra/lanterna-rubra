import type { BranchSettings, MergeSettings, NormalizedSettings, ProviderRepository } from "@lanterna-rubra/core";

/** A repository as the service lists it. */
export interface RepositoryItem {
  id: string;
  name: string;
  project: { id: string; name: string; visibility?: string };
  /** `refs/heads/<branch>`. Absent while the repository has no commit. */
  defaultBranch?: string;
  size?: number;
  isDisabled?: boolean;
  isInMaintenance?: boolean;
  /** Present only when true. */
  isFork?: boolean;
  remoteUrl?: string;
  webUrl?: string;
}

export interface PolicyScope {
  /** Null or absent: every repository of the project. */
  repositoryId?: string | null;
  refName?: string | null;
  matchKind?: string | null;
}

/** One policy configuration of a project. */
export interface PolicyConfiguration {
  id: number;
  isEnabled?: boolean;
  isBlocking?: boolean;
  isDeleted?: boolean;
  type: { id: string; displayName?: string };
  settings?: { scope?: PolicyScope[] } & Record<string, unknown>;
}

/** The kinds of policy the neutral settings are read from, by the identifiers the service gives them. */
export const POLICY_TYPES = {
  minimumReviewers: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd",
  mergeStrategy: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab",
  build: "0609b952-1397-4640-95ec-e00a01b2c241",
  status: "cbdc66da-9728-4af8-aada-9a5a32e4a226",
  requiredReviewers: "fd2167ab-b0be-447a-8ec8-39368250530e",
  commentRequirements: "c6a1889d-b943-4856-b76f-9e46bb6b0df2",
  workItemLinking: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e",
} as const;

const HEADS = "refs/heads/";

/** A branch's name from its ref. */
export const branchOf = (ref: string): string => (ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref);

/**
 * Whether a configuration is in force on a repository's default branch: it is enabled, and one
 * of its scopes names the repository — or none, which is the whole project — and the branch:
 * exactly, by a prefix, or as "the default branch, whatever it is called".
 */
export function appliesTo(configuration: PolicyConfiguration, repository: { id: string; defaultBranch?: string }): boolean {
  if (configuration.isEnabled !== true || configuration.isDeleted === true || repository.defaultBranch === undefined) return false;
  const ref = repository.defaultBranch;
  return (configuration.settings?.scope ?? []).some((scope) => {
    if (scope.repositoryId != null && scope.repositoryId.toLowerCase() !== repository.id.toLowerCase()) return false;
    const kind = (scope.matchKind ?? "Exact").toLowerCase();
    if (kind === "defaultbranch") return true;
    // A scope with no branch is a policy of the repository — of what may be pushed at all — and not of a branch.
    if (scope.refName == null || scope.refName === "") return false;
    return kind === "prefix"
      ? ref === scope.refName || ref.startsWith(scope.refName.endsWith("/") ? scope.refName : `${scope.refName}/`)
      : ref === scope.refName;
  });
}

const flag = (settings: Record<string, unknown> | undefined, name: string): boolean => settings?.[name] === true;

/** How a required check is named: what the policy is shown as, or what it runs. */
function checkName(configuration: PolicyConfiguration): string | undefined {
  const settings = configuration.settings ?? {};
  if (configuration.type.id === POLICY_TYPES.build) {
    if (typeof settings.displayName === "string" && settings.displayName.trim() !== "") return settings.displayName.trim();
    return settings.buildDefinitionId === undefined ? undefined : `build/${String(settings.buildDefinitionId)}`;
  }
  if (configuration.type.id === POLICY_TYPES.status) {
    if (typeof settings.statusName !== "string" || settings.statusName === "") return undefined;
    return typeof settings.statusGenre === "string" && settings.statusGenre !== ""
      ? `${settings.statusGenre}/${settings.statusName}`
      : settings.statusName;
  }
  return undefined;
}

/**
 * The neutral settings of a repository, from the policy configurations of its project. A
 * setting with no counterpart in the service is absent — never false.
 */
export function normalizeSettings(repository: RepositoryItem, configurations: readonly PolicyConfiguration[]): NormalizedSettings {
  const settings: NormalizedSettings = {};
  if (repository.project.visibility) settings.visibility = repository.project.visibility.toLowerCase();

  const applying = configurations.filter((configuration) => appliesTo(configuration, repository)).sort((a, b) => a.id - b.id);
  const blocking = applying.filter((configuration) => configuration.isBlocking === true);
  const of = (type: string) => blocking.filter((configuration) => configuration.type.id === type);

  // Without a merge strategy policy every way of completing a pull request is offered.
  const strategies = of(POLICY_TYPES.mergeStrategy);
  const every = (name: string) => strategies.every((configuration) => flag(configuration.settings, name));
  const merge: MergeSettings = {
    allowMergeCommit: every("allowNoFastForward"),
    allowSquash: every("allowSquash"),
    allowRebase: strategies.every(
      (configuration) => flag(configuration.settings, "allowRebase") || flag(configuration.settings, "allowRebaseMerge"),
    ),
  };
  settings.merge = merge;

  if (repository.defaultBranch !== undefined) {
    const checks = new Set<string>();
    for (const configuration of blocking) {
      const name = checkName(configuration);
      if (name !== undefined) checks.add(name);
    }
    const branch: BranchSettings = {
      name: branchOf(repository.defaultBranch),
      // With one blocking policy in force nothing reaches the branch but through a pull request.
      protected: blocking.length > 0,
      requiresPullRequest: blocking.length > 0,
      requiredApprovals: Math.max(
        0,
        ...of(POLICY_TYPES.minimumReviewers).map((configuration) => Number(configuration.settings?.minimumApproverCount) || 0),
      ),
      requiresStatusChecks: checks.size > 0,
      requiredStatusChecks: [...checks].sort(),
      requiresLinearHistory: strategies.length > 0 && !merge.allowMergeCommit,
    };
    settings.defaultBranch = branch;
    // The service's own view, in a stable order, for what the neutral model does not cover.
    settings.raw = {
      policies: applying.map((configuration) => ({
        id: configuration.id,
        type: configuration.type.displayName ?? configuration.type.id,
        typeId: configuration.type.id,
        blocking: configuration.isBlocking === true,
        settings: configuration.settings ?? {},
      })),
    };
  }
  return settings;
}

/** A repository of the inventory. `headSha` is not in the service's list: the caller asks for it. */
export function normalizeRepository(
  repository: RepositoryItem,
  configurations: readonly PolicyConfiguration[],
  headSha: string | undefined,
): ProviderRepository {
  const project = repository.project.name;
  const out: ProviderRepository = {
    // The identifier is the repository's own: it survives a rename, and a move between projects.
    id: repository.id,
    owner: project,
    name: repository.name,
    fullName: `${project}/${repository.name}`,
    url: repository.webUrl ?? repository.remoteUrl ?? "",
    visibility: (repository.project.visibility ?? "private").toLowerCase(),
    // There is no archive at Azure DevOps. A repository that is switched off is disabled.
    archived: false,
    disabled: repository.isDisabled === true,
    empty: repository.defaultBranch === undefined || (headSha === undefined && repository.isDisabled !== true),
    fork: repository.isFork === true,
    topics: [],
    languages: [],
    properties: {},
    settings: normalizeSettings(repository, configurations),
  };
  if (repository.defaultBranch !== undefined) out.defaultBranch = branchOf(repository.defaultBranch);
  if (headSha !== undefined) out.headSha = headSha;
  return out;
}
