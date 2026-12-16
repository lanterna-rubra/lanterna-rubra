/**
 * Every code sample in the documentation is extracted and executed (task G2).
 *
 * - A `ts`, `yaml` or `handlebars` block with `title="<path>"` is a file of a control repo. All
 *   such blocks of one document are written out together; the result must pass `lr validate`,
 *   and its tests must pass `lr test`.
 * - A `yaml check` / `yaml fix` block is a fragment; it must compile inside a recipe.
 * - A `json` block must parse, and where it documents `lr` output its keys must be the keys the
 *   command really emits.
 * - A `ts` or `yaml` block that is none of these fails the test: samples nobody runs go stale.
 * - In the server's guides, every `yaml` block is `lanterna-rubra.yml` or a part of it, and must
 *   be accepted by the configuration schema; the sample that shows the defaults must show the
 *   defaults.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { compileRecipe, parseConfiguration } from "@lanterna-rubra/declarative";

import { controlRepo, lr, tempDir, write } from "./helpers.ts";

const DOCS = resolve(import.meta.dir, "../../../docs");

interface Block {
  lang: string;
  info: string;
  title?: string;
  code: string;
  line: number;
}

function blocks(markdown: string): Block[] {
  const out: Block[] = [];
  const pattern = /^```([\w-]+)([^\n]*)\n([\s\S]*?)^```\s*$/gm;
  for (const match of markdown.matchAll(pattern)) {
    const info = (match[2] ?? "").trim();
    out.push({
      lang: match[1] as string,
      info,
      title: /title="([^"]+)"/.exec(info)?.[1],
      code: match[3] as string,
      line: markdown.slice(0, match.index).split("\n").length,
    });
  }
  return out;
}

const indent = (text: string, spaces: number) =>
  text
    .split("\n")
    .map((line) => (line ? " ".repeat(spaces) + line : line))
    .join("\n");

const HEADER =
  "apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata: { id: sample, version: 1.0.0, title: Sample, severity: low }\nspec:\n";

const keys = (value: unknown) => Object.keys(value as object).sort();

for (const name of ["getting-started.md", "reference.md"]) {
  describe(`docs/${name}`, () => {
    const all = blocks(readFileSync(join(DOCS, name), "utf8"));
    const files = all.filter((block) => block.title !== undefined);

    test("every ts and yaml sample is one this test can run", () => {
      const unverified = all
        .filter((block) => ["ts", "typescript", "yaml", "yml"].includes(block.lang))
        .filter((block) => block.title === undefined && !/^(check|fix)$/.test(block.info))
        .map((block) => `line ${block.line}`);
      expect(unverified).toEqual([]);
      expect(files.length).toBeGreaterThan(0);
    });

    test("check and fix fragments compile", () => {
      for (const block of all.filter((candidate) => candidate.lang === "yaml" && /^(check|fix)$/.test(candidate.info))) {
        const body =
          block.info === "check"
            ? `  check:\n${indent(block.code, 4)}`
            : `  check:\n    fileExists: SAMPLE\n  fix:\n${indent(block.code, 4)}`;
        expect(() => compileRecipe(HEADER + body, `${name}:${block.line}`)).not.toThrow();
      }
    });

    test("the files it shows form a control repo that validates, and whose tests pass", async () => {
      const root = controlRepo(Object.fromEntries(files.map((block) => [block.title as string, block.code])));
      const validate = await lr(["validate"], root);
      expect(validate.stderr).toBe("");
      expect(validate.code).toBe(0);

      const tests = await lr(["test"], root);
      expect(tests.stderr).toContain(" 0 fail");
      expect(tests.code).toBe(0);

      // Data files shown in the guide are accepted by the options they are shown with.
      const dataFiles = files.filter((block) => block.title === "params.yml" || block.title === "context.yml");
      if (dataFiles.length > 0) {
        const repo = tempDir("lr-repo-");
        write(repo, { "README.md": "# svc\n\n## Runbook\n\n## On-call\n", ".github/CODEOWNERS": "* @alice @acme/platform\n" });
        const args = dataFiles.flatMap((block) => [
          block.title === "params.yml" ? "--params" : "--context",
          join(root, block.title as string),
        ]);
        const run = await lr(["run", "--repo", repo, "--format", "json", ...args], root);
        expect(run.code).not.toBe(3);
        const status = Object.fromEntries(
          run.json().results.map((result: { recipeId: string; status: string }) => [result.recipeId, result.status]),
        );
        expect(status).toMatchObject({ "readme-has-sections": "pass", "codeowners-members-valid": "pass" });
        expect(run.json().skipped).toEqual([]);
      }
    });

    test("JSON samples parse, and documented output has the keys the commands emit", async () => {
      const samples = all.filter((block) => block.lang === "json").map((block) => JSON.parse(block.code));
      const documented = (command: string) => samples.find((sample) => sample.command === command);
      if (!documented("run")) return;

      const root = controlRepo({
        "recipes/a.yml": `${HEADER}  check:\n    fileExists: A\n  fix:\n    createFile: { path: A, content: a }\n`.replace(
          "id: sample",
          "id: a",
        ),
      });
      const repo = tempDir("lr-repo-");
      write(repo, { "README.md": "# r" });
      Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: repo });
      Bun.spawnSync(["git", "add", "."], { cwd: repo });
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
        { cwd: repo },
      );

      const run = (await lr(["run", "--repo", repo, "--format", "json"], root)).json();
      expect(keys(documented("run"))).toEqual(keys(run));
      expect(keys(documented("run").repository)).toEqual(keys(run.repository));
      expect(keys(documented("run").results[0])).toEqual(keys(run.results[0]));
      expect(keys(documented("run").skipped[0])).toEqual(keys(run.skipped[0]));
      expect(keys(documented("run").summary)).toEqual(keys(run.summary));

      const fix = (await lr(["fix", "--repo", repo, "--recipe", "a", "--format", "json"], root)).json();
      expect(keys(documented("fix"))).toEqual(keys(fix));
      expect(keys(documented("fix").changes[0])).toEqual(keys(fix.changes[0]));

      const validate = (await lr(["validate", "--format", "json"], root)).json();
      expect(keys(documented("validate"))).toEqual(keys(validate));
      expect(keys(documented("validate").recipes[0])).toEqual(keys(validate.recipes[0]));
    });
  });
}

describe("the server's guides", () => {
  const GUIDES = ["installation.md", "github-app.md", "configuration.md", "operations.md", "api.md"];
  const PREAMBLE = "apiVersion: lanterna-rubra/v1\nkind: Config\n";

  test("every configuration sample is accepted by the schema", () => {
    let samples = 0;
    for (const name of GUIDES) {
      for (const block of blocks(readFileSync(join(DOCS, name), "utf8"))) {
        if (!["yaml", "yml"].includes(block.lang)) continue;
        samples++;
        const text = block.code.includes("apiVersion:") ? block.code : PREAMBLE + block.code;
        expect(() => parseConfiguration(text), `${name} line ${block.line}`).not.toThrow();
      }
    }
    expect(samples).toBeGreaterThanOrEqual(3);
  });

  test("the defaults shown in the configuration reference are the defaults", () => {
    const sample = blocks(readFileSync(join(DOCS, "configuration.md"), "utf8")).find((block) => block.code.includes("fullRunEveryDays"));
    const shown = parseConfiguration(sample?.code ?? "");
    const actual = parseConfiguration(PREAMBLE);
    expect<unknown>({ ...shown, connections: [] }).toEqual(actual);
    // Every option of the schema appears in the sample, commented out or not.
    const mentioned = (value: object, path: string[] = []): string[] =>
      Object.entries(value).flatMap(([key, child]) =>
        typeof child === "object" && child !== null && !Array.isArray(child) ? mentioned(child, [...path, key]) : [key],
      );
    for (const key of [...mentioned(actual), "isolation", "apiUrl"]) expect(sample?.code, key).toContain(`${key}:`);
  });

  test("every environment variable the server reads is documented, and no other", async () => {
    const source = await Bun.file(resolve(import.meta.dir, "../../server/src/settings.ts")).text();
    const read = new Set([...source.matchAll(/["`](LR_[A-Z_]+)["`$]/g)].map((match) => (match[1] as string).replace(/_FILE$/, "")));
    const reference = readFileSync(join(DOCS, "configuration.md"), "utf8");
    const documented = new Set([...reference.matchAll(/^\| `(LR_[A-Z_]+)`/gm)].map((match) => match[1] as string));
    expect([...documented].sort()).toEqual([...read].sort());
  });
});
