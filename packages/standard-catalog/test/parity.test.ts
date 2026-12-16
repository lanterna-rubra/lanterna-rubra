/**
 * Declarative / code parity (M0 exit condition X5).
 *
 * Each recipe below exists twice — as a YAML document and as TypeScript written against the SDK —
 * and both are run through the same engine on the same repository states. The outcomes and the
 * change sets must be identical: after loading, the engine cannot tell the two kinds apart.
 */
import { describe, expect, test } from "bun:test";

import {
  evaluateRepository,
  generateFix,
  mapTemplates,
  MemoryContent,
  type Recipe,
  type RepoInfo,
  type RepositoryReport,
} from "@lanterna-rubra/core";
import { compileRecipe } from "@lanterna-rubra/declarative";
import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";

import readmeYaml from "../recipes/readme-exists.yml" with { type: "text" };
import { standardTemplates } from "../src/index.ts";

const README_CANDIDATES = ["README.md", "README.rst", "README.adoc", "README.txt", "README"];

const readmeCode = defineRecipe({
  id: "readme-exists",
  version: "1.0.0",
  title: "Repository has a README",
  description: "A README at the repository root tells a newcomer what the repository is for, how to run it and who to ask.",
  severity: "medium",
  category: "documentation",
  async check(ctx) {
    for (const candidate of README_CANDIDATES) if (await ctx.files.exists(candidate)) return pass();
    return fail({
      message: "No README found at the repository root. Add a README.md that says what this repository is for.",
      evidence: README_CANDIDATES.map((path) => ({ path, detail: "not found" })),
    });
  },
  async fix(ctx) {
    ctx.changes.write("README.md", await ctx.templates.render("readme.md.hbs", { repo: ctx.repo, params: ctx.params }));
    return {
      title: "Add a README",
      body:
        "This repository has no README.\n\n" +
        "This pull request adds a starter `README.md`. Please replace the placeholders before\n" +
        "merging: what the repository is for, how to run it, and who owns it.",
    };
  },
});

const licenseYaml = `
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: package-declares-license
  version: 2.1.0
  title: package.json declares a license
  description: Packages state their license.
  severity: low
  category: legal
  tags: [node]
  docsUrl: https://example.com/standards/license
spec:
  appliesTo:
    fileExists: package.json
    attributes: { language: [typescript, javascript] }
  params:
    license: { type: string, default: UNLICENSED }
  check:
    jsonPath: { file: package.json, path: license, exists: true }
  fix:
    title: Declare a license
    body: Sets the license field.
    setJsonPath: { file: package.json, path: license, value: "{{params.license}}" }
`;

const licenseCode = defineRecipe({
  id: "package-declares-license",
  version: "2.1.0",
  title: "package.json declares a license",
  description: "Packages state their license.",
  severity: "low",
  category: "legal",
  tags: ["node"],
  docsUrl: "https://example.com/standards/license",
  appliesTo: { fileExists: "package.json", attributes: { language: ["typescript", "javascript"] } },
  params: z.object({ license: z.string().default("UNLICENSED") }),
  async check(ctx) {
    let pkg: { license?: unknown };
    try {
      pkg = await ctx.files.readJson("package.json");
    } catch (error) {
      const reason = (error as Error).message;
      return fail({
        message: `package.json is not valid JSON: ${reason}`,
        evidence: [{ path: "package.json", detail: `not valid JSON: ${reason}` }],
      });
    }
    if (pkg.license !== undefined) return pass();
    return fail({ message: "package.json: license is missing", evidence: [{ path: "package.json", detail: "license is missing" }] });
  },
  async fix(ctx) {
    // Insert the key the way a careful person would: after the last one, same indentation.
    const text = await ctx.files.read("package.json");
    const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
    ctx.changes.write("package.json", text.replace(/\n\}\s*$/, `,\n${indent}"license": ${JSON.stringify(ctx.params.license)}\n}\n`));
    return { title: "Declare a license", body: "Sets the license field." };
  },
});

const envYaml = `
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: gitignore-ignores-env
  version: 1.0.0
  title: .gitignore ignores .env files
  severity: high
spec:
  dependsOn: [gitignore-present]
  check:
    allOf:
      - fileMatches: { path: .gitignore, pattern: '^\\.env$' }
      - fileAbsent: .env
  fix:
    steps:
      - appendLine: { file: .gitignore, line: .env }
      - deleteFile: { path: .env }
`;

const envCode = defineRecipe({
  id: "gitignore-ignores-env",
  version: "1.0.0",
  title: ".gitignore ignores .env files",
  description: ".gitignore ignores .env files",
  severity: "high",
  dependsOn: ["gitignore-present"],
  async check(ctx) {
    const problems: string[] = [];
    const evidence: Array<{ path: string; detail: string }> = [];
    if (!/^\.env$/m.test(await ctx.files.read(".gitignore"))) {
      problems.push(".gitignore does not match /^\\.env$/");
      evidence.push({ path: ".gitignore", detail: "no match for /^\\.env$/" });
    }
    if (await ctx.files.exists(".env")) {
      problems.push("Must not exist: .env");
      evidence.push({ path: ".env", detail: "must not exist" });
    }
    return problems.length === 0 ? pass() : fail({ message: problems.join("; "), evidence });
  },
  async fix(ctx, result) {
    const text = await ctx.files.read(".gitignore");
    if (!/^\.env$/m.test(text)) ctx.changes.write(".gitignore", `${text}${text.endsWith("\n") ? "" : "\n"}.env\n`);
    if (await ctx.files.exists(".env")) ctx.changes.delete(".env");
    return { title: "Fix: .gitignore ignores .env files", body: `.gitignore ignores .env files\n\n${result.message}` };
  },
});

// The dependency of the third recipe; the same object on both sides.
const gitignorePresent = compileRecipe(
  "apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata: { id: gitignore-present, version: 1.0.0, title: Has a .gitignore, severity: low }\nspec:\n  check:\n    fileExists: .gitignore\n",
);

interface Case {
  name: string;
  files: Record<string, string>;
  expect: string;
  attributes?: RepoInfo["attributes"];
  params?: Record<string, unknown>;
}

const PAIRS: Array<{ id: string; yaml: Recipe; code: Recipe; companions?: Recipe[]; cases: Case[] }> = [
  {
    id: "readme-exists",
    yaml: compileRecipe(readmeYaml),
    code: readmeCode,
    cases: [
      { name: "present", files: { "README.md": "# x" }, expect: "pass" },
      { name: "another format", files: { README: "x" }, expect: "pass" },
      { name: "missing", files: { "src/main.go": "package main" }, expect: "fail" },
    ],
  },
  {
    id: "package-declares-license",
    yaml: compileRecipe(licenseYaml),
    code: licenseCode,
    cases: [
      {
        name: "declared",
        files: { "package.json": '{\n  "name": "a",\n  "license": "MIT"\n}\n' },
        expect: "pass",
        attributes: { language: "typescript" },
      },
      { name: "missing", files: { "package.json": '{\n  "name": "a"\n}\n' }, expect: "fail", attributes: { language: "javascript" } },
      {
        name: "missing, tab-indented, other license",
        files: { "package.json": '{\n\t"name": "a",\n\t"private": true\n}\n' },
        expect: "fail",
        attributes: { language: "typescript" },
        params: { license: "Apache-2.0" },
      },
      { name: "no package.json", files: { "go.mod": "module x" }, expect: "not_applicable", attributes: { language: "typescript" } },
      { name: "another language", files: { "package.json": "{}" }, expect: "not_applicable", attributes: { language: "go" } },
      {
        name: "invalid parameter",
        files: { "package.json": "{}" },
        expect: "error",
        attributes: { language: "typescript" },
        params: { license: 7 },
      },
    ],
  },
  {
    id: "gitignore-ignores-env",
    yaml: compileRecipe(envYaml),
    code: envCode,
    companions: [gitignorePresent],
    cases: [
      { name: "ignored", files: { ".gitignore": "node_modules/\n.env\n" }, expect: "pass" },
      { name: "not ignored", files: { ".gitignore": "node_modules/" }, expect: "fail" },
      { name: "not ignored and committed", files: { ".gitignore": "dist/\n", ".env": "SECRET=1\n" }, expect: "fail" },
      { name: "ignored but committed", files: { ".gitignore": ".env\n", ".env": "SECRET=1\n" }, expect: "fail" },
      { name: "no .gitignore", files: { "README.md": "x" }, expect: "blocked" },
    ],
  },
];

for (const pair of PAIRS) {
  describe(`parity: ${pair.id}`, () => {
    test("the two definitions have the same manifest", () => {
      const manifest = ({ check, fix, appliesTo, params, ...rest }: Recipe) => ({
        ...rest,
        hasFix: fix !== undefined,
        hasParams: params !== undefined,
      });
      expect(manifest(pair.yaml)).toEqual(manifest(pair.code));
    });

    for (const testCase of pair.cases) {
      test(`${testCase.name} → ${testCase.expect}`, async () => {
        const options = (recipe: Recipe) => ({
          recipes: [recipe, ...(pair.companions ?? [])],
          content: new MemoryContent(testCase.files),
          repo: {
            name: "svc",
            fullName: "acme/svc",
            provider: "local" as const,
            topics: [],
            languages: [],
            attributes: testCase.attributes ?? {},
          },
          params: testCase.params ? { [pair.id]: testCase.params } : undefined,
          templates: mapTemplates({ ...standardTemplates }),
          transport: "loopback" as const,
          now: new Date("2026-01-01T00:00:00Z"),
        });
        // Timing aside, one thing legitimately differs: how a rejected parameter value is worded,
        // which belongs to the schema (Zod in code, the declarative compiler's own in YAML).
        const timeless = (report: RepositoryReport) => ({
          ...report,
          outcomes: report.outcomes.map((outcome) => ({
            ...outcome,
            durationMs: 0,
            error: outcome.error?.kind === "invalid_params" ? { kind: outcome.error.kind } : outcome.error,
          })),
        });

        const fromYaml = timeless(await evaluateRepository(options(pair.yaml)));
        const fromCode = timeless(await evaluateRepository(options(pair.code)));
        expect(fromYaml.outcomes.find((outcome) => outcome.recipeId === pair.id)?.status).toBe(testCase.expect as never);
        expect(fromCode).toEqual(fromYaml);

        const fixYaml = await generateFix({ ...options(pair.yaml), recipeId: pair.id });
        const fixCode = await generateFix({ ...options(pair.code), recipeId: pair.id });
        expect(fixCode.status).toBe(fixYaml.status);
        if (testCase.expect === "fail") expect(fixYaml.status).toBe("fixed");
        if (fixYaml.status === "fixed" && fixCode.status === "fixed") {
          expect({ title: fixCode.title, body: fixCode.body, changes: [...fixCode.changes] }).toEqual({
            title: fixYaml.title,
            body: fixYaml.body,
            changes: [...fixYaml.changes],
          });
        }
      });
    }
  });
}
