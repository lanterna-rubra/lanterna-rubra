import type { AttributeValue, BranchSettings, NormalizedSettings, ProviderRepository } from "@lanterna-rubra/core";

/**
 * Everything inventory needs about a repository, in one fragment, so that a page of a hundred
 * repositories costs one request (SPEC §6.8: the inventory is read in pages).
 */
export const REPOSITORY_FIELDS = `
fragment RepositoryFields on Repository {
  databaseId
  name
  nameWithOwner
  url
  description
  homepageUrl
  owner { login }
  isArchived
  isDisabled
  isEmpty
  isFork
  visibility
  createdAt
  pushedAt
  mergeCommitAllowed
  squashMergeAllowed
  rebaseMergeAllowed
  autoMergeAllowed
  deleteBranchOnMerge
  hasIssuesEnabled
  hasWikiEnabled
  hasProjectsEnabled
  hasDiscussionsEnabled
  repositoryTopics(first: 30) { nodes { topic { name } } }
  languages(first: 10, orderBy: { field: SIZE, direction: DESC }) { nodes { name } }
  defaultBranchRef {
    name
    target { oid }
    branchProtectionRule {
      pattern
      requiresApprovingReviews
      requiredApprovingReviewCount
      requiresCodeOwnerReviews
      requiresStatusChecks
      requiredStatusCheckContexts
      allowsForcePushes
      allowsDeletions
      requiresLinearHistory
      requiresCommitSignatures
      isAdminEnforced
    }
    rules(first: 50) {
      nodes {
        type
        parameters {
          __typename
          ... on PullRequestParameters { requiredApprovingReviewCount requireCodeOwnerReview }
          ... on RequiredStatusChecksParameters { requiredStatusChecks { context } }
        }
      }
    }
  }
}`;

export const INVENTORY_QUERY = `
query Inventory($owner: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining limit resetAt }
  repositoryOwner(login: $owner) {
    __typename
    repositories(first: $first, after: $after, ownerAffiliations: OWNER, orderBy: { field: NAME, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes { ...RepositoryFields }
    }
  }
}
${REPOSITORY_FIELDS}`;

export const REPOSITORY_QUERY = `
query Repository($owner: String!, $name: String!) {
  rateLimit { cost remaining limit resetAt }
  repository(owner: $owner, name: $name) { ...RepositoryFields }
}
${REPOSITORY_FIELDS}`;

interface BranchProtectionRule {
  pattern?: string;
  requiresApprovingReviews?: boolean;
  requiredApprovingReviewCount?: number | null;
  requiresCodeOwnerReviews?: boolean;
  requiresStatusChecks?: boolean;
  requiredStatusCheckContexts?: Array<string | null> | null;
  allowsForcePushes?: boolean;
  allowsDeletions?: boolean;
  requiresLinearHistory?: boolean;
  requiresCommitSignatures?: boolean;
  isAdminEnforced?: boolean;
}

interface RulesetRule {
  type: string;
  parameters?: {
    __typename?: string;
    requiredApprovingReviewCount?: number;
    requireCodeOwnerReview?: boolean;
    requiredStatusChecks?: Array<{ context: string }>;
  } | null;
}

export interface RepositoryNode {
  databaseId: number;
  name: string;
  nameWithOwner: string;
  url: string;
  description: string | null;
  homepageUrl: string | null;
  owner: { login: string };
  isArchived: boolean;
  isDisabled: boolean;
  isEmpty: boolean;
  isFork: boolean;
  visibility: string;
  createdAt: string;
  pushedAt: string | null;
  mergeCommitAllowed: boolean;
  squashMergeAllowed: boolean;
  rebaseMergeAllowed: boolean;
  autoMergeAllowed: boolean;
  deleteBranchOnMerge: boolean;
  hasIssuesEnabled: boolean;
  hasWikiEnabled: boolean;
  hasProjectsEnabled: boolean;
  hasDiscussionsEnabled: boolean;
  repositoryTopics: { nodes: Array<{ topic: { name: string } } | null> | null } | null;
  languages: { nodes: Array<{ name: string } | null> | null } | null;
  defaultBranchRef: {
    name: string;
    target: { oid: string } | null;
    branchProtectionRule: BranchProtectionRule | null;
    rules: { nodes: Array<RulesetRule | null> | null } | null;
  } | null;
}

export interface InventoryPage {
  repositoryOwner: {
    __typename: string;
    repositories: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<RepositoryNode | null> };
  } | null;
}

/** Ruleset rules whose presence means the branch cannot be freely changed. */
const PROTECTING_RULES = new Set([
  "PULL_REQUEST",
  "NON_FAST_FORWARD",
  "DELETION",
  "UPDATE",
  "REQUIRED_STATUS_CHECKS",
  "REQUIRED_SIGNATURES",
  "REQUIRED_LINEAR_HISTORY",
  "MERGE_QUEUE",
]);

/**
 * The protection in force on the default branch. GitHub has two mechanisms — classic branch
 * protection and rulesets — and both apply at once, so each field is the stricter of the two.
 */
export function normalizeBranch(ref: NonNullable<RepositoryNode["defaultBranchRef"]>): BranchSettings {
  const classic = ref.branchProtectionRule;
  const rules = (ref.rules?.nodes ?? []).filter((rule): rule is RulesetRule => rule !== null);
  const has = (type: string) => rules.some((rule) => rule.type === type);
  const pullRequestRules = rules.filter((rule) => rule.type === "PULL_REQUEST");

  const requiresPullRequest = (classic?.requiresApprovingReviews ?? false) || pullRequestRules.length > 0;
  const requiredApprovals = Math.max(
    classic?.requiresApprovingReviews ? (classic.requiredApprovingReviewCount ?? 0) : 0,
    ...pullRequestRules.map((rule) => rule.parameters?.requiredApprovingReviewCount ?? 0),
  );
  const checks = new Set<string>();
  if (classic?.requiresStatusChecks) for (const context of classic.requiredStatusCheckContexts ?? []) if (context) checks.add(context);
  for (const rule of rules) {
    if (rule.type !== "REQUIRED_STATUS_CHECKS") continue;
    for (const check of rule.parameters?.requiredStatusChecks ?? []) checks.add(check.context);
  }

  return {
    name: ref.name,
    protected: classic != null || rules.some((rule) => PROTECTING_RULES.has(rule.type)),
    requiresPullRequest,
    requiredApprovals,
    requiresCodeOwnerReview:
      (classic?.requiresCodeOwnerReviews ?? false) || pullRequestRules.some((rule) => rule.parameters?.requireCodeOwnerReview === true),
    requiresStatusChecks: (classic?.requiresStatusChecks ?? false) || has("REQUIRED_STATUS_CHECKS"),
    requiredStatusChecks: [...checks].sort(),
    // An unprotected branch accepts force pushes and deletion; each mechanism can forbid them.
    allowsForcePush: (classic ? (classic.allowsForcePushes ?? false) : true) && !has("NON_FAST_FORWARD"),
    allowsDeletion: (classic ? (classic.allowsDeletions ?? false) : true) && !has("DELETION"),
    requiresLinearHistory: (classic?.requiresLinearHistory ?? false) || has("REQUIRED_LINEAR_HISTORY"),
    requiresSignedCommits: (classic?.requiresCommitSignatures ?? false) || has("REQUIRED_SIGNATURES"),
  };
}

export function normalizeSettings(node: RepositoryNode): NormalizedSettings {
  const settings: NormalizedSettings = {
    visibility: node.visibility.toLowerCase(),
    merge: {
      allowMergeCommit: node.mergeCommitAllowed,
      allowSquash: node.squashMergeAllowed,
      allowRebase: node.rebaseMergeAllowed,
      allowAutoMerge: node.autoMergeAllowed,
      deleteBranchOnMerge: node.deleteBranchOnMerge,
    },
    features: {
      issues: node.hasIssuesEnabled,
      wiki: node.hasWikiEnabled,
      projects: node.hasProjectsEnabled,
      discussions: node.hasDiscussionsEnabled,
    },
  };
  if (node.description?.trim()) settings.description = node.description;
  if (node.homepageUrl?.trim()) settings.homepage = node.homepageUrl;
  if (node.pushedAt) settings.lastPushAt = node.pushedAt;
  if (node.defaultBranchRef) {
    settings.defaultBranch = normalizeBranch(node.defaultBranchRef);
    // The provider's own view, in a stable order, for what the neutral model does not cover.
    const rules = (node.defaultBranchRef.rules?.nodes ?? [])
      .filter((rule): rule is RulesetRule => rule !== null)
      .map((rule) => ({ type: rule.type, parameters: rule.parameters ?? null }))
      .sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : JSON.stringify(a).localeCompare(JSON.stringify(b))));
    settings.raw = { branchProtectionRule: node.defaultBranchRef.branchProtectionRule, rules };
  }
  return settings;
}

export function normalizeRepository(node: RepositoryNode, properties: Record<string, AttributeValue> = {}): ProviderRepository {
  const repository: ProviderRepository = {
    id: String(node.databaseId),
    owner: node.owner.login,
    name: node.name,
    fullName: node.nameWithOwner,
    url: node.url,
    visibility: node.visibility.toLowerCase(),
    archived: node.isArchived,
    disabled: node.isDisabled,
    empty: node.isEmpty,
    fork: node.isFork,
    topics: (node.repositoryTopics?.nodes ?? []).flatMap((item) => (item ? [item.topic.name] : [])).sort(),
    languages: (node.languages?.nodes ?? []).flatMap((item) => (item ? [item.name] : [])),
    properties,
    createdAt: node.createdAt,
    settings: normalizeSettings(node),
  };
  if (node.pushedAt) repository.pushedAt = node.pushedAt;
  if (node.defaultBranchRef) {
    repository.defaultBranch = node.defaultBranchRef.name;
    if (node.defaultBranchRef.target?.oid) repository.headSha = node.defaultBranchRef.target.oid;
  }
  return repository;
}

/** A custom property value as an attribute. A property that is not set is left out. */
export function propertyValue(value: unknown): AttributeValue | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return undefined;
}
