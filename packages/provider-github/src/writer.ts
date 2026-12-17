import {
  type BranchHead,
  BranchMovedError,
  type CommitChange,
  ProviderError,
  type PullRequest,
  type RepositoryWriter,
} from "@lanterna-rubra/core";

import type { GitHubClient } from "./client.ts";

interface RestPull {
  node_id: string;
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  closed_at: string | null;
  mergeable?: boolean | null;
  body: string | null;
  head: { ref: string; sha: string };
  labels?: Array<{ name: string }>;
}

function pullOf(raw: RestPull): PullRequest {
  const pull: PullRequest = {
    id: raw.node_id,
    number: raw.number,
    url: raw.html_url,
    status: raw.merged_at !== null ? "merged" : raw.state === "open" ? "open" : "closed",
    branch: raw.head.ref,
    headSha: raw.head.sha,
    body: raw.body ?? "",
  };
  if (raw.mergeable !== undefined) pull.mergeable = raw.mergeable;
  if (raw.labels !== undefined) pull.labels = raw.labels.map((label) => label.name);
  if (raw.merged_at !== null) pull.mergedAt = raw.merged_at;
  if (raw.closed_at !== null) pull.closedAt = raw.closed_at;
  return pull;
}

/** A branch name as part of a path: its slashes stay, everything else is escaped. */
const refPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/**
 * The write side of GitHub for one repository, through the Git Data API: a tree, a commit and a
 * ref. A commit made this way without an author is signed by GitHub and shown as verified and
 * made by the App (docs/validations/v12-writing-to-github.md).
 */
export class GitHubWriter implements RepositoryWriter {
  constructor(
    private readonly client: GitHubClient,
    private readonly fullName: string,
    private readonly token: string,
  ) {}

  private request(kind: string, path: string, init: { method?: string; body?: unknown; expect?: number[] } = {}) {
    // Requests that create content are not repeated blindly: delivery looks at what is there and continues.
    return this.client.request(kind, `/repos/${this.fullName}${path}`, { ...init, token: this.token, maxRetries: init.method ? 1 : 3 });
  }

  async readBranch(branch: string): Promise<BranchHead | null> {
    const ref = await this.request("write.read_branch", `/git/ref/heads/${refPath(branch)}`, { expect: [404] });
    if (ref.status !== 200) return null;
    const { object } = await ref.json<{ object: { sha: string } }>();
    const commit = await this.request("write.read_commit", `/git/commits/${object.sha}`);
    const body = await commit.json<{ sha: string; message: string; parents: Array<{ sha: string }> }>();
    return { sha: body.sha, message: body.message, parents: body.parents.map((parent) => parent.sha) };
  }

  async commit(input: {
    branch: string;
    base: string;
    message: string;
    changes: readonly CommitChange[];
    replace?: string;
  }): Promise<{ sha: string }> {
    const base = await this.request("write.read_commit", `/git/commits/${input.base}`, { expect: [404] });
    if (base.status !== 200) throw new ProviderError(`The commit ${input.base} is not in ${this.fullName} any more`, 404);
    const baseTree = (await base.json<{ tree: { sha: string } }>()).tree.sha;
    const tree = await this.request("write.tree", "/git/trees", {
      method: "POST",
      body: {
        base_tree: baseTree,
        tree: input.changes.map((change) =>
          change.content === null
            ? { path: change.path, mode: "100644", type: "blob", sha: null }
            : { path: change.path, mode: change.mode ?? "100644", type: "blob", content: change.content },
        ),
      },
    });
    const treeSha = (await tree.json<{ sha: string }>()).sha;
    // No author and no committer: the commit is the App's, and GitHub signs it.
    const commit = await this.request("write.commit", "/git/commits", {
      method: "POST",
      body: { message: input.message, tree: treeSha, parents: [input.base] },
    });
    const sha = (await commit.json<{ sha: string }>()).sha;

    if (input.replace === undefined) {
      const created = await this.request("write.ref", "/git/refs", {
        method: "POST",
        body: { ref: `refs/heads/${input.branch}`, sha },
        expect: [422],
      });
      if (created.status === 422) {
        // 422 is also how a rule of the repository says no. Only "it exists" is worth another look.
        const said = (await created.json<{ message?: string }>().catch(() => ({}) as { message?: string })).message ?? "";
        if (/already exists/i.test(said)) throw new BranchMovedError(`The branch ${input.branch} exists already in ${this.fullName}`);
        throw new ProviderError(`write.ref: 422 ${said.split("\n").filter(Boolean).join(" ")}`.trim(), 422);
      }
      return { sha };
    }
    // Moving is forced, so the branch is looked at first: whatever is there now must be what the caller knows.
    const current = await this.request("write.read_branch", `/git/ref/heads/${refPath(input.branch)}`, { expect: [404] });
    const head = current.status === 200 ? (await current.json<{ object: { sha: string } }>()).object.sha : undefined;
    if (head !== input.replace)
      throw new BranchMovedError(
        head === undefined
          ? `The branch ${input.branch} is gone from ${this.fullName}`
          : `The branch ${input.branch} in ${this.fullName} is at ${head}, not at ${input.replace}`,
      );
    await this.request("write.ref", `/git/refs/heads/${refPath(input.branch)}`, { method: "PATCH", body: { sha, force: true } });
    return { sha };
  }

  async findPullRequest(branch: string): Promise<PullRequest | null> {
    const owner = this.fullName.slice(0, this.fullName.indexOf("/"));
    const response = await this.request(
      "write.find_pull",
      `/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=20`,
    );
    const pulls = (await response.json<RestPull[]>()).filter((pull) => pull.head.ref === branch);
    const found = pulls.find((pull) => pull.state === "open") ?? pulls[0];
    return found ? pullOf(found) : null;
  }

  async openPullRequest(input: { branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const response = await this.request("write.pull", "/pulls", {
      method: "POST",
      body: { title: input.title, head: input.branch, base: input.base, body: input.body, maintainer_can_modify: false },
    });
    return pullOf(await response.json<RestPull>());
  }

  async updatePullRequest(number: number, changes: { title?: string; body?: string }): Promise<void> {
    await this.request("write.pull_update", `/pulls/${number}`, { method: "PATCH", body: changes });
  }

  async closePullRequest(number: number): Promise<void> {
    await this.request("write.pull_close", `/pulls/${number}`, { method: "PATCH", body: { state: "closed" } });
  }

  async comment(number: number, body: string): Promise<void> {
    await this.request("write.comment", `/issues/${number}/comments`, { method: "POST", body: { body } });
  }

  async label(number: number, labels: readonly string[]): Promise<string[]> {
    if (labels.length === 0) return [];
    // Adding a label that does not exist would create it, and a label once created cannot be
    // taken back with these permissions. So: only the ones that are there.
    const wanted = new Map(labels.map((label) => [label.toLowerCase(), label]));
    const existing: string[] = [];
    for await (const page of this.client.paginate<{ name: string }>("write.labels", `/repos/${this.fullName}/labels?per_page=100`, {
      expect: [403, 404],
      token: this.token,
    })) {
      for (const label of page) if (wanted.has(label.name.toLowerCase())) existing.push(label.name);
    }
    if (existing.length === 0) return [];
    const response = await this.request("write.label", `/issues/${number}/labels`, {
      method: "POST",
      body: { labels: existing },
      expect: [403, 404, 422],
    });
    return response.status === 200 ? existing : [];
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.request("write.ref_delete", `/git/refs/heads/${refPath(branch)}`, { method: "DELETE", expect: [404, 422] });
  }

  async changedFiles(number: number): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    interface File {
      filename: string;
      status: string;
      sha: string | null;
      previous_filename?: string;
    }
    for await (const page of this.client.paginate<File>("write.pull_files", `/repos/${this.fullName}/pulls/${number}/files?per_page=100`, {
      token: this.token,
    })) {
      for (const file of page) {
        if (file.status === "removed") out.set(file.filename, null);
        else {
          out.set(file.filename, file.sha);
          if (file.status === "renamed" && file.previous_filename !== undefined) out.set(file.previous_filename, null);
        }
      }
    }
    return out;
  }
}

/** The state of pull requests, a hundred to a request and a point (docs/validations/v12-writing-to-github.md, V13). */
export const PULL_REQUESTS_QUERY = `query PullRequests($ids: [ID!]!) {
  rateLimit { limit remaining resetAt }
  nodes(ids: $ids) {
    ... on PullRequest {
      id number url state mergeable headRefOid headRefName closedAt mergedAt
      headRef { id }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { actor { __typename login } } } }
    }
  }
}`;

export interface PullRequestNode {
  id: string;
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  headRefOid: string;
  headRefName: string;
  closedAt: string | null;
  mergedAt: string | null;
  headRef: { id: string } | null;
  timelineItems: { nodes: Array<{ actor?: { __typename: string; login: string } | null } | null> };
}

const bare = (login: string) => login.replace(/\[bot\]$/, "").toLowerCase();

export function pullOfNode(node: PullRequestNode, self: string | undefined): PullRequest {
  const pull: PullRequest = {
    id: node.id,
    number: node.number,
    url: node.url,
    status: node.state === "MERGED" ? "merged" : node.state === "OPEN" ? "open" : "closed",
    branch: node.headRefName,
    headSha: node.headRefOid,
    branchExists: node.headRef !== null,
    mergeable: node.mergeable === "UNKNOWN" ? null : node.mergeable === "MERGEABLE",
  };
  if (node.mergedAt !== null) pull.mergedAt = node.mergedAt;
  if (node.closedAt !== null) pull.closedAt = node.closedAt;
  if (pull.status === "closed") {
    const actor = node.timelineItems.nodes[0]?.actor;
    // Who closed it is known only when the provider says who, and who we are.
    if (actor && self !== undefined) pull.closedBySelf = actor.__typename === "Bot" && bare(actor.login) === bare(self);
  }
  return pull;
}
