import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createCheckContext,
  createHost,
  DirectoryContent,
  matchGlob,
  MemoryContent,
  normalizeRepoPath,
  OverlayContent,
  readLocalRepoInfo,
  withoutTrailingSlashes,
} from "../src/index.ts";
import { repo } from "./helpers.ts";

describe("withoutTrailingSlashes", () => {
  test("takes the slashes at the end, and only those", () => {
    expect(withoutTrailingSlashes("https://api.example.com/")).toBe("https://api.example.com");
    expect(withoutTrailingSlashes("https://api.example.com/v3///")).toBe("https://api.example.com/v3");
    expect(withoutTrailingSlashes("https://api.example.com")).toBe("https://api.example.com");
    expect(withoutTrailingSlashes("/")).toBe("");
    expect(withoutTrailingSlashes("")).toBe("");
  });

  test("a long run of slashes that is not at the end costs nothing", () => {
    const started = performance.now();
    const text = `${"/".repeat(200_000)}x`;
    expect(withoutTrailingSlashes(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("normalizeRepoPath", () => {
  test("normalizes harmless paths", () => {
    expect(normalizeRepoPath("./docs//README.md")).toBe("docs/README.md");
    expect(normalizeRepoPath("docs\\a.md")).toBe("docs/a.md");
  });
  test.each(["/etc/passwd", "../x", "a/../../x", "a/../b", "C:\\x", "C:/x", "", ".", ".git/config", ".GIT/config", "a\0b"])(
    "refuses %p",
    (path) => {
      expect(() => normalizeRepoPath(path)).toThrow();
    },
  );
});

test("globs match dotfiles and nested paths", () => {
  const paths = [".github/workflows/ci.yml", "README.md", "docs/README.md", "src/a.ts"];
  expect(matchGlob("**/README.md", paths)).toEqual(["README.md", "docs/README.md"]);
  expect(matchGlob(".github/workflows/*.{yml,yaml}", paths)).toEqual([".github/workflows/ci.yml"]);
  expect(matchGlob("*", paths)).toEqual(["README.md"]);
  expect(() => matchGlob("../*", paths)).toThrow();
});

describe("DirectoryContent", () => {
  let root: string;
  let outside: string;

  beforeAll(async () => {
    const base = await mkdtemp(join(tmpdir(), "lr-content-"));
    root = join(base, "repo");
    outside = join(base, "outside");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(root, "b.txt"), "b");
    await writeFile(join(root, "a.txt"), "aa");
    await writeFile(join(root, "docs", "guide.md"), "# guide");
    await writeFile(join(root, ".hidden"), "h");
    await writeFile(join(root, ".git", "config"), "secret");
    await writeFile(join(outside, "secret.txt"), "top secret");
    await symlink(join(outside, "secret.txt"), join(root, "leak.txt"));
    await symlink(outside, join(root, "leakdir"));
    await symlink(join(root, "a.txt"), join(root, "inside-link.txt"));
    await writeFile(join(root, "big.bin"), "x".repeat(2048));
  });
  afterAll(async () => {
    await rm(join(root, ".."), { recursive: true, force: true });
  });

  test("lists files sorted, with sizes, without .git and without links that leave the root", async () => {
    const content = new DirectoryContent(root);
    expect(await content.list()).toEqual([
      { path: ".hidden", size: 1 },
      { path: "a.txt", size: 2 },
      { path: "b.txt", size: 1 },
      { path: "big.bin", size: 2048 },
      { path: "docs/guide.md", size: 7 },
      { path: "inside-link.txt", size: 2 },
    ]);
  });

  test("reads files inside the root, including through an inside link", async () => {
    const content = new DirectoryContent(root);
    expect(await content.read("docs/guide.md")).toBe("# guide");
    expect(await content.read("inside-link.txt")).toBe("aa");
  });

  test("cannot read through a symlink that leaves the root, nor .git", async () => {
    const content = new DirectoryContent(root);
    await expect(content.read("leak.txt")).rejects.toThrow(/File not found/);
    await expect(content.read("leakdir/secret.txt")).rejects.toThrow(/File not found/);
    await expect(content.read(".git/config")).rejects.toThrow(/File not found/);
    expect(await content.has(".git/config")).toBe(false);
  });

  test("the recipe-facing API refuses escaping paths before they reach the disk", async () => {
    const ctx = createCheckContext(
      { repo, params: {}, deps: {}, now: new Date(0).toISOString() },
      createHost({ content: new DirectoryContent(root), network: [], networkEnabled: false }),
      [],
      [],
    );
    await expect(ctx.files.read("../outside/secret.txt")).rejects.toThrow(/leaves the repository root/);
    await expect(ctx.files.read("/etc/hosts")).rejects.toThrow(/Absolute paths/);
    await expect(ctx.files.read(".git/config")).rejects.toThrow(/\.git/);
    expect(await ctx.files.exists("docs")).toBe(true);
    expect(await ctx.files.exists("docs/guide.md")).toBe(true);
    expect(await ctx.files.exists("nope")).toBe(false);
    expect(await ctx.files.exists("**/*.md")).toBe(true);
    expect(await ctx.files.glob(["*.txt", "docs/*"])).toEqual(["a.txt", "b.txt", "docs/guide.md", "inside-link.txt"]);
    expect((await ctx.files.list("docs")).map((entry) => entry.path)).toEqual(["docs/guide.md"]);
  });

  test("reads above the size limit fail clearly", async () => {
    const content = new DirectoryContent(root, { maxFileBytes: 1024 });
    await expect(content.read("big.bin")).rejects.toThrow(/above the 1024-byte read limit/);
    expect(await content.read("a.txt")).toBe("aa");
  });

  test("metadata is absent, not invented, outside a Git work tree", () => {
    const info = readLocalRepoInfo(root, { tier: "2" });
    expect(info.name).toBe("repo");
    expect(info.provider).toBe("local");
    expect(info.headSha).toBeUndefined();
    expect(info.defaultBranch).toBeUndefined();
    expect(info.attributes).toEqual({ tier: "2" });
  });
});

describe("DirectoryContent in a Git work tree", () => {
  let root: string;
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "lr-git-"));
    git("init", "-q", "-b", "trunk");
    await writeFile(join(root, ".gitignore"), "node_modules/\n*.log\n");
    await writeFile(join(root, "tracked.txt"), "t");
    await mkdir(join(root, "node_modules", "x"), { recursive: true });
    await writeFile(join(root, "node_modules", "x", "index.js"), "x");
    await writeFile(join(root, "debug.log"), "noise");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    await writeFile(join(root, "new-untracked.md"), "work in progress");
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test.skipIf(!Bun.which("git"))("sees tracked and new files, not ignored ones", async () => {
    const paths = (await new DirectoryContent(root).list()).map((entry) => entry.path);
    expect(paths).toEqual([".gitignore", "new-untracked.md", "tracked.txt"]);
  });

  test.skipIf(!Bun.which("git"))("walk mode sees everything except .git", async () => {
    const paths = (await new DirectoryContent(root, { enumerate: "walk" }).list()).map((entry) => entry.path);
    expect(paths).toContain("node_modules/x/index.js");
    expect(paths.some((path) => path.startsWith(".git/"))).toBe(false);
  });

  test.skipIf(!Bun.which("git"))("reads branch and commit from the checkout", () => {
    const info = readLocalRepoInfo(root);
    expect(info.defaultBranch).toBe("trunk");
    expect(info.headSha).toMatch(/^[0-9a-f]{40}$/);
  });
});

test("OverlayContent lays changes over a base without touching it", async () => {
  const base = new MemoryContent({ "a.txt": "a", "b.txt": "b" });
  const overlay = new OverlayContent(
    base,
    new Map<string, string | null>([
      ["a.txt", "A!"],
      ["b.txt", null],
      ["c/d.txt", "new"],
    ]),
  );
  expect((await overlay.list()).map((entry) => entry.path)).toEqual(["a.txt", "c/d.txt"]);
  expect(await overlay.read("a.txt")).toBe("A!");
  expect(await overlay.has("b.txt")).toBe(false);
  await expect(overlay.read("b.txt")).rejects.toThrow(/File not found/);
  expect(await base.read("a.txt")).toBe("a");
  expect((await base.list()).length).toBe(2);
});
