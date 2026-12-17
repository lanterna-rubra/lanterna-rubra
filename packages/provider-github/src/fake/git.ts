/**
 * The write side of the stand-in: branches, commits and pull requests, the permissions of the
 * token that asks, and what people do to a pull request — as calls a test makes. It answers as
 * github.com was seen to answer (docs/validations/v12-writing-to-github.md).
 */
import { gitBlobSha } from "@lanterna-rubra/core";

export type GitFiles = Record<string, string | Uint8Array>;

export interface FakeCommit {
  sha: string;
  parents: string[];
  message: string;
  tree: string;
  /** The login of whoever made it: `<app>[bot]` for a commit made through the API without an author. */
  author: string;
  /** Whether GitHub would show it as verified. */
  verified: boolean;
}

export interface FakePull {
  number: number;
  nodeId: string;
  title: string;
  body: string;
  /** The branch it was opened from. */
  head: string;
  headSha: string;
  base: string;
  state: "open" | "closed";
  merged: boolean;
  createdBy: string;
  closedBy?: string;
  createdAt: string;
  closedAt?: string;
  mergedAt?: string;
  labels: string[];
  comments: Array<{ by: string; body: string }>;
}

/** One request that could change something, as the stand-in received it. */
export interface FakeWrite {
  kind: string;
  repository: string;
  method: string;
  path: string;
  /** The token it carried. */
  token: string;
  status: number;
  /** When it arrived, by the system's clock — whatever time the fake is told it is: what a pace is measured by. */
  at: number;
}

interface Tree {
  files: GitFiles;
  /** Paths that are executable. */
  executable: Set<string>;
}

interface RepositoryGit {
  commits: Map<string, FakeCommit>;
  trees: Map<string, Tree>;
  branches: Map<string, string>;
  pulls: FakePull[];
  labels: Set<string>;
  labelsCreated: string[];
  /** Patterns of branch names a rule forbids creating. */
  forbidden: RegExp[];
}

/** What the write side needs to know about the estate. */
export interface GitHost {
  owner: string;
  appSlug: string;
  repository(name: string): { id: number; name: string; defaultBranch: string; archived: boolean; empty: boolean } | undefined;
  /** The name a repository has now. */
  nameOf(id: number): string | undefined;
  /** The head of the default branch, its files, and the head before it. */
  head(name: string): { sha: string; files: GitFiles; executable: string[]; parent?: string };
  /** The files of an earlier head of the default branch, when it is remembered. */
  earlier(name: string, sha: string): { files: GitFiles; executable: string[]; parent?: string } | undefined;
  /** Put a new commit on the default branch: what merging does. */
  advance(name: string, files: GitFiles): string;
  now(): Date;
}

export interface Caller {
  token: string;
  /** Undefined: a personal token, which may do whatever its owner may. */
  permissions?: Record<string, string>;
}

function hex(input: string): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex").slice(0, 40);
}

const text = (content: string | Uint8Array) => (typeof content === "string" ? content : new TextDecoder().decode(content));
const WORKFLOW = /^\.github\/workflows\//;

export class FakeGit {
  /** Every request that could change something, in order. */
  readonly writes: FakeWrite[] = [];
  /** How often the first question about a new pull request is answered "not known yet". */
  mergeableUnknownFor = 0;
  private readonly state = new Map<number, RepositoryGit>();
  private counter = 1;
  private readonly asked = new Map<string, number>();

  constructor(private readonly host: GitHost) {}

  private of(name: string): RepositoryGit {
    const repository = this.host.repository(name);
    if (!repository) throw new Error(`The fake has no repository "${name}"`);
    let git = this.state.get(repository.id);
    if (!git) {
      git = {
        commits: new Map(),
        trees: new Map(),
        branches: new Map(),
        pulls: [],
        labels: new Set(["bug", "documentation", "enhancement"]),
        labelsCreated: [],
        forbidden: [],
      };
      this.state.set(repository.id, git);
    }
    return git;
  }

  private bot(): string {
    return `${this.host.appSlug}[bot]`;
  }

  // -------------------------------------------------------------------------------------------
  // The object model
  // -------------------------------------------------------------------------------------------

  /** A commit by its name: one made through the API, or a head of the default branch. */
  private commit(name: string, sha: string): (FakeCommit & { treeOf(): Tree }) | undefined {
    const git = this.of(name);
    const made = git.commits.get(sha);
    if (made) return { ...made, treeOf: () => git.trees.get(made.tree) as Tree };
    const head = this.host.head(name);
    const found = head.sha === sha ? head : this.host.earlier(name, sha);
    if (!found) return undefined;
    const tree = `t${hex(`tree-of:${sha}`).slice(1)}`;
    const value: Tree = { files: found.files, executable: new Set(found.executable) };
    git.trees.set(tree, value);
    return {
      sha,
      parents: found.parent === undefined ? [] : [found.parent],
      message: `Commit ${sha.slice(0, 7)}`,
      tree,
      author: "somebody",
      verified: false,
      treeOf: () => value,
    };
  }

  private branchHead(name: string, branch: string): string | undefined {
    const repository = this.host.repository(name);
    if (!repository || repository.empty) return undefined;
    if (branch === repository.defaultBranch) return this.host.head(name).sha;
    return this.of(name).branches.get(branch);
  }

  private storeTree(name: string, tree: Tree): string {
    const listing = Object.keys(tree.files)
      .sort()
      .map((path) => `${tree.executable.has(path) ? "100755" : "100644"} ${path} ${gitBlobSha(tree.files[path] as string | Uint8Array)}`)
      .join("\n");
    const sha = hex(`tree:${listing}`);
    this.of(name).trees.set(sha, tree);
    return sha;
  }

  private makeCommit(name: string, input: { tree: string; parents: string[]; message: string; author?: string }): FakeCommit {
    const commit: FakeCommit = {
      // A commit carries the moment it was made: the same tree, parents and message give a new name every time.
      sha: hex(`commit:${input.tree}:${input.parents.join(",")}:${input.message}:${this.counter++}`),
      parents: input.parents,
      message: input.message,
      tree: input.tree,
      author: input.author ?? this.bot(),
      verified: input.author === undefined,
    };
    this.of(name).commits.set(commit.sha, commit);
    return commit;
  }

  /** Every commit a commit is built on, itself included. */
  private ancestors(name: string, sha: string): Set<string> {
    const seen = new Set<string>();
    for (const stack = [sha]; stack.length > 0;) {
      const current = stack.pop() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...(this.commit(name, current)?.parents ?? []));
    }
    return seen;
  }

  /** The newest commit of the base branch that the head is built on. */
  private mergeBase(name: string, headSha: string, base: string): string | undefined {
    const mine = this.ancestors(name, headSha);
    for (let sha = this.branchHead(name, base); sha !== undefined; sha = this.commit(name, sha)?.parents[0]) {
      if (mine.has(sha)) return sha;
    }
    return undefined;
  }

  /** What a branch changes against where it left its base: path → new content, or null. */
  private changes(name: string, headSha: string, base: string): Map<string, string | Uint8Array | null> {
    const out = new Map<string, string | Uint8Array | null>();
    const from = this.mergeBase(name, headSha, base);
    const before = from === undefined ? {} : (this.commit(name, from)?.treeOf().files ?? {});
    const after = this.commit(name, headSha)?.treeOf().files ?? {};
    for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const was = before[path];
      const is = after[path];
      if (is === undefined) out.set(path, null);
      else if (was === undefined || text(was) !== text(is)) out.set(path, is);
    }
    return out;
  }

  private mergeable(name: string, pull: FakePull): boolean {
    const from = this.mergeBase(name, pull.headSha, pull.base);
    const baseHead = this.branchHead(name, pull.base);
    if (from === undefined || baseHead === undefined) return false;
    const then = this.commit(name, from)?.treeOf().files ?? {};
    const now = this.commit(name, baseHead)?.treeOf().files ?? {};
    for (const [path, content] of this.changes(name, pull.headSha, pull.base)) {
      const was = then[path];
      const is = now[path];
      const moved = (was === undefined) !== (is === undefined) || (was !== undefined && is !== undefined && text(was) !== text(is));
      // The base changed the same file, and not to what the pull request makes of it.
      if (moved && !(content !== null && is !== undefined && text(is) === text(content)) && !(content === null && is === undefined))
        return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------------------------
  // What a test looks at
  // -------------------------------------------------------------------------------------------

  pulls(name: string): FakePull[] {
    return this.of(name).pulls;
  }

  pull(name: string, number: number): FakePull {
    const pull = this.of(name).pulls.find((item) => item.number === number);
    if (!pull) throw new Error(`${name} has no pull request #${number}`);
    return pull;
  }

  branches(name: string): Record<string, string> {
    return Object.fromEntries(this.of(name).branches);
  }

  commitOf(name: string, sha: string): FakeCommit | undefined {
    const commit = this.commit(name, sha);
    if (!commit) return undefined;
    const { treeOf: _treeOf, ...plain } = commit;
    return plain;
  }

  /** The files of a commit, as text. */
  filesAt(name: string, sha: string): Record<string, string> {
    const tree = this.commit(name, sha)?.treeOf();
    if (!tree) throw new Error(`${name} has no commit ${sha}`);
    return Object.fromEntries(Object.entries(tree.files).map(([path, content]) => [path, text(content)]));
  }

  executablesAt(name: string, sha: string): string[] {
    return [...(this.commit(name, sha)?.treeOf().executable ?? [])].sort();
  }

  /** What a pull request changes: path → content, or null for a removed file. */
  diffOf(name: string, number: number): Record<string, string | null> {
    const pull = this.pull(name, number);
    return Object.fromEntries(
      [...this.changes(name, pull.headSha, pull.base)].map(([path, content]) => [path, content === null ? null : text(content)]),
    );
  }

  labelsCreated(name: string): string[] {
    return this.of(name).labelsCreated;
  }

  addLabel(name: string, label: string): void {
    this.of(name).labels.add(label);
  }

  /** A rule of the repository forbids creating branches that match. */
  forbidBranches(name: string, pattern: RegExp): void {
    this.of(name).forbidden.push(pattern);
  }

  /** Requests that could change something, by kind. */
  writeCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const write of this.writes) if (write.status < 400) out[write.kind] = (out[write.kind] ?? 0) + 1;
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // What people do
  // -------------------------------------------------------------------------------------------

  /** Merge a pull request, as a person who presses the button. Returns the new head of the base. */
  merge(name: string, number: number, by = "alice"): string {
    const pull = this.pull(name, number);
    if (pull.state !== "open") throw new Error(`#${number} is not open`);
    const files = { ...this.host.head(name).files };
    for (const [path, content] of this.changes(name, pull.headSha, pull.base)) {
      if (content === null) delete files[path];
      else files[path] = content;
    }
    const sha = this.host.advance(name, files);
    const at = this.host.now().toISOString();
    Object.assign(pull, { state: "closed", merged: true, mergedAt: at, closedAt: at, closedBy: by });
    return sha;
  }

  /** Close a pull request without merging it. */
  close(name: string, number: number, by = "alice"): void {
    const pull = this.pull(name, number);
    Object.assign(pull, { state: "closed", closedAt: this.host.now().toISOString(), closedBy: by });
  }

  /** A person's commit on a branch. */
  pushTo(name: string, branch: string, changes: Record<string, string | null>, by = "alice"): string {
    const git = this.of(name);
    const head = git.branches.get(branch);
    if (head === undefined) throw new Error(`${name} has no branch ${branch}`);
    const before = this.commit(name, head)?.treeOf() as Tree;
    const files = { ...before.files };
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete files[path];
      else files[path] = content;
    }
    const tree = this.storeTree(name, { files, executable: new Set(before.executable) });
    const commit = this.makeCommit(name, { tree, parents: [head], message: `A commit by ${by}`, author: by });
    this.moveBranch(name, branch, commit.sha);
    return commit.sha;
  }

  /** GitHub's "Update branch": a merge of the base into the pull request's branch, made by GitHub. */
  updateBranch(name: string, number: number): string {
    const pull = this.pull(name, number);
    const baseHead = this.branchHead(name, pull.base) as string;
    const files = { ...(this.commit(name, baseHead)?.treeOf().files ?? {}) };
    for (const [path, content] of this.changes(name, pull.headSha, pull.base)) {
      if (content === null) delete files[path];
      else files[path] = content;
    }
    const tree = this.storeTree(name, { files, executable: new Set(this.commit(name, pull.headSha)?.treeOf().executable) });
    const commit = this.makeCommit(name, {
      tree,
      parents: [pull.headSha, baseHead],
      message: `Merge branch '${pull.base}' into ${pull.head}`,
    });
    this.moveBranch(name, pull.head, commit.sha);
    return commit.sha;
  }

  /** Delete a branch, as a person does. An open pull request from it is closed, by that person. */
  removeBranch(name: string, branch: string, by = "alice"): void {
    this.of(name).branches.delete(branch);
    for (const pull of this.of(name).pulls) {
      if (pull.head === branch && pull.state === "open")
        Object.assign(pull, { state: "closed", closedAt: this.host.now().toISOString(), closedBy: by });
    }
  }

  private moveBranch(name: string, branch: string, sha: string): void {
    this.of(name).branches.set(branch, sha);
    for (const pull of this.of(name).pulls) if (pull.head === branch && pull.state === "open") pull.headSha = sha;
  }

  // -------------------------------------------------------------------------------------------
  // The API
  // -------------------------------------------------------------------------------------------

  private pullJson(name: string, pull: FakePull, full = false): Record<string, unknown> {
    const out: Record<string, unknown> = {
      node_id: pull.nodeId,
      number: pull.number,
      html_url: `https://github.com/${this.host.owner}/${name}/pull/${pull.number}`,
      state: pull.state,
      title: pull.title,
      body: pull.body,
      merged_at: pull.mergedAt ?? null,
      closed_at: pull.closedAt ?? null,
      user: { login: pull.createdBy, type: pull.createdBy.endsWith("[bot]") ? "Bot" : "User" },
      head: { ref: pull.head, sha: pull.headSha },
      base: { ref: pull.base },
      labels: pull.labels.map((label) => ({ name: label })),
    };
    if (full) out.mergeable = pull.state === "open" ? this.mergeable(name, pull) : null;
    return out;
  }

  /** A pull request as the GraphQL query for many of them sees it, or undefined when the id is not one. */
  node(id: string): Record<string, unknown> | undefined {
    for (const [repositoryId, git] of this.state) {
      const pull = git.pulls.find((item) => item.nodeId === id);
      if (!pull) continue;
      const name = this.host.nameOf(repositoryId);
      if (name === undefined) return undefined;
      const asked = this.asked.get(id) ?? 0;
      this.asked.set(id, asked + 1);
      const closer = pull.closedBy;
      return {
        id,
        number: pull.number,
        url: `https://github.com/${this.host.owner}/${name}/pull/${pull.number}`,
        state: pull.merged ? "MERGED" : pull.state === "open" ? "OPEN" : "CLOSED",
        mergeable:
          pull.state !== "open" || asked < this.mergeableUnknownFor ? "UNKNOWN" : this.mergeable(name, pull) ? "MERGEABLE" : "CONFLICTING",
        headRefOid: pull.headSha,
        headRefName: pull.head,
        closedAt: pull.closedAt ?? null,
        mergedAt: pull.mergedAt ?? null,
        headRef: git.branches.has(pull.head) ? { id: `REF_${pull.head}` } : null,
        timelineItems: {
          nodes:
            closer === undefined
              ? []
              : [
                  {
                    actor: closer.endsWith("[bot]")
                      ? { __typename: "Bot", login: closer.replace(/\[bot\]$/, "") }
                      : { __typename: "User", login: closer },
                  },
                ],
        },
      };
    }
    return undefined;
  }

  /**
   * Answer a request about branches, commits or pull requests of a repository, or undefined
   * when it is none of them. `rest` is the path after `/repos/<owner>/<name>/`.
   */
  async handle(
    request: Request,
    name: string,
    rest: string,
    url: URL,
    caller: Caller,
  ): Promise<{ status: number; body: unknown } | undefined> {
    const repository = this.host.repository(name);
    if (!repository) return undefined;
    const method = request.method;
    const git = this.of(name);
    const may = (permission: string, level: "read" | "write") => {
      const granted = caller.permissions === undefined ? "write" : caller.permissions[permission];
      return granted === "write" || (level === "read" && granted === "read");
    };
    const refused = { status: 403, body: { message: "Resource not accessible by integration" } };
    const answer = (kind: string, result: { status: number; body: unknown }) => {
      if (method !== "GET")
        this.writes.push({ kind, repository: name, method, path: rest, token: caller.token, status: result.status, at: Date.now() });
      return result;
    };
    const body = async () => (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const archived = { status: 403, body: { message: "Repository was archived so is read-only." } };

    // --- Git data ----------------------------------------------------------------------------
    const ref = /^git\/ref\/heads\/(.+)$/.exec(rest);
    if (method === "GET" && ref) {
      if (!may("contents", "read")) return refused;
      const sha = this.branchHead(name, decodeURIComponent(ref[1] as string));
      return sha === undefined
        ? { status: 404, body: { message: "Not Found" } }
        : { status: 200, body: { ref: `refs/heads/${ref[1]}`, object: { sha, type: "commit" } } };
    }
    const readCommit = /^git\/commits\/([0-9a-f]+)$/.exec(rest);
    if (method === "GET" && readCommit) {
      if (!may("contents", "read")) return refused;
      const commit = this.commit(name, readCommit[1] as string);
      if (!commit) return { status: 404, body: { message: "Not Found" } };
      return {
        status: 200,
        body: {
          sha: commit.sha,
          message: commit.message,
          tree: { sha: commit.tree },
          parents: commit.parents.map((sha) => ({ sha })),
          verification: { verified: commit.verified, reason: commit.verified ? "valid" : "unsigned" },
        },
      };
    }
    if (method === "POST" && rest === "git/trees") {
      const input = (await body()) as {
        base_tree?: string;
        tree?: Array<{ path: string; mode: string; content?: string; sha?: string | null }>;
      };
      if (!may("contents", "write")) return answer("tree", refused);
      if (repository.archived) return answer("tree", archived);
      // As GitHub does: a workflow file without the permission for it is refused, and the answer does not say why.
      if ((input.tree ?? []).some((entry) => WORKFLOW.test(entry.path)) && !may("workflows", "write")) return answer("tree", refused);
      const base = input.base_tree === undefined ? undefined : git.trees.get(input.base_tree);
      if (input.base_tree !== undefined && !base) return answer("tree", { status: 404, body: { message: "Not Found" } });
      const files = { ...(base?.files ?? {}) };
      const executable = new Set(base?.executable);
      for (const entry of input.tree ?? []) {
        if (entry.sha === null) {
          delete files[entry.path];
          executable.delete(entry.path);
        } else {
          files[entry.path] = entry.content ?? "";
          if (entry.mode === "100755") executable.add(entry.path);
          else executable.delete(entry.path);
        }
      }
      return answer("tree", { status: 201, body: { sha: this.storeTree(name, { files, executable }) } });
    }
    if (method === "POST" && rest === "git/commits") {
      const input = (await body()) as { message?: string; tree?: string; parents?: string[]; author?: { name: string } };
      if (!may("contents", "write")) return answer("commit", refused);
      if (repository.archived) return answer("commit", archived);
      if (input.tree === undefined || !git.trees.has(input.tree) || (input.parents ?? []).some((sha) => !this.commit(name, sha)))
        return answer("commit", { status: 422, body: { message: "Tree SHA is not a tree object" } });
      const commit = this.makeCommit(name, {
        tree: input.tree,
        parents: input.parents ?? [],
        message: input.message ?? "",
        ...(input.author ? { author: input.author.name } : {}),
      });
      return answer("commit", { status: 201, body: { sha: commit.sha, verification: { verified: commit.verified } } });
    }
    if (method === "POST" && rest === "git/refs") {
      const input = (await body()) as { ref?: string; sha?: string };
      if (!may("contents", "write")) return answer("ref", refused);
      if (repository.archived) return answer("ref", archived);
      const branch = (input.ref ?? "").replace(/^refs\/heads\//, "");
      if (input.sha === undefined || !this.commit(name, input.sha))
        return answer("ref", { status: 422, body: { message: "Object does not exist" } });
      if (this.branchHead(name, branch) !== undefined) return answer("ref", { status: 422, body: { message: "Reference already exists" } });
      if (git.forbidden.some((pattern) => pattern.test(branch)))
        return answer("ref", {
          status: 422,
          body: { message: "Repository rule violations found\n\nCannot create ref due to creations being restricted." },
        });
      git.branches.set(branch, input.sha);
      return answer("ref", { status: 201, body: { ref: input.ref, object: { sha: input.sha } } });
    }
    const moveRef = /^git\/refs\/heads\/(.+)$/.exec(rest);
    if (moveRef && (method === "PATCH" || method === "DELETE")) {
      const branch = decodeURIComponent(moveRef[1] as string);
      const kind = method === "PATCH" ? "ref_move" : "ref_delete";
      if (!may("contents", "write")) return answer(kind, refused);
      if (repository.archived) return answer(kind, archived);
      // The engine never touches a default branch. If it tries, a test should see it fail.
      if (branch === repository.defaultBranch)
        return answer(kind, {
          status: 422,
          body: { message: "Repository rule violations found\n\nChanges must be made through a pull request." },
        });
      const head = git.branches.get(branch);
      if (head === undefined) return answer(kind, { status: 422, body: { message: "Reference does not exist" } });
      if (method === "DELETE") {
        this.removeBranch(name, branch, this.bot());
        return answer(kind, { status: 204, body: null });
      }
      const input = (await body()) as { sha?: string; force?: boolean };
      if (input.sha === undefined || !this.commit(name, input.sha))
        return answer(kind, { status: 422, body: { message: "Object does not exist" } });
      if (!input.force && !this.ancestors(name, input.sha).has(head))
        return answer(kind, { status: 422, body: { message: "Update is not a fast forward" } });
      this.moveBranch(name, branch, input.sha);
      return answer(kind, { status: 200, body: { object: { sha: input.sha } } });
    }

    // --- Pull requests -----------------------------------------------------------------------
    if (rest === "pulls" && method === "GET") {
      if (!may("pull_requests", "read")) return refused;
      const head = url.searchParams.get("head");
      const state = url.searchParams.get("state") ?? "open";
      const found = git.pulls
        .filter((pull) => (head === null || head === `${this.host.owner}:${pull.head}`) && (state === "all" || pull.state === state))
        .sort((a, b) => b.number - a.number);
      return { status: 200, body: found.map((pull) => this.pullJson(name, pull)) };
    }
    if (rest === "pulls" && method === "POST") {
      const input = (await body()) as { title?: string; head?: string; base?: string; body?: string };
      if (!may("pull_requests", "write")) return answer("pull", refused);
      if (repository.archived) return answer("pull", archived);
      const headSha = git.branches.get(input.head ?? "");
      const invalid = (message: string) => answer("pull", { status: 422, body: { message: "Validation Failed", errors: [{ message }] } });
      if (headSha === undefined || input.base === undefined || this.branchHead(name, input.base) === undefined)
        return invalid("head or base is invalid");
      if (git.pulls.some((pull) => pull.head === input.head && pull.state === "open"))
        return invalid(`A pull request already exists for ${this.host.owner}:${input.head}.`);
      if (this.changes(name, headSha, input.base).size === 0) return invalid(`No commits between ${input.base} and ${input.head}`);
      const number = git.pulls.length + 1;
      const pull: FakePull = {
        number,
        nodeId: `PR_${repository.id}_${number}`,
        title: input.title ?? "",
        body: input.body ?? "",
        head: input.head as string,
        headSha,
        base: input.base,
        state: "open",
        merged: false,
        createdBy: caller.permissions === undefined ? "somebody" : this.bot(),
        createdAt: this.host.now().toISOString(),
        labels: [],
        comments: [],
      };
      git.pulls.push(pull);
      return answer("pull", { status: 201, body: this.pullJson(name, pull, true) });
    }
    const onePull = /^pulls\/(\d+)(\/files)?$/.exec(rest);
    if (onePull) {
      const pull = git.pulls.find((item) => item.number === Number(onePull[1]));
      if (!pull) return { status: 404, body: { message: "Not Found" } };
      if (method === "GET" && onePull[2]) {
        if (!may("pull_requests", "read")) return refused;
        const files = [...this.changes(name, pull.headSha, pull.base)].map(([path, content]) => ({
          filename: path,
          status: content === null ? "removed" : "modified",
          sha: content === null ? null : gitBlobSha(content),
        }));
        return { status: 200, body: files };
      }
      if (method === "GET") return may("pull_requests", "read") ? { status: 200, body: this.pullJson(name, pull, true) } : refused;
      if (method === "PATCH") {
        const input = (await body()) as { title?: string; body?: string; state?: string };
        const kind = input.state === "closed" ? "pull_close" : "pull_update";
        if (!may("pull_requests", "write")) return answer(kind, refused);
        if (repository.archived) return answer(kind, archived);
        if (input.title !== undefined) pull.title = input.title;
        if (input.body !== undefined) pull.body = input.body;
        if (input.state === "closed" && pull.state === "open")
          Object.assign(pull, { state: "closed", closedAt: this.host.now().toISOString(), closedBy: this.bot() });
        return answer(kind, { status: 200, body: this.pullJson(name, pull, true) });
      }
    }
    const issue = /^issues\/(\d+)\/(comments|labels)$/.exec(rest);
    if (issue && method === "POST") {
      const pull = git.pulls.find((item) => item.number === Number(issue[1]));
      const kind = issue[2] === "comments" ? "comment" : "label";
      if (!may("pull_requests", "write") && !may("issues", "write")) return answer(kind, refused);
      if (!pull) return answer(kind, { status: 404, body: { message: "Not Found" } });
      const input = (await body()) as { body?: string; labels?: string[] };
      if (kind === "comment") {
        pull.comments.push({ by: this.bot(), body: input.body ?? "" });
        return answer(kind, { status: 201, body: { id: pull.comments.length } });
      }
      for (const label of input.labels ?? []) {
        if (!git.labels.has(label)) {
          git.labels.add(label);
          git.labelsCreated.push(label);
        }
        if (!pull.labels.includes(label)) pull.labels.push(label);
      }
      return answer(kind, { status: 200, body: pull.labels.map((label) => ({ name: label })) });
    }
    if (rest === "labels" && method === "GET") {
      return { status: 200, body: [...git.labels].sort().map((label) => ({ name: label })) };
    }
    return undefined;
  }
}
