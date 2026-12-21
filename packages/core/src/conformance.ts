/**
 * The behaviour every `ScmProvider` must have. A provider's own test file calls
 * `providerConformance` with a harness that builds the estate described here on whatever the
 * provider talks to, and the same assertions run against each of them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { directoryHash, exclusionReason, type ProviderRepository, type ScmProvider, settingsHash } from "./provider.ts";

export interface ConformanceRepository {
  name: string;
  files: Record<string, string>;
  archived?: boolean;
  fork?: boolean;
  empty?: boolean;
  topics?: string[];
  description?: string;
  /** Whether the default branch is protected with one required approval. */
  protected?: boolean;
  properties?: Record<string, string>;
}

export interface ConformanceEstate {
  owner: string;
  repositories: ConformanceRepository[];
  members: string[];
  teams: Record<string, string[]>;
}

export interface ConformanceHarness {
  provider: ScmProvider;
  /**
   * What the estate cannot be given at this provider, because the provider has no such thing:
   * topics, a repository's description, an archive. A repository that would be archived is
   * disabled there instead. Custom properties and labels are asked about through `capabilities`.
   */
  lacks?: ReadonlyArray<"topics" | "description" | "archive">;
  /** Teams the provider has besides the estate's, because it makes them itself: a project's own team at Azure DevOps. */
  ownTeams?: Record<string, string[]>;
  /** A new commit on the default branch. Returns its SHA. */
  push(name: string, changes: Record<string, string | null>): Promise<string> | string;
  rename(from: string, to: string): Promise<void> | void;
  remove(name: string): Promise<void> | void;
  close?(): Promise<void> | void;
}

export const CONFORMANCE_ESTATE: ConformanceEstate = {
  owner: "acme",
  repositories: [
    {
      name: "api",
      files: { "README.md": "# api\n", "src/main.go": "package main\n", ".github/CODEOWNERS": "* @acme/platform\n" },
      topics: ["payments", "backend"],
      description: "The API",
      protected: true,
      properties: { tier: "1" },
    },
    { name: "web", files: { "index.html": "<html></html>\n" }, topics: [] },
    { name: "old", files: { "README.md": "old\n" }, archived: true },
    { name: "mirror", files: { "README.md": "fork\n" }, fork: true },
    { name: "blank", files: {}, empty: true },
    ...Array.from({ length: 6 }, (_, index) => ({ name: `svc-${index}`, files: { "README.md": `# svc-${index}\n` } })),
  ],
  members: ["alice", "bob"],
  teams: { platform: ["alice"] },
};

async function collect(provider: ScmProvider): Promise<ProviderRepository[]> {
  const all: ProviderRepository[] = [];
  for await (const page of provider.listRepositories()) all.push(...page);
  return all;
}

async function filesUnder(directory: string, prefix = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, await filesUnder(directory, path));
    else out[path] = await readFile(join(directory, path), "utf8");
  }
  return out;
}

export function providerConformance(name: string, setup: (estate: ConformanceEstate) => Promise<ConformanceHarness>): void {
  describe(`provider conformance: ${name}`, () => {
    let harness: ConformanceHarness;
    let provider: ScmProvider;
    let scratch: string;
    const fullName = (repository: string) => `${CONFORMANCE_ESTATE.owner}/${repository}`;
    const lacks = (what: NonNullable<ConformanceHarness["lacks"]>[number]) => harness.lacks?.includes(what) ?? false;

    beforeAll(async () => {
      harness = await setup(CONFORMANCE_ESTATE);
      provider = harness.provider;
      scratch = await mkdtemp(join(tmpdir(), "lr-conformance-"));
    });
    afterAll(async () => {
      await harness.close?.();
      await rm(scratch, { recursive: true, force: true });
    });

    test("inventory lists every repository once, across pages, with what scope needs", async () => {
      const all = await collect(provider);
      expect(all.map((repository) => repository.name).sort()).toEqual(
        CONFORMANCE_ESTATE.repositories.map((repository) => repository.name).sort(),
      );
      expect(new Set(all.map((repository) => repository.id)).size).toBe(all.length);
      const by = Object.fromEntries(all.map((repository) => [repository.name, repository]));
      expect(by.api).toMatchObject({
        owner: "acme",
        fullName: "acme/api",
        archived: false,
        fork: false,
        empty: false,
        topics: lacks("topics") ? [] : ["backend", "payments"],
      });
      expect(by.api?.headSha).toMatch(/^[0-9a-f]{40,64}$/);
      expect(by.api?.defaultBranch).toBeString();
      expect(by.api?.properties).toEqual(provider.capabilities.customProperties ? { tier: "1" } : {});
      expect(
        Object.fromEntries(all.map((repository) => [repository.name, exclusionReason(repository)]).filter(([, reason]) => reason !== null)),
      ).toEqual({
        old: lacks("archive") ? "disabled" : "archived",
        mirror: "fork",
        blank: "empty",
      });
      expect(by.blank?.headSha).toBeUndefined();
    });

    test("settings are normalized and their hash is stable between listings", async () => {
      const first = Object.fromEntries((await collect(provider)).map((repository) => [repository.name, repository]));
      const second = Object.fromEntries((await collect(provider)).map((repository) => [repository.name, repository]));
      expect(first.api?.settings.defaultBranch).toMatchObject({ protected: true, requiredApprovals: 1 });
      if (lacks("description")) expect(first.api?.settings.description).toBeUndefined();
      else expect(first.api?.settings.description).toBe("The API");
      expect(first.web?.settings.defaultBranch?.protected ?? false).toBe(false);
      expect(first.web?.settings.description).toBeUndefined();
      for (const repository of Object.values(first)) {
        expect(settingsHash(repository.settings), repository.name).toBe(
          settingsHash((second[repository.name] as ProviderRepository).settings),
        );
      }
    });

    test("a single repository reads the same as its inventory entry, and an unknown one is null", async () => {
      const listed = (await collect(provider)).find((repository) => repository.name === "api") as ProviderRepository;
      expect(await provider.getRepository(fullName("api"))).toEqual(listed);
      expect(await provider.getSettings(fullName("api"))).toEqual(listed.settings);
      expect(await provider.getRepository(fullName("no-such-repository"))).toBeNull();
    });

    test("the directory snapshot has members and teams, and a stable hash", async () => {
      const directory = await provider.getDirectorySnapshot();
      expect([...directory.members].sort()).toEqual(["alice", "bob"]);
      expect(directory.teams).toEqual({ ...harness.ownTeams, platform: ["alice"] });
      expect(directoryHash(directory)).toBe(directoryHash(await provider.getDirectorySnapshot()));
    });

    test("a branch resolves to the head commit; something that is not a ref is refused", async () => {
      const api = (await provider.getRepository(fullName("api"))) as ProviderRepository;
      expect(await provider.resolveCommit(fullName("api"), api.defaultBranch as string)).toBe(api.headSha as string);
      await expect(provider.resolveCommit(fullName("api"), "no-such-branch")).rejects.toThrow();
    });

    test("content is exactly the files of the commit, fetched by commit only", async () => {
      const api = (await provider.getRepository(fullName("api"))) as ProviderRepository;
      const directory = join(scratch, "api-1");
      const result = await provider.materialize({ fullName: api.fullName, sha: api.headSha as string }, directory);
      expect(await filesUnder(directory)).toEqual(CONFORMANCE_ESTATE.repositories[0]?.files as Record<string, string>);
      expect(result.files).toBe(3);
      await expect(provider.materialize({ fullName: api.fullName, sha: "main" }, join(scratch, "api-branch"))).rejects.toThrow(/by commit/);
    });

    test("a push changes the head commit and the content, and nothing else about identity", async () => {
      const before = (await provider.getRepository(fullName("web"))) as ProviderRepository;
      const sha = await harness.push("web", { "index.html": null, "README.md": "# web\n" });
      const after = (await provider.getRepository(fullName("web"))) as ProviderRepository;
      expect(after.headSha).toBe(sha);
      expect(after.headSha).not.toBe(before.headSha);
      expect(after.id).toBe(before.id);
      const directory = join(scratch, "web-2");
      await provider.materialize({ fullName: after.fullName, sha }, directory);
      expect(await filesUnder(directory)).toEqual({ "README.md": "# web\n" });
    });

    test("a token minted for a repository can read it", async () => {
      const api = (await provider.getRepository(fullName("api"))) as ProviderRepository;
      const minted = await provider.mintToken(api.fullName);
      expect(minted.token).toBeString();
      const directory = join(scratch, "api-token");
      await provider.materialize({ fullName: api.fullName, sha: api.headSha as string }, directory, { token: minted.token });
      expect(Object.keys(await filesUnder(directory)).sort()).toEqual([".github/CODEOWNERS", "README.md", "src/main.go"]);
    });

    test("identity survives a rename, and a removed repository is no longer listed", async () => {
      const before = (await collect(provider)).find((repository) => repository.name === "svc-0") as ProviderRepository;
      await harness.rename("svc-0", "svc-renamed");
      await harness.remove("svc-1");
      const after = await collect(provider);
      const renamed = after.find((repository) => repository.id === before.id);
      expect(renamed).toMatchObject({ name: "svc-renamed", fullName: "acme/svc-renamed", headSha: before.headSha });
      expect(after.map((repository) => repository.name)).not.toContain("svc-1");
    });

    test("usage is accounted, and write access is something a provider can be asked about", async () => {
      const access = await provider.writeAccess();
      expect(typeof access.granted).toBe("boolean");
      expect(Array.isArray(access.missing)).toBe(true);
      expect(Object.values(provider.usage().requests).reduce((sum, count) => sum + count, 0)).toBeGreaterThan(10);
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The write side
// ---------------------------------------------------------------------------------------------

export interface WriteConformanceHarness {
  /** A provider whose credentials may write in the repository. */
  provider: ScmProvider;
  /** `owner/name` of a repository whose default branch holds `README.md` and at least one more file. */
  repository: string;
  defaultBranch: string;
  /** A path that exists there next to `README.md`: the suite removes it on a branch. */
  removable: string;
  /** What every branch the suite makes begins with. Whatever begins with it is the suite's to remove. */
  branchPrefix: string;
  /** Whether the pull requests the suite leaves closed may be labelled with a label that is known to exist. */
  existingLabel?: string;
  close?(): Promise<void> | void;
}

/**
 * The behaviour delivery relies on, for any provider that can write — the stand-in and, pointed
 * at a repository made for it, the real one. Everything it creates lives on branches under
 * `branchPrefix`; it closes its pull requests and removes its branches.
 */
export function writeConformance(name: string, setup: () => Promise<WriteConformanceHarness>): void {
  describe(`write conformance: ${name}`, () => {
    let harness: WriteConformanceHarness;
    let provider: ScmProvider;
    let base: string;
    let readme: string;
    const made: string[] = [];
    const branch = (suffix: string) => {
      const full = `${harness.branchPrefix}${suffix}`;
      if (!made.includes(full)) made.push(full);
      return full;
    };

    beforeAll(async () => {
      harness = await setup();
      provider = harness.provider;
      base = await provider.resolveCommit(harness.repository, harness.defaultBranch);
      const directory = await mkdtemp(join(tmpdir(), "lr-write-conformance-"));
      try {
        await provider.materialize({ fullName: harness.repository, sha: base }, directory);
        readme = await readFile(join(directory, "README.md"), "utf8");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    afterAll(async () => {
      const writer = await provider.openWriter(harness.repository);
      for (const item of made) {
        const pull = await writer.findPullRequest(item).catch(() => null);
        if (pull?.status === "open") await writer.closePullRequest(pull.number).catch(() => {});
        await writer.deleteBranch(item).catch(() => {});
      }
      await harness.close?.();
    });

    test("the credentials may write, and say so", async () => {
      expect(provider.capabilities.pullRequests).toBe(true);
      expect(await provider.writeAccess()).toMatchObject({ granted: true, missing: [] });
    });

    test("a commit is exactly its change set, on exactly the commit it was given", async () => {
      const writer = await provider.openWriter(harness.repository);
      const name = branch("commit");
      expect(await writer.readBranch(name)).toBeNull();
      const changes = [
        { path: "lanterna-rubra-test/new.txt", content: "new\n" },
        // Executable, where a commit made through the provider can say so.
        {
          path: "lanterna-rubra-test/run.sh",
          content: "#!/bin/sh\n",
          ...(provider.capabilities.fileModes ? { mode: "100755" as const } : {}),
        },
        { path: "README.md", content: `${readme}\nA line added by a test.\n` },
        { path: harness.removable, content: null },
      ];
      const { sha } = await writer.commit({
        branch: name,
        base,
        message: "A test commit\n\nlanterna-rubra-change-set: sha256:test",
        changes,
      });
      const head = await writer.readBranch(name);
      expect(head).toEqual({ sha, message: "A test commit\n\nlanterna-rubra-change-set: sha256:test", parents: [base] });

      // The branch exists now: making it again is refused, and so is moving it from somewhere it is not.
      await expect(writer.commit({ branch: name, base, message: "again", changes })).rejects.toMatchObject({ name: "BranchMovedError" });
      await expect(writer.commit({ branch: name, base, message: "again", changes, replace: base })).rejects.toMatchObject({
        name: "BranchMovedError",
      });
      expect((await writer.readBranch(name))?.sha).toBe(sha);

      // Moved from where it is, to a commit that does not descend from it.
      const moved = await writer.commit({
        branch: name,
        base,
        message: "The second version",
        changes: [{ path: "lanterna-rubra-test/new.txt", content: "newer\n" }],
        replace: sha,
      });
      expect(await writer.readBranch(name)).toMatchObject({ sha: moved.sha, parents: [base] });
    });

    test("a pull request: opened once, found by its branch, and what it changes is what was committed", async () => {
      const writer = await provider.openWriter(harness.repository);
      const name = branch("pull");
      const changes = [
        { path: "lanterna-rubra-test/new.txt", content: "new\n" },
        { path: "README.md", content: `${readme}\nA line added by a test.\n` },
        { path: harness.removable, content: null },
      ];
      // None is open for the branch. (A real repository may remember closed ones of earlier runs.)
      expect((await writer.findPullRequest(name))?.status ?? "none").not.toBe("open");
      const { sha } = await writer.commit({ branch: name, base, message: "A test commit", changes });
      const opened = await writer.openPullRequest({
        branch: name,
        base: harness.defaultBranch,
        title: "[lanterna-rubra] A test of fix delivery — please ignore",
        body: "Opened by an automated test of fix delivery. It closes itself.\n\n<!-- lanterna-rubra: test -->",
      });
      expect(opened).toMatchObject({ status: "open", branch: name, headSha: sha });
      expect(opened.number).toBeGreaterThan(0);

      // A second one for the same branch is refused; the first is found.
      await expect(
        writer.openPullRequest({ branch: name, base: harness.defaultBranch, title: "again", body: "again" }),
      ).rejects.toMatchObject({
        name: "ProviderError",
        status: 422,
      });
      const found = await writer.findPullRequest(name);
      expect(found).toMatchObject({ id: opened.id, number: opened.number, status: "open", headSha: sha });
      expect(found?.body).toContain("<!-- lanterna-rubra: test -->");

      const files = await writer.changedFiles(opened.number);
      const { gitBlobSha } = await import("./changes.ts");
      expect(Object.fromEntries(files)).toEqual({
        "lanterna-rubra-test/new.txt": gitBlobSha("new\n"),
        "README.md": gitBlobSha(`${readme}\nA line added by a test.\n`),
        [harness.removable]: null,
      });

      // Labels that exist are put on; one that does not is not created — where there is a list
      // of them. Where a label exists by being put on, both are.
      const labels = await writer.label(opened.number, [harness.existingLabel ?? "documentation", "lanterna-rubra-no-such-label"]);
      expect(labels).toEqual(
        provider.capabilities.labels === "listed"
          ? [harness.existingLabel ?? "documentation"]
          : [harness.existingLabel ?? "documentation", "lanterna-rubra-no-such-label"],
      );
      await writer.comment(opened.number, "A comment by the same test.");
      await writer.updatePullRequest(opened.number, { title: "[lanterna-rubra] A test of fix delivery — please ignore (updated)" });

      // Read with many others: open, on our commit, with its branch in place.
      let state = (await provider.pullRequests([opened.id])).get(opened.id);
      for (let attempt = 0; state?.mergeable === null && attempt < 10; attempt++) {
        await Bun.sleep(1000);
        state = (await provider.pullRequests([opened.id])).get(opened.id);
      }
      expect(state).toMatchObject({ number: opened.number, status: "open", headSha: sha, mergeable: true });
      // Its branch is in place — or, of an open pull request, the provider was not asked: never "gone".
      expect(state?.branchExists ?? true).toBe(true);

      // Closed by these credentials: the provider says it was us.
      await writer.closePullRequest(opened.number);
      expect((await provider.pullRequests([opened.id])).get(opened.id)).toMatchObject({ status: "closed", closedBySelf: true });
      await writer.deleteBranch(name);
      await writer.deleteBranch(name);
      expect(await writer.readBranch(name)).toBeNull();
      expect((await provider.pullRequests([opened.id])).get(opened.id)).toMatchObject({ status: "closed", branchExists: false });
      expect(await writer.findPullRequest(name)).toMatchObject({ number: opened.number, status: "closed" });
    });

    test("an identifier that names no pull request is simply absent", async () => {
      expect((await provider.pullRequests(["PR_nothing_0"])).size).toBe(0);
    });
  });
}
