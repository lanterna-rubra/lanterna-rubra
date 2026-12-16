import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  compileRecipe,
  configurationJsonSchema,
  DeclarativeError,
  exemptionJsonSchema,
  policyJsonSchema,
  recipeJsonSchema,
} from "../src/index.ts";
import { checkDoc, doc } from "./helpers.ts";

function issuesOf(text: string) {
  try {
    compileRecipe(text, "recipes/sample.yml");
  } catch (error) {
    if (error instanceof DeclarativeError) return error.issues.map((issue) => `${issue.line}|${issue.path}|${issue.message}`);
    throw error;
  }
  throw new Error("expected the document to be rejected");
}

describe("validation errors carry file, YAML path and line", () => {
  test("the spec's own example compiles", () => {
    const recipe = compileRecipe(`apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: readme-exists
  version: 1.0.0
  title: Repository has a README
  severity: medium
  category: documentation
spec:
  check:
    anyOf:
      - fileExists: README.md
      - fileExists: README.rst
  failureMessage: No README found at the repository root.
  fix:
    createFile:
      path: README.md
      template: templates/readme.md.hbs
`);
    expect(recipe).toMatchObject({
      id: "readme-exists",
      severity: "medium",
      category: "documentation",
      description: "Repository has a README",
      inputs: ["content"],
    });
    expect(typeof recipe.fix).toBe("function");
  });

  test("unknown and missing fields", () => {
    const text = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: sample
  version: 1.0.0
  title: Sample
  severity: urgent
  owner: me
spec:
  check:
    fileExist: README.md
`;
    expect(issuesOf(text)).toEqual([
      '7|metadata.severity|expected one of "critical"|"high"|"medium"|"low"',
      "8|metadata.owner|unknown field",
      "11|spec.check.fileExist|unknown field",
      "11|spec.check|needs exactly one check: fileExists, fileAbsent, fileMatches, fileNotMatches, jsonPath, yamlPath, tomlPath, setting, allOf, anyOf, not",
    ]);
  });

  test("wrong apiVersion, kind and id", () => {
    const text =
      "apiVersion: v2\nkind: Policy\nmetadata:\n  id: Bad_Id\n  version: 1.0.0\n  title: t\n  severity: low\nspec:\n  check:\n    fileExists: a\n";
    expect(issuesOf(text)).toEqual([
      '1|apiVersion|expected "lanterna-rubra/v1"',
      '2|kind|expected "Recipe"',
      "4|metadata.id|must be kebab-case: lowercase letters, digits and dashes",
    ]);
  });

  test("a check with two primitives, deep inside combinators", () => {
    const text = checkDoc("anyOf:\n  - fileExists: a\n  - allOf:\n      - fileExists: b\n        fileAbsent: c");
    expect(issuesOf(text)).toEqual([
      "13|spec.check.anyOf[1].allOf[0]|has 2 checks (fileExists, fileAbsent); use allOf or anyOf to combine them",
    ]);
  });

  test("path assertions need an operator; regexes and paths must parse", () => {
    const text = checkDoc(
      "allOf:\n  - jsonPath: { file: a.json, path: x }\n  - fileMatches: { path: a, pattern: '(' }\n  - yamlPath: { file: a.yml, path: 'a[x]', exists: true }\n  - jsonPath: { file: a.json, path: v, matches: '[' }",
    );
    const issues = issuesOf(text);
    expect(issues[0]).toBe("11|spec.check.allOf[0].jsonPath|needs at least one of: exists, equals, matches, oneOf, gt, gte, lt, lte");
    const second = issuesOf(
      checkDoc("allOf:\n  - fileMatches: { path: a, pattern: '(' }\n  - yamlPath: { file: a.yml, path: 'a[x]', exists: true }"),
    );
    expect(second[0]).toMatch(/^11\|spec\.check\.allOf\[0\]\.fileMatches\.pattern\|Invalid regular expression/);
    expect(second[1]).toBe('12|spec.check.allOf[1].yamlPath.path|Invalid path "a[x]": index must be a number, got "x" at position 2');
  });

  test("fix: exactly one step inline, or a steps list; createFile needs template or content", () => {
    const base = "  check:\n    fileExists: a\n  fix:\n";
    expect(issuesOf(doc(`${base}    title: only a title`))).toEqual([
      '12|spec.fix|needs either "steps" or exactly one of: createFile, deleteFile, setJsonPath, setYamlPath, appendLine, replaceRegex',
    ]);
    expect(issuesOf(doc(`${base}    createFile: { path: a }`))).toEqual(["12|spec.fix.createFile|needs exactly one of: template, content"]);
    expect(issuesOf(doc(`${base}    steps:\n      - deleteFile: { path: a }\n        appendLine: { file: b, line: c }`))).toEqual([
      "13|spec.fix.steps[0]|has 2 fix steps (deleteFile, appendLine); write them as separate steps",
    ]);
  });

  test("parameter defaults must match their type; semver is checked", () => {
    expect(issuesOf(doc("  params:\n    max: { type: number, default: '5' }\n  check:\n    fileExists: a"))).toEqual([
      "10|spec.params.max.default|default is a string, but the parameter type is number",
    ]);
    const badVersion = doc("  check:\n    fileExists: a").replace("version: 1.0.0", "version: one");
    expect(issuesOf(badVersion)[0]).toMatch(/metadata\.version\|Invalid recipe "sample": field "version" must be a semantic version/);
  });

  test("YAML syntax errors are reported with their line", () => {
    const issues = issuesOf("apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata: [unclosed\n");
    expect(issues[0]).toMatch(/^\d+\|\|/);
  });

  test("the error message is file:line path: message, one per line", () => {
    try {
      compileRecipe("apiVersion: v2\nkind: Recipe\n", "recipes/x.yml");
      throw new Error("unreachable");
    } catch (error) {
      expect((error as Error).message).toContain('recipes/x.yml:1 apiVersion: expected "lanterna-rubra/v1"');
    }
  });
});

test("the published JSON Schemas are up to date", async () => {
  for (const [name, schema] of [
    ["recipe", recipeJsonSchema()],
    ["config", configurationJsonSchema()],
    ["policy", policyJsonSchema()],
    ["exemption", exemptionJsonSchema()],
  ] as const) {
    const published = await Bun.file(join(import.meta.dir, "..", "schema", `${name}.schema.json`)).json();
    expect(published, `${name}: run bun run packages/declarative/scripts/generate-schema.ts`).toEqual(JSON.parse(JSON.stringify(schema)));
  }
});
