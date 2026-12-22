import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DirectoryContent, type ProviderRepository, type RateLimit } from "@lanterna-rubra/core";

import { FakeGitHub, generateEstate, tarGz } from "../src/fake/index.ts";
import {
  apiUrlForHost,
  appJwt,
  contentClient,
  downloadRepository,
  extractTarGz,
  GitHubClient,
  GitHubProvider,
  normalizeBranch,
  parseRepositoryReference,
  safeRelativePath,
} from "../src/index.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const item of cleanup.splice(0)) await item();
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "lr-gh-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const started = (fake: FakeGitHub) => {
  fake.start();
  cleanup.push(() => fake.stop());
  return fake;
};
const tokenProvider = (fake: FakeGitHub, extra: Partial<ConstructorParameters<typeof GitHubProvider>[0]> = {}) =>
  new GitHubProvider({
    owner: fake.owner,
    apiUrl: fake.url,
    auth: { kind: "token", token: "fake-personal-token" },
    sleep: async () => {},
    ...extra,
  });
const all = async (provider: GitHubProvider) => {
  const out: ProviderRepository[] = [];
  for await (const page of provider.listRepositories()) out.push(...page);
  return out;
};
const stream = (bytes: Uint8Array) => new Response(bytes).body as ReadableStream<Uint8Array>;

describe("branch protection is the stricter of classic rules and rulesets", () => {
  const ref = (branchProtectionRule: unknown, rules: Array<{ type: string; parameters?: unknown }> = []) =>
    normalizeBranch({
      name: "main",
      target: { oid: "x" },
      branchProtectionRule: branchProtectionRule as never,
      rules: { nodes: rules as never },
    });

  test("nothing configured: unprotected, and force pushes and deletion are possible", () => {
    expect(ref(null)).toEqual({
      name: "main",
      protected: false,
      requiresPullRequest: false,
      requiredApprovals: 0,
      requiresCodeOwnerReview: false,
      requiresStatusChecks: false,
      requiredStatusChecks: [],
      allowsForcePush: true,
      allowsDeletion: true,
      requiresLinearHistory: false,
      requiresSignedCommits: false,
    });
  });

  test("a classic rule", () => {
    expect(
      ref({
        requiresApprovingReviews: true,
        requiredApprovingReviewCount: 2,
        requiresCodeOwnerReviews: true,
        requiresStatusChecks: true,
        requiredStatusCheckContexts: ["test", "build"],
        allowsForcePushes: false,
        allowsDeletions: false,
      }),
    ).toMatchObject({
      protected: true,
      requiresPullRequest: true,
      requiredApprovals: 2,
      requiresCodeOwnerReview: true,
      requiresStatusChecks: true,
      requiredStatusChecks: ["build", "test"],
      allowsForcePush: false,
      allowsDeletion: false,
    });
  });

  test("a classic rule that exists but requires no review still protects the branch", () => {
    expect(
      ref({ requiresApprovingReviews: false, requiredApprovingReviewCount: null, allowsForcePushes: true, allowsDeletions: false }),
    ).toMatchObject({ protected: true, requiresPullRequest: false, requiredApprovals: 0, allowsForcePush: true, allowsDeletion: false });
  });

  test("rulesets alone", () => {
    expect(
      ref(null, [
        { type: "PULL_REQUEST", parameters: { requiredApprovingReviewCount: 1, requireCodeOwnerReview: false } },
        { type: "NON_FAST_FORWARD" },
        { type: "DELETION" },
        { type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context: "ci" }] } },
        { type: "REQUIRED_LINEAR_HISTORY" },
      ]),
    ).toMatchObject({
      protected: true,
      requiresPullRequest: true,
      requiredApprovals: 1,
      requiresStatusChecks: true,
      requiredStatusChecks: ["ci"],
      allowsForcePush: false,
      allowsDeletion: false,
      requiresLinearHistory: true,
    });
  });

  test("both at once: the higher approval count and the union of checks win", () => {
    expect(
      ref(
        {
          requiresApprovingReviews: true,
          requiredApprovingReviewCount: 1,
          requiresStatusChecks: true,
          requiredStatusCheckContexts: ["lint"],
          allowsForcePushes: true,
          allowsDeletions: true,
        },
        [
          { type: "PULL_REQUEST", parameters: { requiredApprovingReviewCount: 2, requireCodeOwnerReview: true } },
          { type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context: "ci" }] } },
          { type: "NON_FAST_FORWARD" },
        ],
      ),
    ).toMatchObject({
      requiredApprovals: 2,
      requiresCodeOwnerReview: true,
      requiredStatusChecks: ["ci", "lint"],
      allowsForcePush: false,
      allowsDeletion: true,
    });
  });

  test("a ruleset about something else does not make a branch protected", () => {
    expect(ref(null, [{ type: "COMMIT_MESSAGE_PATTERN" }]).protected).toBe(false);
  });
});

describe("inventory", () => {
  test("costs a constant number of requests per page, not per repository", async () => {
    const fake = started(new FakeGitHub());
    generateEstate(fake, 450);
    const provider = tokenProvider(fake);
    const repositories = await all(provider);
    expect(repositories).toHaveLength(450);
    // 9 inventory pages of 50, 5 pages of custom properties. Nothing per repository.
    expect(fake.requests).toEqual({ "graphql.inventory": 9, "rest.properties": 5 });
    expect(provider.usage().requests).toEqual({ "inventory.page": 9, "inventory.properties": 5 });
    expect(provider.usage().rateLimits.map((limit) => limit.resource)).toEqual(["core", "graphql"]);
  });

  test("a page GitHub cannot answer in time is asked for again with half as many repositories", async () => {
    // Measured on the real API: about 90 ms per repository, and a 502 after ten seconds.
    const fake = started(new FakeGitHub({ inventoryTimesOutAbove: 15 }));
    generateEstate(fake, 60);
    const waits: number[] = [];
    const provider = tokenProvider(fake, { sleep: async (ms) => void waits.push(ms) });
    const repositories = await all(provider);
    expect(repositories).toHaveLength(60);
    expect(new Set(repositories.map((repository) => repository.fullName)).size).toBe(60);
    // 50 and 25 fail twice each (one retry at a size), then 13 works and is kept: 5 pages of it.
    expect(fake.requests).toMatchObject({ "graphql.timeout": 4, "graphql.inventory": 9 });
    expect(waits).toHaveLength(2);
  });

  test("a failure that halving cannot cure is still an error", async () => {
    const fake = started(new FakeGitHub({ inventoryTimesOutAbove: 0 }));
    generateEstate(fake, 3);
    const error = await all(tokenProvider(fake, { sleep: async () => {} })).catch((caught) => caught);
    expect(error).toMatchObject({ name: "ProviderError", status: 502, transient: true });
    // 50, 25, 13, 7, 4, 2, 1 — twice each — and no further.
    expect(fake.requests["graphql.timeout"]).toBe(14);
  });

  test("an organization the connection cannot see is an error, not an empty inventory", async () => {
    const fake = started(new FakeGitHub());
    await expect(all(tokenProvider(fake, { owner: "someone-else" }))).rejects.toThrow(
      '"someone-else" is not an organization or user this connection can see',
    );
  });

  test("a user account has no teams or custom properties and is its own only member", async () => {
    const fake = started(new FakeGitHub({ owner: "ziv", ownerIsUser: true }));
    fake.addRepository({ name: "dotfiles", files: { "README.md": "x" } });
    const provider = tokenProvider(fake);
    expect((await all(provider)).map((repository) => repository.fullName)).toEqual(["ziv/dotfiles"]);
    expect(await provider.getDirectorySnapshot()).toEqual({ members: ["ziv"], teams: {} });
  });

  test("custom properties become attributes; unset ones are left out", async () => {
    const fake = started(new FakeGitHub());
    fake.addRepository({ name: "api", properties: { tier: "1", owners: ["a", "b"], unset: null } });
    expect((await all(tokenProvider(fake)))[0]?.properties).toEqual({ tier: "1", owners: ["a", "b"] });
  });
});

describe("App authentication", () => {
  const keys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  test("signs as the App, finds its installation, and reuses the installation token", async () => {
    const fake = started(new FakeGitHub({ appPublicKey: keys.publicKey }));
    generateEstate(fake, 30);
    const provider = new GitHubProvider({
      owner: fake.owner,
      apiUrl: fake.url,
      auth: { kind: "app", appId: 7, privateKey: keys.privateKey },
    });
    await all(provider);
    await provider.getDirectorySnapshot();
    expect(fake.requests["app.installation"]).toBe(1);
    expect(fake.requests["app.token"]).toBe(1);
  });

  test("a token minted for one repository cannot read another", async () => {
    const fake = started(new FakeGitHub({ appPublicKey: keys.publicKey }));
    fake.addRepository({ name: "api", files: { "README.md": "api" } }).addRepository({ name: "secrets", files: { "keys.txt": "x" } });
    const provider = new GitHubProvider({
      owner: fake.owner,
      apiUrl: fake.url,
      auth: { kind: "app", appId: 7, privateKey: keys.privateKey },
    });
    const minted = await provider.mintToken("acme/api");
    expect(fake.tokens.get(minted.token)?.repositories).toEqual(["api"]);
    expect(Date.parse(minted.expiresAt as string)).toBeGreaterThan(Date.now());

    // What a worker does: no credentials of its own, only the token from the broker.
    const worker = contentClient({ apiUrl: fake.url });
    await downloadRepository(worker, { fullName: "acme/api", sha: fake.headSha("api") }, join(scratch(), "api"), { token: minted.token });
    await expect(
      downloadRepository(worker, { fullName: "acme/secrets", sha: fake.headSha("secrets") }, join(scratch(), "s"), { token: minted.token }),
    ).rejects.toThrow("404");
    await expect(downloadRepository(worker, { fullName: "acme/api", sha: fake.headSha("api") }, join(scratch(), "n"))).rejects.toThrow(
      "no credentials of its own",
    );
  });

  test("a key the App does not own is refused, and the key never appears in an error", async () => {
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const fake = started(new FakeGitHub({ appPublicKey: keys.publicKey }));
    const provider = new GitHubProvider({
      owner: fake.owner,
      apiUrl: fake.url,
      auth: { kind: "app", appId: 7, privateKey: other.privateKey },
    });
    const error = await all(provider).catch((caught: Error) => caught);
    expect((error as Error).message).toBe("app.installation: 401 Bad credentials");
    const garbage = await Promise.resolve()
      .then(() => appJwt(7, "-----BEGIN RSA PRIVATE KEY-----\nnot-a-key\n-----END RSA PRIVATE KEY-----"))
      .catch((caught: Error) => caught);
    expect((garbage as Error).message).toStartWith("The GitHub App private key could not be used to sign");
    expect((garbage as Error).message).not.toContain("not-a-key");
  });
});

describe("failures and rate limits", () => {
  test("transient failures are retried with backoff; the caller never sees them", async () => {
    const fake = started(new FakeGitHub());
    generateEstate(fake, 5);
    fake.failNext(/properties/, 502, 2);
    const waits: number[] = [];
    const provider = tokenProvider(fake, { sleep: async (ms) => void waits.push(ms) });
    expect(await all(provider)).toHaveLength(5);
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThan((waits[0] as number) * 0.9);
  });

  test("a failure that persists surfaces as a transient provider error", async () => {
    const fake = started(new FakeGitHub());
    fake.failNext(/POST \/graphql/, 503, 99);
    const error = await all(tokenProvider(fake, { maxRetries: 2 })).catch((caught) => caught);
    expect(error).toMatchObject({ name: "ProviderError", status: 503, transient: true });
  });

  test("a secondary rate limit is obeyed: wait for retry-after, then go on", async () => {
    const fake = started(new FakeGitHub());
    generateEstate(fake, 3);
    fake.failNext(/properties/, 403, 1, { "retry-after": "7" });
    const waits: number[] = [];
    await all(tokenProvider(fake, { sleep: async (ms) => void waits.push(ms) }));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(6_000);
    expect(waits[0]).toBeLessThan(9_000);
  });

  test("the primary limit is never hit: requests stop while a reserve remains, and resume after the reset", async () => {
    const fake = started(new FakeGitHub({ rateLimit: { graphql: 40 }, rateWindowMs: 60_000 }));
    generateEstate(fake, 1500);
    const seen: RateLimit[] = [];
    const waits: number[] = [];
    const provider = tokenProvider(fake, {
      onRateLimit: (limit) => void seen.push(limit),
      // "Sleeping" until the reset is played by starting a new window in the fake.
      sleep: async (ms) => {
        waits.push(ms);
        fake.resetRateLimit();
      },
    });
    expect(await all(provider)).toHaveLength(1500);
    expect(fake.requests.rate_limited).toBeUndefined();
    expect(waits.length).toBeGreaterThanOrEqual(1);
    expect(Math.min(...seen.filter((limit) => limit.resource === "graphql").map((limit) => limit.remaining))).toBeGreaterThanOrEqual(0);
  });

  test("a worker does not wait for a reset: it is told when to come back", async () => {
    const fake = started(new FakeGitHub({ rateLimit: { core: 3 } }));
    fake.addRepository({ name: "api", files: { a: "1" } });
    const worker = contentClient({ apiUrl: fake.url, reserve: 1 });
    const target = { fullName: "acme/api", sha: fake.headSha("api") };
    const attempt = () => downloadRepository(worker, target, join(scratch(), "x"), { token: "fake-personal-token" });
    await attempt();
    await attempt();
    // The third request would leave nothing in reserve.
    const error = await attempt().catch((caught) => caught);
    expect(error).toMatchObject({ name: "RateLimitedError", resource: "core" });
    expect((error as { resetAt: Date }).resetAt.getTime()).toBeGreaterThan(Date.now());
    expect(fake.requests.rate_limited).toBeUndefined();
  });
});

describe("content", () => {
  test("what the engine reads from a downloaded repository is what the commit contains", async () => {
    const fake = started(new FakeGitHub());
    const long = `${"deep/".repeat(30)}file-with-a-long-name.txt`;
    const files = {
      "README.md": "# api\n",
      "src/a.ts": "a",
      [long]: "long",
      "empty.txt": "",
      "bin/data.bin": new Uint8Array([0, 1, 2, 255]),
      ".gitattributes": "*.psd filter=lfs\n",
      "art.psd": "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12345\n",
    };
    fake.addRepository({
      name: "api",
      files,
      // A submodule is an empty directory in an archive.
      extraEntries: [{ path: "vendor/lib", type: "directory" }],
    });
    const dir = join(scratch(), "repo");
    const result = await tokenProvider(fake).materialize({ fullName: "acme/api", sha: fake.headSha("api") }, dir);
    const bytes = Object.values(files).reduce(
      (sum, content) => sum + (typeof content === "string" ? Buffer.byteLength(content) : content.length),
      0,
    );
    expect(result).toEqual({ files: 7, bytes, skipped: [] });
    const content = new DirectoryContent(dir, { enumerate: "walk" });
    expect((await content.list()).map((entry) => entry.path)).toEqual([
      ".gitattributes",
      "README.md",
      "art.psd",
      "bin/data.bin",
      long,
      "empty.txt",
      "src/a.ts",
    ]);
    expect(await content.read(long)).toBe("long");
    // A Git LFS file is its pointer, not the object; a submodule contributes no files.
    expect(await content.read("art.psd")).toStartWith("version https://git-lfs.github.com/spec/v1");
    expect(readdirSync(join(dir, "vendor/lib"))).toEqual([]);
  });

  test("an archive cannot write outside the workspace, through a link, or leave special files behind", async () => {
    const fake = started(new FakeGitHub());
    fake.addRepository({
      name: "evil",
      files: { "ok.txt": "fine" },
      extraEntries: [
        { path: "!../outside.txt", content: "escaped" },
        { path: "!/abs.txt", content: "absolute" },
        { path: "!acme-evil-x/../../climb.txt", content: "climbed" },
        { path: "inside-link", type: "symlink", linkTarget: "ok.txt" },
        { path: "etc", type: "symlink", linkTarget: "/etc" },
        { path: "up", type: "symlink", linkTarget: "../../.." },
        { path: "etc/passwd", content: "through a link" },
        { path: "pipe", type: "fifo" },
        { path: "hard", type: "hardlink", linkTarget: "ok.txt" },
        { path: ".git/config", content: "[core]" },
      ],
    });
    const root = scratch();
    const dir = join(root, "work", "repo");
    const result = await tokenProvider(fake).materialize({ fullName: "acme/evil", sha: fake.headSha("evil") }, dir);

    expect(existsSync(join(root, "work", "outside.txt"))).toBe(false);
    expect(existsSync(join(root, "climb.txt"))).toBe(false);
    expect(existsSync("/abs.txt")).toBe(false);
    // "etc/passwd" was written as an ordinary file in an ordinary directory; the link named "etc" lost.
    expect(lstatSync(join(dir, "etc")).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "etc/passwd"), "utf8")).toBe("through a link");
    expect(readlinkSync(join(dir, "inside-link"))).toBe("ok.txt");
    expect(existsSync(join(dir, "up"))).toBe(false);
    expect(existsSync(join(dir, "pipe"))).toBe(false);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(result.skipped.map((item) => `${item.path.replace(/^acme-evil-[0-9a-f]{7}\//, "")}: ${item.reason}`).sort()).toEqual([
      "../outside.txt: path leaves the repository",
      ".git/config: repository metadata",
      "/abs.txt: path leaves the repository",
      "acme-evil-x/../../climb.txt: path leaves the repository",
      "etc: link points outside the repository",
      "hard: hard link",
      'pipe: special entry (type "6")',
      "up: link points outside the repository",
    ]);
    const content = new DirectoryContent(dir, { enumerate: "walk" });
    expect((await content.list()).map((entry) => entry.path)).toEqual(["etc/passwd", "inside-link", "ok.txt"]);
    expect(await content.read("inside-link")).toBe("fine");
  });

  test("size and entry limits stop a download instead of filling the disk", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 50; i++) files[`f${i}.txt`] = "x".repeat(1000);
    const archive = () => stream(tarGz(Object.entries(files).map(([path, content]) => ({ path: `top/${path}`, content }))));
    await expect(extractTarGz(archive(), join(scratch(), "a"), { limits: { maxBytes: 10_000 } })).rejects.toThrow(
      "The repository is larger than the limit of 10000 bytes",
    );
    await expect(extractTarGz(archive(), join(scratch(), "b"), { limits: { maxEntries: 20 } })).rejects.toThrow(
      "The archive has more than 20 entries",
    );
    expect(await extractTarGz(archive(), join(scratch(), "c"))).toMatchObject({ files: 50, bytes: 50_000 });
  });

  test("two files that cannot both exist do not cost the repository its evaluation: the first stays", async () => {
    // Found on a real repository with README.md next to readme.md, extracted where file names
    // ignore case. The same path twice is that situation on every file system.
    const archive = tarGz([
      { path: "top/README.md", content: "first" },
      { path: "top/src/a.ts", content: "a" },
      { path: "top/README.md", content: "second" },
      { path: "top/src/b.ts", content: "b" },
    ]);
    const directory = join(scratch(), "twice");
    const result = await extractTarGz(stream(archive), directory);
    expect(result).toMatchObject({ files: 3, skipped: [{ path: "README.md", reason: "another file already has this name" }] });
    expect(readFileSync(join(directory, "README.md"), "utf8")).toBe("first");
    expect(readFileSync(join(directory, "src/b.ts"), "utf8")).toBe("b");
  });

  test("a truncated archive is an error, not a partial repository taken for a whole one", async () => {
    const whole = tarGz([{ path: "top/a.txt", content: "x".repeat(5000) }]);
    const tar = Bun.gunzipSync(whole as Uint8Array<ArrayBuffer>);
    const cut = Bun.gzipSync(tar.slice(0, 512 + 1000));
    await expect(extractTarGz(stream(cut), join(scratch(), "t"))).rejects.toThrow("The archive ends in the middle of an entry");
  });

  test("memory stays flat while a large archive is extracted", async () => {
    // 150 MB of content, compressible so that the test stays fast; the extractor sees it in chunks.
    const big = new Uint8Array(15 * 1024 * 1024);
    const directory = scratch();
    const archive = join(directory, "big.tar.gz");
    await Bun.write(archive, tarGz(Array.from({ length: 10 }, (_, index) => ({ path: `top/big-${index}.bin`, content: big }))));

    // Measured in a process of its own, which has never held the content. Here, in the test
    // runner, the rise depends on what ran before — memory that was freed and kept hides what an
    // extraction takes, and other work adds to it — and the same code passed and failed.
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "extract-memory.ts"), archive, join(directory, "big")], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const measured = JSON.parse(child.stdout.toString()) as { files: number; bytes: number; growth: number };

    expect(measured).toMatchObject({ files: 10, bytes: 150 * 1024 * 1024 });
    // An extractor that held the content would rise by all of it, and more. This one rises by
    // about a seventh of it where it was measured, on macOS and on Linux; half is the line
    // between the two.
    expect(measured.growth).toBeLessThan(measured.bytes / 2);
  }, 30_000);

  test("path rules", () => {
    expect(safeRelativePath("top/a/b.txt", 1)).toBe("a/b.txt");
    expect(safeRelativePath("top/./a//b.txt", 1)).toBe("a/b.txt");
    expect(safeRelativePath("top", 1)).toBeUndefined();
    expect(safeRelativePath("top/../x", 1)).toBeUndefined();
    expect(safeRelativePath("/top/x", 1)).toBeUndefined();
    expect(safeRelativePath("top\\..\\x", 1)).toBeUndefined();
    expect(safeRelativePath("top/.git/hooks/pre-commit", 1)).toBeUndefined();
    expect(safeRelativePath("top/.github/x", 1)).toBe(".github/x");
  });
});

test("repository references", () => {
  expect(parseRepositoryReference("acme/api")).toEqual({ fullName: "acme/api" });
  expect(parseRepositoryReference("https://github.com/acme/api")).toEqual({ host: "github.com", fullName: "acme/api" });
  expect(parseRepositoryReference("https://github.com/acme/api.git/")).toEqual({ host: "github.com", fullName: "acme/api" });
  expect(parseRepositoryReference("https://ghe.example.com/acme/api")).toEqual({ host: "ghe.example.com", fullName: "acme/api" });
  expect(parseRepositoryReference("https://github.com/acme")).toBeUndefined();
  expect(parseRepositoryReference("./some/local/dir")).toBeUndefined();
  expect(parseRepositoryReference("git@github.com:acme/api.git")).toBeUndefined();
  expect(apiUrlForHost("github.com")).toBe("https://api.github.com");
  expect(apiUrlForHost("ghe.example.com")).toBe("https://ghe.example.com/api/v3");
});

test("a personal token in place of an App never writes (M3 WR6)", async () => {
  const fake = started(new FakeGitHub({ owner: "acme" }));
  fake.addRepository({ name: "api", files: { "README.md": "# api\n" } });
  const provider = tokenProvider(fake);
  expect(provider.capabilities.pullRequests).toBe(false);
  expect(await provider.writeAccess()).toEqual({
    granted: false,
    missing: [],
    workflows: false,
    reason: "A personal token in place of a GitHub App never writes: fixes are delivered as the App.",
  });
  await expect(provider.openWriter("acme/api")).rejects.toThrow("A personal token in place of a GitHub App never writes");
  expect(fake.git.writes).toEqual([]);
});

describe("a certificate that is not trusted", () => {
  test("ends the request at once, is not tried again, and says what the process needs", async () => {
    const waits: number[] = [];
    let asked = 0;
    const client = new GitHubClient({
      token: () => "t",
      sleep: async (ms) => void waits.push(ms),
      fetch: (async () => {
        asked += 1;
        throw Object.assign(new Error("self signed certificate in certificate chain"), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
      }) as unknown as typeof fetch,
    });
    const error = await client.request("inventory", "/rate_limit").catch((caught) => caught);
    expect(error).toMatchObject({ name: "ProviderError", transient: false });
    expect(error.message).toContain("the certificate of api.github.com is not trusted");
    expect(error.message).toContain("NODE_EXTRA_CA_CERTS");
    expect(asked).toBe(1);
    expect(waits).toEqual([]);
  });
});
