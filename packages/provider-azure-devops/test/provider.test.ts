import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BranchMovedError, type ObservedRequest, type ProviderRepository, type RateLimit, RateLimitedError } from "@lanterna-rubra/core";

import { FakeAzureDevOps, zip, type ZipEntry } from "../src/fake/index.ts";
import {
  authorizationFor,
  AzureDevOpsClient,
  AzureDevOpsProvider,
  contentClient,
  downloadRepository,
  extractZip,
  isAzureDevOpsUrl,
  normalizeSettings,
  parseRepositoryReference,
  personalAccessToken,
  POLICY_TYPES,
  type PolicyConfiguration,
  type RepositoryItem,
} from "../src/index.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const item of cleanup.splice(0)) await item();
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "lr-ado-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const TOKENS = { "read-token": { name: "engine" }, "write-token": { name: "engine", write: true } };
const service = (options: ConstructorParameters<typeof FakeAzureDevOps>[0] = {}) => {
  const fake = new FakeAzureDevOps({ organization: "contoso", project: "acme", tokens: TOKENS, ...options }).start();
  cleanup.push(() => fake.stop());
  return fake;
};
const providerOf = (
  fake: FakeAzureDevOps,
  token = "read-token",
  extra: Partial<ConstructorParameters<typeof AzureDevOpsProvider>[0]> = {},
) =>
  new AzureDevOpsProvider({
    organization: fake.organization,
    project: fake.project,
    baseUrl: fake.url,
    credential: personalAccessToken(token),
    sleep: async () => {},
    ...extra,
  });
const all = async (provider: AzureDevOpsProvider) => {
  const out: ProviderRepository[] = [];
  for await (const page of provider.listRepositories()) out.push(...page);
  return out;
};
const tree = (dir: string, prefix = ""): string[] =>
  readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? (tree(dir, path).length === 0 ? [`${path}/`] : tree(dir, path)) : [path];
    })
    .sort();

describe("settings, from the policies of the project", () => {
  const repository: RepositoryItem = {
    id: "11111111-1111-1111-1111-111111111111",
    name: "api",
    project: { id: "p", name: "acme", visibility: "private" },
    defaultBranch: "refs/heads/main",
  };
  let next = 1;
  const policy = (
    type: keyof typeof POLICY_TYPES,
    settings: Record<string, unknown>,
    more: Partial<PolicyConfiguration> = {},
  ): PolicyConfiguration => ({
    id: next++,
    isEnabled: true,
    isBlocking: true,
    isDeleted: false,
    type: { id: POLICY_TYPES[type], displayName: type },
    settings: { scope: [{ repositoryId: repository.id, refName: "refs/heads/main", matchKind: "Exact" }], ...settings },
    ...more,
  });

  test("no policy: the branch is free, every way of merging is offered, and what has no counterpart is absent", () => {
    const settings = normalizeSettings(repository, []);
    expect(settings).toEqual({
      visibility: "private",
      merge: { allowMergeCommit: true, allowSquash: true, allowRebase: true },
      defaultBranch: {
        name: "main",
        protected: false,
        requiresPullRequest: false,
        requiredApprovals: 0,
        requiresStatusChecks: false,
        requiredStatusChecks: [],
        requiresLinearHistory: false,
      },
      raw: { policies: [] },
    });
    // Absent, never false: a recipe that asks has to say what absence means.
    for (const absent of ["requiresCodeOwnerReview", "allowsForcePush", "allowsDeletion", "requiresSignedCommits"]) {
      expect(settings.defaultBranch).not.toHaveProperty(absent);
    }
    expect(settings).not.toHaveProperty("description");
    expect(settings).not.toHaveProperty("features");
    expect(settings.merge).not.toHaveProperty("allowAutoMerge");
  });

  test("reviewers, checks and the merge strategy, each from its policy", () => {
    const settings = normalizeSettings(repository, [
      policy("minimumReviewers", { minimumApproverCount: 2 }),
      policy("minimumReviewers", { minimumApproverCount: 1 }),
      policy("build", { buildDefinitionId: 7, displayName: "CI" }),
      policy("build", { buildDefinitionId: 9 }),
      policy("status", { statusName: "scan", statusGenre: "security" }),
      policy("status", { statusName: "lint" }),
      policy("mergeStrategy", { allowSquash: true, allowRebase: true }),
    ]);
    expect(settings.defaultBranch).toMatchObject({
      protected: true,
      requiresPullRequest: true,
      // Every policy has to be satisfied: the larger number is the one that counts.
      requiredApprovals: 2,
      requiresStatusChecks: true,
      requiredStatusChecks: ["CI", "build/9", "lint", "security/scan"],
      requiresLinearHistory: true,
    });
    expect(settings.merge).toEqual({ allowMergeCommit: false, allowSquash: true, allowRebase: true });
    expect((settings.raw as { policies: unknown[] }).policies).toHaveLength(7);
  });

  test("a policy counts where its scope reaches the default branch, and only while it is enabled and blocks", () => {
    const reviewers = (scope: unknown, more: Partial<PolicyConfiguration> = {}) =>
      normalizeSettings(repository, [policy("minimumReviewers", { minimumApproverCount: 3, scope: [scope] }, more)]).defaultBranch
        ?.requiredApprovals;
    // The whole project; the default branch whatever its name; a prefix.
    expect(reviewers({ repositoryId: null, refName: "refs/heads/main", matchKind: "Exact" })).toBe(3);
    expect(reviewers({ repositoryId: null, refName: null, matchKind: "DefaultBranch" })).toBe(3);
    expect(reviewers({ repositoryId: repository.id.toUpperCase(), refName: "refs/heads/main", matchKind: "Exact" })).toBe(3);
    expect(reviewers({ repositoryId: repository.id, refName: "refs/heads/ma", matchKind: "Prefix" })).toBe(0);
    expect(reviewers({ repositoryId: repository.id, refName: "refs/heads", matchKind: "Prefix" })).toBe(3);
    // Another repository, another branch, a policy of the repository and not of a branch.
    expect(reviewers({ repositoryId: "22222222-2222-2222-2222-222222222222", refName: "refs/heads/main", matchKind: "Exact" })).toBe(0);
    expect(reviewers({ repositoryId: repository.id, refName: "refs/heads/release", matchKind: "Exact" })).toBe(0);
    expect(reviewers({ repositoryId: repository.id })).toBe(0);
    // Switched off, removed, or only advising.
    const scope = { repositoryId: repository.id, refName: "refs/heads/main", matchKind: "Exact" };
    expect(reviewers(scope, { isEnabled: false })).toBe(0);
    expect(reviewers(scope, { isDeleted: true })).toBe(0);
    expect(reviewers(scope, { isBlocking: false })).toBe(0);
    // One that only advises is in force all the same: it is in what the service itself says, and protects nothing.
    const advising = normalizeSettings(repository, [policy("minimumReviewers", { minimumApproverCount: 3 }, { isBlocking: false })]);
    expect(advising.defaultBranch?.protected).toBe(false);
    expect((advising.raw as { policies: Array<{ blocking: boolean }> }).policies).toEqual([expect.objectContaining({ blocking: false })]);
  });

  test("a repository with no commit has no branch to say anything about", () => {
    const { defaultBranch: _, ...empty } = repository;
    expect(normalizeSettings(empty, [policy("minimumReviewers", { minimumApproverCount: 1 })])).toEqual({
      visibility: "private",
      merge: { allowMergeCommit: true, allowSquash: true, allowRebase: true },
    });
  });
});

describe("the inventory", () => {
  test("names keep their spaces and their case, and every request is addressed by them", async () => {
    const fake = service({ project: "Payments Platform" });
    fake.addRepository({ name: "Billing API", files: { "README.md": "# billing\n" } });
    fake.addRepository({ name: "off", files: { "README.md": "x\n" }, disabled: true });
    const provider = providerOf(fake);
    const [billing, off] = (await all(provider)).sort((a, b) => a.name.localeCompare(b.name));
    expect(billing).toMatchObject({
      owner: "Payments Platform",
      name: "Billing API",
      fullName: "Payments Platform/Billing API",
      archived: false,
    });
    expect(billing?.url).toEndWith("/contoso/Payments%20Platform/_git/Billing%20API");
    // A repository that is switched off is not asked for its head: the service would refuse.
    expect(off).toMatchObject({ disabled: true, empty: false });
    expect(off?.headSha).toBeUndefined();
    expect(fake.requests.filter((line) => line.includes("/refs?"))).toHaveLength(1);

    expect(await provider.getRepository("payments platform/billing api")).toEqual(billing as ProviderRepository);
    // Another project is not this connection's, whatever the token can read.
    expect(await provider.getRepository("other/Billing API")).toBeNull();
    const directory = scratch();
    await provider.materialize({ fullName: "Payments Platform/Billing API", sha: billing?.headSha as string }, directory);
    expect(tree(directory)).toEqual(["README.md"]);
  });

  test("a branch is found by its whole name, a tag by what it points at, a commit by itself", async () => {
    const fake = service();
    fake.addRepository({ name: "api", files: { "README.md": "1\n" } });
    const first = fake.branches("api").main as string;
    const other = fake.pushTo("api", "main-2", { "README.md": "2\n" });
    const provider = providerOf(fake);
    expect(await provider.resolveCommit("acme/api", "main")).toBe(first);
    expect(await provider.resolveCommit("acme/api", "refs/heads/main-2")).toBe(other);
    expect(await provider.resolveCommit("acme/api", first)).toBe(first);
    await expect(provider.resolveCommit("acme/api", "mai")).rejects.toThrow(/does not name a commit/);
    await expect(provider.resolveCommit("acme/api", "0".repeat(40))).rejects.toThrow(/does not name a commit/);
    await expect(provider.resolveCommit("other/api", "main")).rejects.toThrow(/does not name a commit/);
  });

  test("the directory is the project's teams, and everybody who is in one", async () => {
    const fake = service();
    fake.members = ["Alice@Example.com", "bob@example.com"];
    fake.teams = { "Platform Team": ["Alice@Example.com"], Empty: [] };
    expect(await providerOf(fake).getDirectorySnapshot()).toEqual({
      members: ["alice@example.com", "bob@example.com"],
      teams: { "acme Team": ["alice@example.com", "bob@example.com"], "Platform Team": ["alice@example.com"], Empty: [] },
    });
  });
});

describe("content", () => {
  test("executables are named, links are made, a submodule keeps its place — each as the commit's tree says", async () => {
    const fake = service();
    fake.addRepository({
      name: "api",
      files: {
        "README.md": "# api\n",
        "bin/run.sh": "#!/bin/sh\n",
        "docs/שלום.md": "שלום\n",
        "a dir/a file.txt": "spaces\n",
        "data/empty": "",
      },
      executable: ["bin/run.sh"],
      links: { "docs/link.md": "../README.md", "escape-absolute": "/etc/hosts", "escape-relative": "../../outside.txt" },
      submodules: ["vendor/lib"],
    });
    const provider = providerOf(fake);
    const directory = scratch();
    const result = await provider.materialize({ fullName: "acme/api", sha: fake.branches("api").main as string }, directory);
    expect(tree(directory)).toEqual([
      "README.md",
      "a dir/a file.txt",
      "bin/run.sh",
      "data/empty",
      "docs/link.md",
      "docs/שלום.md",
      "vendor/lib/",
    ]);
    expect(result).toEqual({
      files: 5,
      bytes: 6 + 10 + 9 + 7,
      executables: ["bin/run.sh"],
      skipped: [
        { path: "escape-absolute", reason: "link points outside the repository" },
        { path: "escape-relative", reason: "link points outside the repository" },
      ],
    });
    expect(lstatSync(join(directory, "docs/link.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(directory, "docs/link.md"))).toBe("../README.md");
    expect(readFileSync(join(directory, "docs/שלום.md"), "utf8")).toBe("שלום\n");
    // Written as an ordinary file all the same.
    expect(lstatSync(join(directory, "bin/run.sh")).mode & 0o111).toBe(0);
    // Nothing of the archive is left beside the files.
    expect(readdirSync(directory).filter((name) => name.endsWith(".zip"))).toEqual([]);
  });

  test("a worker's client holds no credentials: it reads with the token it is handed, and refuses without one", async () => {
    const fake = service();
    fake.addRepository({ name: "api", files: { "README.md": "# api\n" } });
    const sha = fake.branches("api").main as string;
    const minted = await providerOf(fake).mintToken("acme/api");
    // The token everything is read with: there is none for one repository.
    expect(minted).toEqual({ token: "read-token" });
    const client = contentClient({ organization: "contoso", baseUrl: fake.url });
    const directory = scratch();
    await downloadRepository(client, { fullName: "acme/api", sha }, directory, { token: minted.token });
    expect(tree(directory)).toEqual(["README.md"]);
    await expect(downloadRepository(client, { fullName: "acme/api", sha }, scratch())).rejects.toThrow(/no credentials of its own/);
    await expect(downloadRepository(client, { fullName: "acme/api", sha }, scratch(), { token: "not-a-token" })).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      downloadRepository(client, { fullName: "acme/api", sha: "0".repeat(40) }, scratch(), { token: minted.token }),
    ).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("a zip that is not trusted", () => {
  const unpack = (entries: ZipEntry[], options: Parameters<typeof extractZip>[2] = {}, bytes?: Uint8Array) => {
    const dir = scratch();
    const archive = join(scratch(), "a.zip");
    writeFileSync(archive, bytes ?? zip(entries));
    return extractZip(archive, join(dir, "out"), options).then((result) => ({ result, dir: join(dir, "out"), parent: dir }));
  };

  test("a path that leaves the directory is not written, and neither is the repository's own metadata", async () => {
    const { result, dir, parent } = await unpack([
      { path: "ok.txt", content: "ok\n" },
      { path: "../evil.txt", content: "evil\n" },
      { path: "/etc/evil", content: "evil\n" },
      { path: "a/../../evil.txt", content: "evil\n" },
      { path: "back\\..\\..\\evil.txt", content: "evil\n" },
      { path: ".git/config", content: "[core]\n" },
      { path: "ok.txt", content: "again\n" },
    ]);
    expect(tree(dir)).toEqual(["ok.txt"]);
    expect(readdirSync(parent)).toEqual(["out"]);
    expect(readFileSync(join(dir, "ok.txt"), "utf8")).toBe("ok\n");
    expect(result.skipped).toEqual([
      { path: "../evil.txt", reason: "path leaves the repository" },
      { path: "/etc/evil", reason: "path leaves the repository" },
      { path: "a/../../evil.txt", reason: "path leaves the repository" },
      { path: "back\\..\\..\\evil.txt", reason: "path leaves the repository" },
      { path: ".git/config", reason: "repository metadata" },
      { path: "ok.txt", reason: "another file already has this name" },
    ]);
  });

  test("a link is made only inside the directory, and only what the tree calls a link is one", async () => {
    const entries = [
      { path: "target.txt", content: "t\n" },
      { path: "in", content: "target.txt" },
      { path: "out", content: "../outside" },
      { path: "abs", content: "/etc/passwd" },
      { path: "plain", content: "target.txt" },
    ];
    const modes = new Map([
      ["in", "120000"],
      ["out", "120000"],
      ["abs", "120000"],
    ]);
    const { result, dir } = await unpack(entries, { modes });
    expect(readlinkSync(join(dir, "in"))).toBe("target.txt");
    expect(existsSync(join(dir, "out"))).toBe(false);
    expect(lstatSync(join(dir, "plain")).isFile()).toBe(true);
    expect(result.skipped.map((item) => item.path)).toEqual(["out", "abs"]);
  });

  test("the limits of size and of number hold, whatever an entry says of itself", async () => {
    const big = "x".repeat(100_000);
    await expect(
      unpack(
        [
          { path: "a", content: big },
          { path: "b", content: big },
        ],
        { limits: { maxBytes: 150_000 } },
      ),
    ).rejects.toThrow(/larger than the limit/);
    await expect(
      unpack(
        [
          { path: "a", content: "1" },
          { path: "b", content: "2" },
          { path: "c", content: "3" },
        ],
        { limits: { maxEntries: 2 } },
      ),
    ).rejects.toThrow(/more than 2 entries/);
    // An entry that says it is small and is not: refused while it is unpacked, not after.
    await expect(unpack([{ path: "bomb", content: big, declaredSize: 10 }])).rejects.toThrow(/could not be unpacked|larger than it says/);
    await expect(unpack([{ path: "short", content: "abc", declaredSize: 100 }])).rejects.toThrow(/damaged/);
    await expect(unpack([{ path: "a", content: "abc", badChecksum: true }])).rejects.toThrow(/damaged/);
  });

  test("what is not a zip, or not all of one, is refused", async () => {
    await expect(unpack([], {}, new TextEncoder().encode("<html>Sign in</html>"))).rejects.toThrow(/not a zip archive/);
    const whole = zip([{ path: "a.txt", content: "a\n".repeat(1000) }]);
    await expect(unpack([], {}, whole.subarray(0, whole.length - 30))).rejects.toThrow(/not a zip archive/);
    const { result } = await unpack([]);
    expect(result).toEqual({ files: 0, bytes: 0, skipped: [] });
  });

  test("a large file is unpacked in pieces, stored or deflated, to the byte", async () => {
    const data = new Uint8Array(9 * 1024 * 1024);
    for (let index = 0; index < data.length; index++) data[index] = (index * 31) % 251;
    const { dir, result } = await unpack([
      { path: "deflated.bin", content: data },
      { path: "stored.bin", content: data, stored: true },
    ]);
    expect(result).toMatchObject({ files: 2, bytes: data.length * 2 });
    for (const name of ["deflated.bin", "stored.bin"]) expect(Bun.hash(readFileSync(join(dir, name)))).toBe(Bun.hash(data));
  });
});

describe("the client", () => {
  test("a personal access token goes as a password with no user; a token of Entra ID as a bearer", () => {
    expect(authorizationFor("abc")).toBe(`Basic ${Buffer.from(":abc").toString("base64")}`);
    expect(authorizationFor("eyJh.eyJz.sig")).toBe("Bearer eyJh.eyJz.sig");
  });

  test("every request names the API's version, and one that names its own keeps it", () => {
    const client = new AzureDevOpsClient({ organization: "con toso", credential: personalAccessToken("t") });
    expect(client.address("/_apis/projects")).toBe("https://dev.azure.com/con%20toso/_apis/projects?api-version=7.1");
    expect(client.address("/_apis/x?a=1")).toBe("https://dev.azure.com/con%20toso/_apis/x?a=1&api-version=7.1");
    expect(client.address("/_apis/x?api-version=7.1-preview.1")).toEndWith("/_apis/x?api-version=7.1-preview.1");
    expect(client.address("/_apis/x", "7.1-preview.1")).toEndWith("?api-version=7.1-preview.1");
  });

  test("a refusal for now is waited out, or handed to whoever would rather put the work aside", async () => {
    const fake = service();
    fake.addRepository({ name: "api", files: { "README.md": "x\n" } });
    const waits: number[] = [];
    const seen: ObservedRequest[] = [];
    const patient = providerOf(fake, "read-token", {
      sleep: async (ms) => void waits.push(ms),
      onRequest: (request) => seen.push(request),
    });
    fake.failNext(/_apis\/git\/repositories\?/, 429, 1, { "retry-after": "7" });
    expect((await all(patient)).map((repository) => repository.name)).toEqual(["api"]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(6000);
    expect(waits[0]).toBeLessThanOrEqual(7000);
    expect(seen.map((request) => [request.kind, request.status]).slice(0, 2)).toEqual([
      ["inventory.list", 429],
      ["inventory.list", 200],
    ]);

    const hurried = new AzureDevOpsClient({
      organization: "contoso",
      baseUrl: fake.url,
      credential: personalAccessToken("read-token"),
      whenLimited: "throw",
    });
    fake.failNext(/connectionData/, 503, 1, { "retry-after": "30" });
    const refused = await hurried.request("identity.self", "/_apis/connectionData").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RateLimitedError);
    expect((refused as RateLimitedError).resetAt.getTime()).toBeGreaterThan(Date.now() + 25_000);
  });

  test("an answer that asks for a pause before the next request gets one", async () => {
    const fake = service();
    const waits: number[] = [];
    const client = new AzureDevOpsClient({
      organization: "contoso",
      baseUrl: fake.url,
      credential: personalAccessToken("read-token"),
      sleep: async (ms) => void waits.push(ms),
    });
    const real = globalThis.fetch;
    let first = true;
    const slowed = new AzureDevOpsClient({
      organization: "contoso",
      baseUrl: fake.url,
      credential: personalAccessToken("read-token"),
      sleep: async (ms) => void waits.push(ms),
      fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const response = await real(input, init);
        if (!first) return response;
        first = false;
        const headers = new Headers(response.headers);
        headers.set("retry-after", "3");
        return new Response(response.body, { status: response.status, headers });
      }) as typeof fetch,
    });
    await client.request("identity.self", "/_apis/connectionData");
    expect(waits).toEqual([]);
    await slowed.request("identity.self", "/_apis/connectionData");
    expect(waits).toEqual([]);
    await slowed.request("identity.self", "/_apis/connectionData");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(2000);
    await slowed.request("identity.self", "/_apis/connectionData");
    expect(waits).toHaveLength(1);
  });

  test("what the service says of its limit is passed on, and nothing is sent while nothing is left", async () => {
    const fake = service({ rateLimit: { limit: 3, windowMs: 60_000 } });
    const limits: RateLimit[] = [];
    const waits: number[] = [];
    const client = new AzureDevOpsClient({
      organization: "contoso",
      baseUrl: fake.url,
      credential: personalAccessToken("read-token"),
      onRateLimit: (limit) => limits.push(limit),
      onWait: (wait) => waits.push(wait.ms),
      sleep: async () => {
        throw new Error("stop here");
      },
    });
    for (let index = 0; index < 3; index++) await client.request("identity.self", "/_apis/connectionData");
    expect(limits.map((limit) => limit.remaining)).toEqual([2, 1, 0]);
    expect(client.rateLimits()).toEqual([expect.objectContaining({ resource: "tstu", limit: 3, remaining: 0 })]);
    // The fourth is not sent: the client holds back until the window is whole again.
    const sent = fake.requests.length;
    await expect(client.request("identity.self", "/_apis/connectionData")).rejects.toThrow("stop here");
    expect(fake.requests).toHaveLength(sent);
    expect(waits[0]).toBeGreaterThan(50_000);
  });

  test("a failure that may pass is tried again; a token the service does not know is said to be one", async () => {
    const fake = service();
    const client = (token: string) =>
      new AzureDevOpsClient({ organization: "contoso", baseUrl: fake.url, credential: personalAccessToken(token), sleep: async () => {} });
    fake.failNext(/connectionData/, 502, 2);
    expect((await client("read-token").request("identity.self", "/_apis/connectionData")).status).toBe(200);
    await expect(client("nobody's").request("identity.self", "/_apis/connectionData")).rejects.toMatchObject({
      status: 401,
      message: "identity.self: 401 the token was not accepted",
    });
    // A sign-in page in place of an answer is the same refusal.
    fake.failNext(/connectionData/, 203);
    await expect(client("read-token").request("identity.self", "/_apis/connectionData")).rejects.toMatchObject({ status: 401 });
    // The message never has the address in it, nor the token.
    fake.failNext(/connectionData/, 500, 10);
    const failed = (await client("read-token")
      .request("identity.self", "/_apis/connectionData")
      .catch((error: unknown) => error)) as Error;
    expect(failed.message).toStartWith("identity.self: 500");
    expect(failed.message).not.toContain("read-token");
  });
});

describe("the address of a repository", () => {
  test("the organization, the project and the repository, as they are written", () => {
    expect(parseRepositoryReference("https://dev.azure.com/contoso/acme/_git/control")).toEqual({
      organization: "contoso",
      fullName: "acme/control",
    });
    expect(parseRepositoryReference("https://contoso@dev.azure.com/contoso/Payments%20Platform/_git/Billing%20API")).toEqual({
      organization: "contoso",
      fullName: "Payments Platform/Billing API",
    });
    // A repository's name may end in `.git`: nothing is taken off it.
    expect(parseRepositoryReference("https://dev.azure.com/contoso/acme/_git/control.git")).toEqual({
      organization: "contoso",
      fullName: "acme/control.git",
    });
    // The repository that has its project's name, and the older address of the same service.
    expect(parseRepositoryReference("https://dev.azure.com/contoso/_git/acme")).toEqual({ organization: "contoso", fullName: "acme/acme" });
    expect(parseRepositoryReference("https://contoso.visualstudio.com/DefaultCollection/acme/_git/control")).toEqual({
      organization: "contoso",
      fullName: "acme/control",
    });
    for (const not of [
      "https://github.com/acme/control",
      "https://dev.azure.com/contoso/acme",
      "https://dev.azure.com/contoso/acme/_git/control/pullrequest/3",
      "https://dev.azure.com/contoso/acme/extra/_git/control",
      "git@ssh.dev.azure.com:v3/contoso/acme/control",
      "acme/control",
    ]) {
      expect(parseRepositoryReference(not), not).toBeUndefined();
    }
    expect(isAzureDevOpsUrl("https://dev.azure.com/contoso/acme")).toBe(true);
    expect(isAzureDevOpsUrl("https://contoso.visualstudio.com/acme")).toBe(true);
    expect(isAzureDevOpsUrl("https://github.com/acme/control")).toBe(false);
    expect(isAzureDevOpsUrl("/srv/control")).toBe(false);
  });
});

describe("writing", () => {
  const withApi = (options: ConstructorParameters<typeof FakeAzureDevOps>[0] = {}) => {
    const fake = service(options);
    fake.addRepository({ name: "api", files: { "README.md": "# api\n", "bin/run.sh": "#!/bin/sh\n" }, executable: ["bin/run.sh"] });
    return { fake, base: fake.branches("api").main as string };
  };

  test("a token that reads does not write, and says what its scope lacks; one whose owner may not is told which permission", async () => {
    const { fake } = withApi({
      tokens: { ...TOKENS, "narrow-token": { name: "narrow", write: true, permissions: 2 | 4 } },
    });
    expect(await providerOf(fake, "read-token").writeAccess()).toEqual({
      granted: false,
      missing: ["Code: Read & write"],
      workflows: false,
      reason: "The token's scope does not include writing code (Code: Read & write).",
    });
    expect(await providerOf(fake, "write-token").writeAccess()).toEqual({ granted: true, missing: [], workflows: false });
    expect(await providerOf(fake, "narrow-token").writeAccess()).toEqual({
      granted: false,
      missing: ["Create branch", "Contribute to pull requests"],
      workflows: false,
    });
    // Asking changed nothing.
    expect(fake.writes).toEqual([]);
  });

  test("a change set is told to the service as additions, edits and deletions, and a file that is edited stays executable", async () => {
    const { fake, base } = withApi();
    const writer = await providerOf(fake, "write-token").openWriter("acme/api");
    const { sha } = await writer.commit({
      branch: "lanterna-rubra/fix",
      base,
      message: "fix",
      changes: [
        { path: "docs/new.md", content: "new\r\n" },
        { path: "bin/run.sh", content: "#!/bin/sh\necho\n" },
        { path: "README.md", content: null },
        { path: "never-was.txt", content: null },
      ],
    });
    // To the byte: the line ends are the fix's, not the service's.
    expect(fake.filesAt("api", sha)).toEqual({ "docs/new.md": "new\r\n", "bin/run.sh": "#!/bin/sh\necho\n" });
    expect(fake.executablesAt("api", sha)).toEqual(["bin/run.sh"]);
    expect(fake.commitOf("api", sha)).toMatchObject({ parents: [base], message: "fix", by: "engine" });
    expect(fake.writeCounts()).toEqual({ push: 1 });
  });

  test("a branch is moved to a commit that does not descend from it, and nothing is left beside it", async () => {
    const { fake, base } = withApi();
    const writer = await providerOf(fake, "write-token").openWriter("acme/api");
    const first = await writer.commit({ branch: "lanterna-rubra/fix", base, message: "one", changes: [{ path: "a.txt", content: "1\n" }] });
    const newBase = fake.push("api", { "other.txt": "o\n" });
    const second = await writer.commit({
      branch: "lanterna-rubra/fix",
      base: newBase,
      message: "two",
      changes: [{ path: "a.txt", content: "2\n" }],
      replace: first.sha,
    });
    expect(fake.branches("api")).toEqual({ main: newBase, "lanterna-rubra/fix": second.sha });
    expect(fake.commitOf("api", second.sha)?.parents).toEqual([newBase]);

    // Somebody moved it in between: refused, and still nothing is left beside it.
    const theirs = fake.pushTo("api", "lanterna-rubra/fix", { "mine.txt": "m\n" }, "bob");
    await expect(
      writer.commit({
        branch: "lanterna-rubra/fix",
        base: newBase,
        message: "three",
        changes: [{ path: "a.txt", content: "3\n" }],
        replace: second.sha,
      }),
    ).rejects.toBeInstanceOf(BranchMovedError);
    expect(fake.branches("api")).toEqual({ main: newBase, "lanterna-rubra/fix": theirs });
    await expect(writer.deleteBranch("lanterna-rubra/never-was")).resolves.toBeUndefined();
  });

  test("a pull request whose text is longer than the service takes is refused by the service", async () => {
    const { fake, base } = withApi();
    const writer = await providerOf(fake, "write-token").openWriter("acme/api");
    await writer.commit({ branch: "lanterna-rubra/fix", base, message: "one", changes: [{ path: "a.txt", content: "1\n" }] });
    await expect(
      writer.openPullRequest({ branch: "lanterna-rubra/fix", base: "main", title: "t", body: "x".repeat(4001) }),
    ).rejects.toMatchObject({
      status: 400,
    });
    const opened = await writer.openPullRequest({ branch: "lanterna-rubra/fix", base: "main", title: "t", body: "x".repeat(4000) });
    expect(opened.url).toEndWith(`/contoso/acme/_git/api/pullrequest/${opened.number}`);
  });

  test("many pull requests are read at once while they are open, and each by itself once it is not", async () => {
    const { fake, base } = withApi({ mergeChecks: 1 });
    const provider = providerOf(fake, "write-token");
    const writer = await provider.openWriter("acme/api");
    const opened: string[] = [];
    for (const name of ["a", "b", "c", "d"]) {
      await writer.commit({
        branch: `lanterna-rubra/${name}`,
        base,
        message: name,
        changes: [{ path: "README.md", content: `# ${name}\n` }],
      });
      opened.push((await writer.openPullRequest({ branch: `lanterna-rubra/${name}`, base: "main", title: name, body: name })).id);
    }
    const [a, b, c, d] = opened as [string, string, string, string];
    await writer.label(Number(a), ["standards", "standards"]);

    let before = fake.requests.length;
    let state = await provider.pullRequests(opened);
    // Who the token is, once; one request for all four; and of each, whether its branch is there.
    expect(fake.requests.length - before).toBe(2 + 4);
    expect(state.get(a)).toMatchObject({ status: "open", mergeable: null, labels: ["standards"] });
    before = fake.requests.length;
    state = await provider.pullRequests(opened);
    expect(fake.requests.length - before).toBe(1 + 4);
    expect([...state.values()].map((pull) => pull.mergeable)).toEqual([true, true, true, true]);
    expect([...state.values()].map((pull) => pull.branchExists)).toEqual([true, true, true, true]);

    // One is merged by a person, one closed by a person, one closed by the engine; the base moves under the fourth.
    fake.merge("api", Number(a), "alice");
    fake.close("api", Number(b), "bob");
    await writer.closePullRequest(Number(c));
    await writer.deleteBranch("lanterna-rubra/c");
    state = await provider.pullRequests(opened);
    expect(state.get(a)).toMatchObject({ status: "merged", branchExists: true });
    expect(state.get(a)?.mergedAt).toBeString();
    expect(state.get(a)?.closedBySelf).toBeUndefined();
    expect(state.get(b)).toMatchObject({ status: "closed", closedBySelf: false, branchExists: true });
    expect(state.get(c)).toMatchObject({ status: "closed", closedBySelf: true, branchExists: false });
    // Merging the first changed the file the fourth changes too.
    await provider.pullRequests([d]);
    expect((await provider.pullRequests([d])).get(d)).toMatchObject({ status: "open", mergeable: false });
    expect((await provider.pullRequests(["0", "abc", "999999"])).size).toBe(0);
    // A branch that is deleted leaves its pull request open at the service: the provider says the branch is gone.
    fake.removeBranch("api", "lanterna-rubra/d");
    expect((await provider.pullRequests([d])).get(d)).toMatchObject({ status: "open", branchExists: false });
  });

  test("the files a pull request changes are named as Git names them, a removed one by where it was", async () => {
    const { fake, base } = withApi();
    const writer = await providerOf(fake, "write-token").openWriter("acme/api");
    await writer.commit({
      branch: "lanterna-rubra/fix",
      base,
      message: "fix",
      changes: [
        { path: "README.md", content: null },
        { path: "docs/a b.md", content: "x\n" },
      ],
    });
    const pull = await writer.openPullRequest({ branch: "lanterna-rubra/fix", base: "main", title: "t", body: "b" });
    const files = await writer.changedFiles(pull.number);
    expect(Object.fromEntries(files)).toEqual({ "README.md": null, "docs/a b.md": "587be6b4c3f93f93c489c0111bba5596147a26cb" });
    expect(fake.diffOf(pull.number)).toEqual({ "README.md": null, "docs/a b.md": "x\n" });
  });

  test("a token that reads cannot push, whatever it asks", async () => {
    const { fake, base } = withApi();
    const writer = await providerOf(fake, "read-token").openWriter("acme/api");
    await expect(
      writer.commit({ branch: "lanterna-rubra/fix", base, message: "m", changes: [{ path: "a", content: "a" }] }),
    ).rejects.toMatchObject({
      status: 401,
    });
    expect(fake.writes).toEqual([]);
    expect(fake.branches("api")).toEqual({ main: base });
  });
});

test("a certificate that is not trusted ends the request at once, and says what the process needs", async () => {
  const waits: number[] = [];
  let asked = 0;
  const client = new AzureDevOpsClient({
    organization: "contoso",
    credential: personalAccessToken("read-token"),
    sleep: async (ms) => void waits.push(ms),
    fetch: (async () => {
      asked += 1;
      throw Object.assign(new Error("self signed certificate in certificate chain"), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
    }) as unknown as typeof fetch,
  });
  const error = await client.request("inventory", "/_apis/projects").catch((caught) => caught);
  expect(error).toMatchObject({ name: "ProviderError", transient: false });
  expect(error.message).toContain("the certificate of dev.azure.com is not trusted");
  expect(error.message).toContain("NODE_EXTRA_CA_CERTS");
  expect(asked).toBe(1);
  expect(waits).toEqual([]);
});
