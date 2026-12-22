import {
  type BranchHead,
  BranchMovedError,
  type CommitChange,
  ProviderError,
  type PullRequest,
  type RepositoryWriter,
  type WriteAccess,
} from "@lanterna-rubra/core";

import type { AzureDevOpsClient } from "./client.ts";
import { repositoryPath, splitFullName } from "./names.ts";

const ZERO = "0".repeat(40);
const HEADS = "refs/heads/";
const enc = encodeURIComponent;
/** The namespace of the permissions on Git repositories, and the bits of the three a delivery needs. */
const GIT_NAMESPACE = "2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87";
const NEEDED: ReadonlyArray<[bit: number, name: string]> = [
  [4, "Contribute"],
  [16, "Create branch"],
  [16384, "Contribute to pull requests"],
];
/** A repository that does not exist: a request to change its refs is refused for the token's scope before it is refused for the repository. */
const NO_REPOSITORY = "00000000-0000-0000-0000-000000000000";

interface RawPullRequest {
  pullRequestId: number;
  status: string;
  title?: string;
  description?: string;
  sourceRefName: string;
  targetRefName?: string;
  mergeStatus?: string;
  creationDate?: string;
  closedDate?: string;
  lastMergeSourceCommit?: { commitId: string };
  labels?: Array<{ name: string; active?: boolean }>;
  repository?: { id: string; name: string; project?: { name: string } };
  closedBy?: { id: string };
}

interface RefUpdateResult {
  name?: string;
  success?: boolean;
  updateStatus?: string;
  customMessage?: string;
}

/**
 * A pull request as the engine knows one. `mergeable` is null while the service has not worked
 * out whether it merges — which is not a no.
 */
export function pullOf(raw: RawPullRequest, organizationUrl: string, fallback?: { project: string; name: string }): PullRequest {
  const project = raw.repository?.project?.name ?? fallback?.project ?? "";
  const name = raw.repository?.name ?? fallback?.name ?? "";
  const status = raw.status === "completed" ? "merged" : raw.status === "abandoned" ? "closed" : "open";
  const pull: PullRequest = {
    // A pull request's number is its own in the whole organization: it is its identifier too.
    id: String(raw.pullRequestId),
    number: raw.pullRequestId,
    url: `${organizationUrl}/${enc(project)}/_git/${enc(name)}/pullrequest/${raw.pullRequestId}`,
    status,
    branch: raw.sourceRefName.startsWith(HEADS) ? raw.sourceRefName.slice(HEADS.length) : raw.sourceRefName,
    headSha: raw.lastMergeSourceCommit?.commitId ?? "",
  };
  if (status === "open") {
    const merge = (raw.mergeStatus ?? "notSet").toLowerCase();
    pull.mergeable = merge === "succeeded" ? true : merge === "queued" || merge === "notset" ? null : false;
  }
  if (raw.labels !== undefined) pull.labels = raw.labels.filter((label) => label.active !== false).map((label) => label.name);
  if (raw.closedDate !== undefined) {
    if (status === "merged") pull.mergedAt = raw.closedDate;
    if (status !== "open") pull.closedAt = raw.closedDate;
  }
  if (raw.description !== undefined) pull.body = raw.description;
  return pull;
}

/** Who the client's credential is, as the service knows it: the identifier pull requests and their threads name people by. */
const selves = new WeakMap<AzureDevOpsClient, Promise<string>>();
export function selfOf(client: AzureDevOpsClient): Promise<string> {
  let self = selves.get(client);
  if (!self) {
    self = client
      .get<{ authenticatedUser?: { id?: string } }>("identity.self", "/_apis/connectionData", { version: "7.1-preview.1" })
      .then((data) => {
        const id = data.authenticatedUser?.id;
        if (id === undefined) throw new ProviderError("The service did not say whose token this is");
        return id.toLowerCase();
      });
    selves.set(client, self);
    self.catch(() => selves.delete(client));
  }
  return self;
}

/**
 * Whether the client's token may deliver fixes in a project: its scope first — asked with a
 * request that changes nothing — and then what its owner is permitted, in one question for the
 * three permissions a delivery needs.
 */
export async function writeAccessOf(client: AzureDevOpsClient, project: string): Promise<WriteAccess> {
  const scope = await client.request("access.scope", `/${enc(project)}/_apis/git/repositories/${NO_REPOSITORY}/refs`, {
    method: "POST",
    body: [],
    expect: [400, 401, 403, 404],
  });
  await scope.body?.cancel();
  if (scope.status === 401 || scope.status === 403)
    return {
      granted: false,
      missing: ["Code: Read & write"],
      workflows: false,
      reason: "The token's scope does not include writing code (Code: Read & write).",
    };
  const found = await client.request("access.project", `/_apis/projects/${enc(project)}`, { expect: [401, 403, 404] });
  if (found.status !== 200) {
    await found.body?.cancel();
    // What the token's owner is permitted cannot be asked with this token: its scope allows writing, and a delivery will say what does not.
    return { granted: true, missing: [], workflows: false };
  }
  const { id } = await found.json<{ id: string }>();
  const asked = await client.request("access.permissions", "/_apis/security/permissionevaluationbatch", {
    method: "POST",
    body: {
      alwaysAllowAdministrators: true,
      evaluations: NEEDED.map(([bit]) => ({ securityNamespaceId: GIT_NAMESPACE, token: `repoV2/${id}`, permissions: bit })),
    },
    expect: [401, 403],
  });
  if (asked.status !== 200) {
    await asked.body?.cancel();
    return { granted: true, missing: [], workflows: false };
  }
  const { evaluations } = await asked.json<{ evaluations?: Array<{ permissions: number; value?: boolean }> }>();
  const missing = NEEDED.filter(([bit]) => evaluations?.find((item) => item.permissions === bit)?.value !== true).map(([, name]) => name);
  return { granted: missing.length === 0, missing, workflows: false };
}

/** The value of a thread's property, which the service wraps with its type. */
function property(properties: Record<string, unknown> | undefined, name: string): string | undefined {
  const raw = properties?.[name];
  const value = raw !== null && typeof raw === "object" && "$value" in raw ? (raw as { $value: unknown }).$value : raw;
  return value === undefined || value === null ? undefined : String(value);
}

/**
 * Who abandoned a pull request. The pull request itself does not say: it is in the thread the
 * service writes when the status changes, which names the one who changed it.
 */
async function abandonedBy(client: AzureDevOpsClient, fullName: string, number: number): Promise<string | undefined> {
  const { value } = await client.get<{
    value?: Array<{ id: number; properties?: Record<string, unknown>; identities?: Record<string, { id?: string }> }>;
  }>("pulls.threads", `${repositoryPath(fullName)}/pullRequests/${number}/threads`);
  const changes = (value ?? [])
    .filter(
      (thread) =>
        property(thread.properties, "CodeReviewThreadType") === "StatusUpdate" &&
        property(thread.properties, "CodeReviewStatus") === "Abandoned",
    )
    .sort((a, b) => b.id - a.id);
  const latest = changes[0];
  const index = property(latest?.properties, "CodeReviewStatusUpdatedByIdentity");
  return index === undefined ? undefined : latest?.identities?.[index]?.id?.toLowerCase();
}

/**
 * The state of many pull requests. Those that are still open come a hundred to a request, with
 * their labels and whether they merge: the pull requests the token's owner created and that are
 * active, across the project. One that is no longer among them is asked for by itself — once,
 * since the engine asks only about those it holds open — with who closed it. Whether its
 * branch is still there is asked of every one, open or not: the service leaves a pull request
 * active when its branch is deleted, and says nothing of it in the pull request.
 */
const BRANCH_QUESTIONS_AT_ONCE = 6;

export async function pullRequestsOf(
  client: AzureDevOpsClient,
  project: string,
  ids: readonly string[],
): Promise<Map<string, PullRequest>> {
  const out = new Map<string, PullRequest>();
  const wanted = new Set(ids.filter((id) => /^[1-9][0-9]{0,15}$/.test(id)));
  if (wanted.size === 0) return out;
  const self = await selfOf(client);
  const base = `/${enc(project)}/_apis/git/pullrequests`;
  const fullNameOf = (raw: RawPullRequest) => `${raw.repository?.project?.name ?? project}/${raw.repository?.name ?? ""}`;
  // Asked of the refs: a pull request keeps the name of its branch after the branch is gone.
  const branchOf = async (raw: RawPullRequest, pull: PullRequest): Promise<void> => {
    if (raw.repository?.name === undefined) return;
    const refs = await client.request(
      "repository.ref",
      `${repositoryPath(fullNameOf(raw))}/refs?filter=${enc(raw.sourceRefName.replace(/^refs\//, ""))}`,
      { expect: [404] },
    );
    if (refs.status !== 200) return;
    const { value } = await refs.json<{ value?: Array<{ name: string }> }>();
    pull.branchExists = value?.some((item) => item.name === raw.sourceRefName) ?? false;
  };
  const open: Array<[RawPullRequest, PullRequest]> = [];
  for await (const page of client.paged<RawPullRequest>(
    "pulls.state",
    `${base}?searchCriteria.creatorId=${self}&searchCriteria.status=active`,
  )) {
    for (const raw of page) {
      const id = String(raw.pullRequestId);
      if (!wanted.has(id)) continue;
      const pull = pullOf(raw, client.url);
      out.set(id, pull);
      open.push([raw, pull]);
    }
    if (out.size === wanted.size) break;
  }
  // A few at a time: one small request for each open pull request.
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(BRANCH_QUESTIONS_AT_ONCE, open.length) }, async () => {
      for (let item = open[next++]; item !== undefined; item = open[next++]) await branchOf(item[0], item[1]);
    }),
  );
  for (const id of wanted) {
    if (out.has(id)) continue;
    const response = await client.request("pulls.one", `${base}/${id}`, { expect: [404] });
    if (response.status !== 200) continue;
    const raw = await response.json<RawPullRequest>();
    const pull = pullOf(raw, client.url);
    await branchOf(raw, pull);
    if (pull.status === "closed" && raw.repository?.name !== undefined) {
      const by = raw.closedBy?.id?.toLowerCase() ?? (await abandonedBy(client, fullNameOf(raw), raw.pullRequestId).catch(() => undefined));
      if (by !== undefined) pull.closedBySelf = by === self;
    }
    out.set(id, pull);
  }
  return out;
}

/** The write side for one repository. The credential is the client's: the token that writes. */
export class AzureDevOpsWriter implements RepositoryWriter {
  private readonly base: string;
  private readonly names: { project: string; name: string };

  constructor(
    private readonly client: AzureDevOpsClient,
    private readonly fullName: string,
  ) {
    this.base = repositoryPath(fullName);
    this.names = splitFullName(fullName);
  }

  private async headOf(branch: string): Promise<string | undefined> {
    const name = `${HEADS}${branch}`;
    const { value } = await this.client.get<{ value?: Array<{ name: string; objectId: string }> }>(
      "branch.read",
      `${this.base}/refs?filter=${enc(`heads/${branch}`)}`,
    );
    return value?.find((item) => item.name === name)?.objectId;
  }

  async readBranch(branch: string): Promise<BranchHead | null> {
    const sha = await this.headOf(branch);
    if (sha === undefined) return null;
    const commit = await this.client.get<{ comment?: string; parents?: string[] }>("branch.commit", `${this.base}/commits/${sha}`);
    return { sha, message: commit.comment ?? "", parents: commit.parents ?? [] };
  }

  /** Change the refs named, each from where it is said to be. The service answers for each ref by itself. */
  private async updateRefs(
    kind: string,
    updates: Array<{ name: string; oldObjectId: string; newObjectId: string }>,
  ): Promise<RefUpdateResult[]> {
    const { value } = await this.client.get<{ value?: RefUpdateResult[] }>(kind, `${this.base}/refs`, { method: "POST", body: updates });
    return value ?? [];
  }

  /** Whether each path of a change set is in the commit it is made on: the service is told to add, to edit or to delete. */
  private async existing(base: string, changes: readonly CommitChange[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const change of changes) {
      const response = await this.client.request(
        "commit.item",
        `${this.base}/items?path=${enc(`/${change.path}`)}&versionDescriptor.version=${base}&versionDescriptor.versionType=commit&$format=json`,
        { expect: [404] },
      );
      await response.body?.cancel();
      if (response.status === 200) found.add(change.path);
    }
    return found;
  }

  /** One commit of `changes` on `base`, pushed to a ref that is not there yet. Refused with a 409 when it is. */
  private async push(ref: string, base: string, message: string, changes: readonly CommitChange[]): Promise<string> {
    const existing = await this.existing(base, changes);
    const body = {
      refUpdates: [{ name: ref, oldObjectId: base }],
      commits: [
        {
          comment: message,
          changes: changes.flatMap((change) => {
            const item = { path: `/${change.path}` };
            if (change.content === null) return existing.has(change.path) ? [{ changeType: "delete", item }] : [];
            return [
              {
                changeType: existing.has(change.path) ? "edit" : "add",
                item,
                // Its bytes, exactly: text would be given the line ends and the encoding the service thinks best.
                newContent: { content: Buffer.from(change.content, "utf8").toString("base64"), contentType: "base64encoded" },
              },
            ];
          }),
        },
      ],
    };
    const response = await this.client.request("commit.push", `${this.base}/pushes`, { method: "POST", body, expect: [409] });
    if (response.status === 409) {
      await response.body?.cancel();
      throw new BranchMovedError(`${ref.slice(HEADS.length)} exists already in ${this.fullName}, or is not where the push expected it`);
    }
    const pushed = await response.json<{ commits?: Array<{ commitId: string }>; refUpdates?: Array<{ newObjectId: string }> }>();
    const sha = pushed.refUpdates?.[0]?.newObjectId ?? pushed.commits?.[0]?.commitId;
    if (sha === undefined) throw new ProviderError(`The push to ${this.fullName} did not say what it made`);
    return sha;
  }

  async commit(input: {
    branch: string;
    base: string;
    message: string;
    changes: readonly CommitChange[];
    replace?: string;
  }): Promise<{ sha: string }> {
    const ref = `${HEADS}${input.branch}`;
    if (input.replace === undefined) return { sha: await this.push(ref, input.base, input.message, input.changes) };

    // The branch is moved to a commit that does not descend from its head. A push makes a commit
    // only on top of where a ref is, so the commit is made on a ref of its own, on the base; the
    // branch is moved to it from where the caller says it is; and the other ref is taken away.
    const head = await this.headOf(input.branch);
    if (head !== input.replace)
      throw new BranchMovedError(
        `${input.branch} in ${this.fullName} is ${head === undefined ? "gone" : `at ${head}`}, not at ${input.replace}`,
      );
    const beside = `${ref}--moving-${crypto.randomUUID().slice(0, 8)}`;
    const sha = await this.push(beside, input.base, input.message, input.changes);
    try {
      const [moved] = await this.updateRefs("commit.move", [{ name: ref, oldObjectId: input.replace, newObjectId: sha }]);
      if (moved?.success !== true) {
        if (moved?.updateStatus === "staleOldObjectId")
          throw new BranchMovedError(`${input.branch} in ${this.fullName} is no longer at ${input.replace}`);
        throw new ProviderError(
          `${input.branch} in ${this.fullName} could not be moved: ${moved?.customMessage ?? moved?.updateStatus ?? "the service did not say why"}`,
        );
      }
    } finally {
      await this.updateRefs("commit.cleanup", [{ name: beside, oldObjectId: sha, newObjectId: ZERO }]).catch(() => {});
    }
    return { sha };
  }

  private pull(raw: RawPullRequest): PullRequest {
    return pullOf(raw, this.client.url, this.names);
  }

  async findPullRequest(branch: string): Promise<PullRequest | null> {
    const { value } = await this.client.get<{ value?: RawPullRequest[] }>(
      "pulls.find",
      `${this.base}/pullrequests?searchCriteria.sourceRefName=${enc(`${HEADS}${branch}`)}&searchCriteria.status=all&$top=100`,
    );
    const all = value ?? [];
    const found = all.find((raw) => raw.status === "active") ?? [...all].sort((a, b) => b.pullRequestId - a.pullRequestId)[0];
    return found ? this.pull(found) : null;
  }

  async openPullRequest(input: { branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const response = await this.client.request("pulls.open", `${this.base}/pullrequests`, {
      method: "POST",
      body: {
        sourceRefName: `${HEADS}${input.branch}`,
        targetRefName: `${HEADS}${input.base}`,
        title: input.title,
        description: input.body,
      },
      expect: [409],
    });
    if (response.status === 409) {
      const text = await response.text().catch(() => "");
      // What every provider says for it: the branch has an open pull request already.
      throw new ProviderError(
        `pulls.open: ${input.branch} in ${this.fullName} has an active pull request already. ${text.slice(0, 200)}`.trim(),
        422,
      );
    }
    const pull = this.pull(await response.json<RawPullRequest>());
    // The service works out the source's commit a moment after it answers.
    if (pull.headSha === "") pull.headSha = (await this.headOf(input.branch)) ?? "";
    return pull;
  }

  async updatePullRequest(number: number, changes: { title?: string; body?: string }): Promise<void> {
    const body: Record<string, string> = {};
    if (changes.title !== undefined) body.title = changes.title;
    if (changes.body !== undefined) body.description = changes.body;
    if (Object.keys(body).length === 0) return;
    await (await this.client.request("pulls.update", `${this.base}/pullrequests/${number}`, { method: "PATCH", body })).body?.cancel();
  }

  async closePullRequest(number: number): Promise<void> {
    await (
      await this.client.request("pulls.close", `${this.base}/pullrequests/${number}`, { method: "PATCH", body: { status: "abandoned" } })
    ).body?.cancel();
  }

  async comment(number: number, body: string): Promise<void> {
    // A thread of one comment, closed from the start: it says something, and asks nobody to resolve it.
    await (
      await this.client.request("pulls.comment", `${this.base}/pullRequests/${number}/threads`, {
        method: "POST",
        body: { comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: 4 },
      })
    ).body?.cancel();
  }

  /** Every label asked for: at Azure DevOps a label exists by being put on. */
  async label(number: number, labels: readonly string[]): Promise<string[]> {
    const on: string[] = [];
    for (const name of labels) {
      const response = await this.client.request("pulls.label", `${this.base}/pullRequests/${number}/labels`, {
        method: "POST",
        body: { name },
        version: "7.1-preview.1",
      });
      await response.body?.cancel();
      on.push(name);
    }
    return on;
  }

  async deleteBranch(branch: string): Promise<void> {
    const head = await this.headOf(branch);
    if (head === undefined) return;
    const [removed] = await this.updateRefs("branch.delete", [{ name: `${HEADS}${branch}`, oldObjectId: head, newObjectId: ZERO }]);
    if (removed?.success === true || removed?.updateStatus === "succeededNonExistentRef") return;
    // Moved in between: whoever moved it has a use for it.
    if (removed?.updateStatus === "staleOldObjectId")
      throw new BranchMovedError(`${branch} in ${this.fullName} moved while it was being removed`);
    throw new ProviderError(
      `${branch} in ${this.fullName} could not be removed: ${removed?.customMessage ?? removed?.updateStatus ?? "the service did not say why"}`,
    );
  }

  async changedFiles(number: number): Promise<Map<string, string | null>> {
    const base = `${this.base}/pullRequests/${number}/iterations`;
    const { value } = await this.client.get<{ value?: Array<{ id: number }> }>("pulls.iterations", base);
    const latest = Math.max(0, ...(value ?? []).map((iteration) => iteration.id));
    const files = new Map<string, string | null>();
    if (latest === 0) return files;
    // Against the base of the pull request, not against the iteration before.
    for (let skip = 0; ;) {
      const page = await this.client.get<{
        changeEntries?: Array<{
          changeType?: string;
          originalPath?: string;
          item?: { path?: string | null; objectId?: string; isFolder?: boolean; gitObjectType?: string };
        }>;
        nextSkip?: number;
      }>("pulls.files", `${base}/${latest}/changes?$top=2000&$skip=${skip}&$compareTo=0`);
      for (const entry of page.changeEntries ?? []) {
        if (entry.item?.isFolder === true || entry.item?.gitObjectType === "tree") continue;
        const kinds = (entry.changeType ?? "").toLowerCase();
        const bare = (path: string) => path.replace(/^\/+/, "");
        if (kinds.includes("delete")) {
          const path = entry.item?.path ?? entry.originalPath;
          if (path) files.set(bare(path), null);
          continue;
        }
        // A file that was moved is gone from where it was.
        if (kinds.includes("rename") && entry.originalPath) files.set(bare(entry.originalPath), null);
        if (entry.item?.path && entry.item.objectId) files.set(bare(entry.item.path), entry.item.objectId.toLowerCase());
      }
      if (!page.nextSkip || page.nextSkip <= skip) break;
      skip = page.nextSkip;
    }
    return files;
  }
}
