/**
 * What the builds pin, and what keeps the pins current. Actions are named by commit and base
 * images by digest; Dependabot moves both. The version of Bun is named in three places that
 * nothing moves together, so this is where a pull request that moves one of them is told.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => Bun.file(join(ROOT, path)).text();
const WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/release.yml"];

test("every action is named by a commit, with its version beside it", async () => {
  let seen = 0;
  for (const path of WORKFLOWS) {
    for (const line of (await read(path)).split("\n")) {
      const used = /^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/.exec(line);
      if (!used) continue;
      seen++;
      expect(`${path}: ${used[1]}${used[2]}`).toMatch(/: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  }
  expect(seen).toBeGreaterThan(10);
});

test("every base image is named by a digest", async () => {
  const from = (await read("Dockerfile")).split("\n").filter((line) => /^FROM\s/.test(line));
  expect(from.length).toBe(2);
  for (const line of from) expect(line).toMatch(/\s[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}(\s|$)/);
});

test("Dependabot is told of both: the actions and the Dockerfile", async () => {
  const config = Bun.YAML.parse(await read(".github/dependabot.yml")) as {
    version: number;
    updates: Array<{ "package-ecosystem": string; directory: string; schedule: { interval: string } }>;
  };
  expect(config.version).toBe(2);
  expect(config.updates.map((update) => [update["package-ecosystem"], update.directory, update.schedule.interval])).toEqual([
    ["github-actions", "/", "weekly"],
    ["docker", "/", "weekly"],
  ]);
});

test("Bun is at one version wherever it is named", async () => {
  const named: Record<string, string | undefined> = {
    "Dockerfile (FROM oven/bun:…)": /^FROM .*\boven\/bun:(\d+\.\d+\.\d+)@/m.exec(await read("Dockerfile"))?.[1],
    ".github/workflows/ci.yml (BUN_VERSION)": /^\s*BUN_VERSION:\s*"(\d+\.\d+\.\d+)"/m.exec(await read(WORKFLOWS[0] as string))?.[1],
  };
  // A workflow names it once, in its environment, or wherever it sets Bun up.
  for (const path of WORKFLOWS) {
    const text = await read(path);
    let count = 0;
    for (const match of text.matchAll(/^\s*bun-version:\s*(.+)$/gm)) {
      const value = (match[1] as string).trim();
      if (value === "${{ env.BUN_VERSION }}") continue;
      named[`${path} (bun-version, ${++count})`] = /^"(\d+\.\d+\.\d+)"$/.exec(value)?.[1];
    }
  }
  expect(Object.keys(named).length).toBeGreaterThanOrEqual(3);
  for (const [where, version] of Object.entries(named)) expect(version, where).toBeDefined();
  // When this fails, one of them moved alone: move the others to the same version.
  expect(new Set(Object.values(named)).size, JSON.stringify(named, null, 2)).toBe(1);
});
