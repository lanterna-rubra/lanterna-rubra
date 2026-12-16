/** The built UI: what the server will carry and a browser will load. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildUi, type UiBuild } from "../build.ts";
import { readBuiltUi } from "../embed.ts";

let outdir: string;
let built: UiBuild;

beforeAll(async () => {
  outdir = await mkdtemp(join(tmpdir(), "lr-ui-build-"));
  built = await buildUi({ outdir });
}, 60_000);
afterAll(async () => {
  await rm(outdir, { recursive: true, force: true });
});

const assets = () => ({
  stylesheet: built.files.find((file) => file.path.endsWith(".css"))?.path ?? "",
  script: built.files.find((file) => file.path.endsWith(".js"))?.path ?? "",
});

test("the build is one page, one script and one stylesheet, the last two named by their content", async () => {
  expect(built.files.map((file) => file.path.replace(/-[a-z0-9]{8}\./, "-<hash>.")).sort()).toEqual([
    "assets/index-<hash>.css",
    "assets/index-<hash>.js",
    "index.html",
  ]);
  const page = await Bun.file(join(outdir, "index.html")).text();
  const { stylesheet, script } = assets();
  // Named from the root: the same page is served at every address of the UI.
  expect(page).toContain(`href="/${stylesheet}"`);
  expect(page).toContain(`src="/${script}"`);
  // The same sources build the same names: a browser keeps what has not changed.
  const again = await mkdtemp(join(tmpdir(), "lr-ui-build-"));
  try {
    expect((await buildUi({ outdir: again })).files.map((file) => file.path)).toEqual(built.files.map((file) => file.path));
  } finally {
    await rm(again, { recursive: true, force: true });
  }
});

test("UI11: the page asks nothing of any other host, and carries no script or style of its own", async () => {
  const page = await Bun.file(join(outdir, "index.html")).text();
  const loaded = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1] as string);
  expect(loaded.filter((address) => !address.startsWith("/assets/") && !address.startsWith("data:"))).toEqual([]);
  // The policy the page is served under allows neither; a build that needed one would show nothing.
  expect(page).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  expect(page).not.toMatch(/<style|\sstyle=/);
  const stylesheet = await Bun.file(join(outdir, assets().stylesheet)).text();
  expect(stylesheet).not.toMatch(/@import/);
  // The only addresses in it are small pictures written into the stylesheet itself.
  const addresses = [...stylesheet.matchAll(/url\(\s*["']?([^"')]{0,24})/g)].map((match) => match[1] as string);
  expect(addresses.filter((address) => !address.startsWith("data:image/svg+xml,"))).toEqual([]);
  const script = await Bun.file(join(outdir, assets().script)).text();
  // No address of another host, apart from the names of XML vocabularies, which are not fetched.
  const hosts = new Set([...script.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((match) => match[1]));
  expect([...hosts].filter((host) => host !== "www.w3.org")).toEqual([]);
  expect(script).not.toMatch(/\beval\(|new Function\(/);
});

test("V8: what a browser downloads stays small", () => {
  const size = (suffix: string) => built.files.find((file) => file.path.endsWith(suffix))?.gzipBytes ?? Infinity;
  // Compressed, as it travels. The budget is a tripwire, not a target: raise it knowingly.
  expect(size(".js")).toBeLessThan(70 * 1024);
  expect(size(".css")).toBeLessThan(8 * 1024);
  expect(size(".html")).toBeLessThan(2 * 1024);
});

test("the server's copy is the build, file for file; without a build there is none", async () => {
  const files = readBuiltUi(outdir);
  expect(Object.keys(files).sort()).toEqual(built.files.map((file) => file.path).sort());
  expect(files["index.html"]).toBe(await Bun.file(join(outdir, "index.html")).text());
  expect(readBuiltUi(join(outdir, "missing"))).toEqual({});
});
