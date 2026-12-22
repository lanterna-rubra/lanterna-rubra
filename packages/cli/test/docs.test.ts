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
 * - In the guide to policies, the files shown are a set of policies and exemptions that is valid
 *   against the recipes a new control repo starts with, resolves for a repository the way the guide's table says, and
 *   every worked score is the score the engine computes for the rows of its table.
 * - In the server's guides, every `yaml` block is `lanterna-rubra.yml` or a part of it, and must
 *   be accepted by the configuration schema; the sample that shows the defaults must show the
 *   defaults.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { formatScore, packageNamespace, type RepoInfo, resolvePolicies, type ScoredResult, scoreRepository } from "@lanterna-rubra/core";
import { compileRecipe, loadGovernance, parseConfiguration } from "@lanterna-rubra/declarative";

import { STARTER_PACKAGES } from "../src/scaffold.ts";
import {
  controlRepoWithStarterPackages,
  controlRepoWithTestRecipes,
  COUNTERPARTS,
  libraryStandIns,
  lr,
  sinceNamespaces,
  tempDir,
  write,
} from "./helpers.ts";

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
      // As after `lr init` and `bun install`: the packages a control repo starts with are there.
      const root = controlRepoWithStarterPackages(Object.fromEntries(files.map((block) => [block.title as string, block.code])));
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
        // Every recipe of the catalog, the packages' included: those that read settings are
        // evaluated on what context.yml supplies, and none is skipped.
        const run = await lr(["run", "--repo", repo, "--format", "json", "--all-recipes", ...args], root);
        expect(run.code).not.toBe(3);
        const status = Object.fromEntries(
          run.json().results.map((result: { recipeId: string; status: string }) => [result.recipeId, result.status]),
        );
        expect(status).toMatchObject({ "readme-has-sections": "pass", "settings.default-branch-protected": "pass" });
        expect(run.json().skipped).toEqual([]);
      }
    });

    test("JSON samples parse, and documented output has the keys the commands emit", async () => {
      const samples = all.filter((block) => block.lang === "json").map((block) => JSON.parse(block.code));
      const documented = (command: string) => samples.find((sample) => sample.command === command);
      if (!documented("run")) return;

      // With the tests' package of recipes: some of its recipes need what a checkout lacks,
      // so the output has skipped recipes to compare with the documented ones.
      const root = controlRepoWithTestRecipes(
        {
          "recipes/a.yml": `${HEADER}  check:\n    fileExists: A\n  fix:\n    createFile: { path: A, content: a }\n`.replace(
            "id: sample",
            "id: a",
          ),
        },
        ["a"],
      );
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
        // The values of the Helm chart are not the control repo's configuration: the chart's
        // own tests render the chart with that sample (scripts/chart.test.ts).
        if (block.code.startsWith("# values.yaml")) continue;
        // Nor is a kustomization of the Kubernetes files: those tests build it too.
        if (block.code.startsWith("# kustomization.yaml")) continue;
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
    // The ones that have no default of their own are shown commented out, with what holds without them.
    const unset = ["isolation", "apiUrl", "pacePerMinute", "requestsPerMinute", "requestsPerHour"];
    const access = ["organizationMembers", "users", "idleMinutes", "maxHours", "badges"];
    for (const key of [...mentioned(actual), ...unset, ...access]) expect(sample?.code, key).toContain(`${key}:`);
  });

  test("every environment variable the server reads is documented, and no other", async () => {
    const source = await Bun.file(resolve(import.meta.dir, "../../server/src/settings.ts")).text();
    // Its own, and the ones it reads under the names OpenTelemetry gave them.
    const read = new Set(
      [...source.matchAll(/["`]((?:LR|OTEL)_[A-Z_]+)["`$]/g)].map((match) => (match[1] as string).replace(/_FILE$/, "")),
    );
    const reference = readFileSync(join(DOCS, "configuration.md"), "utf8");
    const documented = new Set([...reference.matchAll(/^\| `((?:LR|OTEL)_[A-Z_]+)`/gm)].map((match) => match[1] as string));
    expect([...documented].sort()).toEqual([...read].sort());
    expect([...read].filter((name) => name.startsWith("OTEL_")).length).toBe(4);
  });
});

describe("docs/policies.md", () => {
  const markdown = readFileSync(join(DOCS, "policies.md"), "utf8");
  const all = blocks(markdown);
  // The day the guide was written on: its exemptions have dates, and the test must not age.
  const TODAY = "2027-01-15";
  const load = () => {
    const root = tempDir("lr-policies-");
    write(root, Object.fromEntries(all.filter((block) => block.title !== undefined).map((block) => [block.title as string, block.code])));
    return loadGovernance(root, { recipes: libraryStandIns, maxExemptionDays: 180, today: TODAY });
  };

  test("every yaml sample is a policy or an exemption file", () => {
    const others = all.filter((block) => ["yaml", "yml", "ts"].includes(block.lang) && !/^(policies|exemptions)\//.test(block.title ?? ""));
    expect(others.map((block) => `line ${block.line}`)).toEqual([]);
  });

  test("the files it shows are valid against the recipes a new control repo starts with", async () => {
    const governance = await load();
    expect(governance.issues).toEqual([]);
    expect(governance.policies.map((policy) => policy.name).sort()).toEqual(["baseline", "services"]);
    expect(governance.exemptions.length).toBe(2);
  });

  test("a service resolves the way the table says", async () => {
    const { policies } = await load();
    const repo = (topics: string[]): RepoInfo =>
      ({
        provider: "github",
        name: "billing-api",
        fullName: "acme/billing-api",
        defaultBranch: "main",
        visibility: "private",
        topics,
        languages: [],
        attributes: {},
      }) as unknown as RepoInfo;
    const service = resolvePolicies(policies, repo(["service"]), libraryStandIns);
    const row = (id: string) => {
      const applied = service.applied.get(id);
      return [applied?.policy, applied?.enforcement, applied?.weight, applied?.params];
    };
    expect(service.matched).toEqual(["baseline", "services"]);
    for (const id of [
      "docs.readme-exists",
      "contents.gitignore-exists",
      "contents.ci-pipeline-exists",
      "ownership.codeowners-exists",
      "ownership.codeowners-syntax-valid",
    ])
      expect(row(id)).toEqual(["baseline", "enforced", undefined, undefined]);
    expect(row("docs.security-policy-exists")).toEqual(["services", "enforced", 10, undefined]);
    expect(row("docs.license-exists")).toEqual(["services", "advisory", undefined, undefined]);
    expect(row("contents.no-large-files")).toEqual(["services", "enforced", undefined, { maxSizeMb: 1 }]);

    const other = resolvePolicies(policies, repo(["library"]), libraryStandIns);
    expect(other.matched).toEqual(["baseline"]);
    expect(other.applied.size).toBe(7);
    expect([...other.applied.values()].every((applied) => applied.enforcement === "enforced" && applied.params === undefined)).toBe(true);
    expect(other.applied.has("docs.security-policy-exists")).toBe(false);
    // The exclusion wins over the attributes.
    const sandbox = { ...repo(["service"]), name: "sandbox-1", fullName: "acme/sandbox-1" } as RepoInfo;
    expect(resolvePolicies(policies, sandbox, libraryStandIns).matched).toEqual(["baseline"]);
  });

  test("every worked score is what the engine computes for its table", () => {
    const examples = [...markdown.matchAll(/<!-- score-example: ([\d.]+) ([A-F]) -->\n((?:\|.*\n)+)/g)];
    expect(examples.length).toBeGreaterThan(0);
    for (const [, score, grade, table] of examples) {
      const rows = (table as string)
        .trimEnd()
        .split("\n")
        .slice(2)
        .map((line) => line.split("|").map((cell) => cell.trim()));
      const results: ScoredResult[] = [];
      let passed = 0;
      let failed = 0;
      for (const [, recipe, severity, enforcement, weight, status, passedCell, failedCell] of rows) {
        // The severity the guide gives a recipe is the one the recipe has.
        const id = (recipe as string).replaceAll("`", "");
        expect(`${id}: ${libraryStandIns.find((candidate) => candidate.id === id)?.severity}`).toBe(`${id}: ${severity}`);
        const result = { status, enforcement, severity } as ScoredResult;
        if (weight) result.weight = Number(weight);
        results.push(result);
        passed += Number(passedCell) || 0;
        failed += Number(failedCell) || 0;
      }
      const computed = scoreRepository(results);
      expect([formatScore(computed.score), computed.grade]).toEqual([score as string, grade as string]);
      // The two columns that show the arithmetic add up to what the engine counted.
      expect([computed.passedWeight, computed.failedWeight]).toEqual([passed, failed]);
      expect(markdown).toContain(`100 × ${passed} ÷ (${passed} + ${failed}) = **${score}**, grade **${grade}**`);
    }
  });
});

describe("docs/upgrading.md", () => {
  test("the table of 0.5 names every recipe the product carried, and each is a recipe lr init starts with", () => {
    const rows = [
      ...readFileSync(join(DOCS, "upgrading.md"), "utf8").matchAll(
        /^\s*\| `([a-z-]+)` \| `([a-z-]+)` \| `(@lanterna-rubra\/recipes-[a-z]+)` \|$/gm,
      ),
    ];
    expect(Object.fromEntries(rows.map(([, before, now]) => [before, now]))).toEqual({ ...COUNTERPARTS });
    // Each id of the table is, without the subject it began with in 0.5, a recipe of the package
    // the table gives it, as a new control repo names it.
    for (const [, , now, name] of rows) {
      const { namespace, id } = sinceNamespaces(now as string);
      expect([now, packageNamespace(name as string), STARTER_PACKAGES[name as string]?.recipes.includes(id)]).toEqual([
        now,
        namespace,
        true,
      ]);
    }
    expect(rows.length).toBe(Object.values(STARTER_PACKAGES).flatMap((item) => item.recipes).length);
  });
});
