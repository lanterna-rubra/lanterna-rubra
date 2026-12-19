import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { defineRecipe, fail, pass, z } from "../src/index.ts";
import { parseCodeowners } from "../src/parsers/index.ts";
import { assertRecipeCase, runRecipe, testRecipe } from "../src/testing/index.ts";

const readmeExists = defineRecipe({
  id: "readme-exists",
  version: "1.0.0",
  title: "Repository has a README",
  description: "Every repository explains itself.",
  severity: "medium",
  async check(ctx) {
    return (await ctx.files.exists("README.md"))
      ? pass({ data: { path: "README.md" } })
      : fail({ message: "No README", evidence: [{ path: "README.md", detail: "missing" }] });
  },
  async fix(ctx) {
    ctx.changes.write("README.md", await ctx.templates.render("readme.md.hbs", { repo: ctx.repo }));
    return { title: "Add a README", body: "Adds a starter README." };
  },
});

const readmeHasTitle = defineRecipe({
  id: "readme-has-title",
  version: "1.0.0",
  title: "README starts with a title",
  description: "d",
  severity: "low",
  dependsOn: ["readme-exists"],
  params: z.object({ marker: z.string().default("# ") }),
  async check(ctx) {
    const text = await ctx.files.read(ctx.dep<{ path: string }>("readme-exists").data.path);
    return text.startsWith(ctx.params.marker) ? pass() : fail({ message: `README does not start with "${ctx.params.marker}"` });
  },
});

const ownersAreMembers = defineRecipe({
  id: "owners-are-members",
  version: "1.0.0",
  title: "Owners are members",
  description: "d",
  severity: "high",
  inputs: ["content", "org"],
  async check(ctx) {
    const unknown: string[] = [];
    for (const entry of parseCodeowners(await ctx.files.read("CODEOWNERS")).entries) {
      for (const owner of entry.owners) if (!(await ctx.org.exists(owner))) unknown.push(owner);
    }
    return unknown.length === 0 ? pass() : fail({ message: `Unknown: ${unknown.join(", ")}` });
  },
});

// The helper as an author uses it: fixture directories, relative to this file.
testRecipe(
  readmeExists,
  {
    "passes with a README (fixture directory)": { fixture: "fixtures/with-readme", expect: "pass", data: { path: "README.md" } },
    "fails without one, and the fix is verified": {
      fixture: "fixtures/empty",
      expect: "fail",
      message: "No README",
      evidence: [{ path: "README.md" }],
      fix: { files: { "README.md": "# service-a\n" } },
      repo: { name: "service-a" },
    },
    "inline files work too": { files: { "README.md": "x" }, expect: "pass" },
  },
  { templates: "templates" },
);

// A YAML recipe, by path.
testRecipe(
  "fixtures/readme-exists.yml",
  {
    passes: { fixture: "fixtures/with-readme", expect: "pass" },
    "fails and fixes": { files: {}, expect: "fail", message: /No README found/, fix: { files: { "README.md": /^# fixture/ } } },
  },
  { templates: { "readme.md.hbs": "# {{repo.name}}\n" } },
);

// Dependencies: the real recipe, or a supplied result.
testRecipe(
  readmeHasTitle,
  {
    "runs the real dependency first": { files: { "README.md": "# Title" }, expect: "pass" },
    "is blocked when the dependency fails": { files: {}, expect: "blocked" },
    "takes parameters": { files: { "README.md": "= Title" }, expect: "pass", params: { marker: "= " } },
    "reports its own failure": { files: { "README.md": "Title" }, expect: "fail", message: 'README does not start with "# "' },
  },
  { with: [readmeExists] },
);
testRecipe(readmeHasTitle, {
  "accepts a supplied dependency result": {
    files: { "docs/README.md": "# T" },
    expect: "pass",
    deps: { "readme-exists": { status: "pass", data: { path: "docs/README.md" } } },
  },
  "a supplied not_applicable propagates": { files: {}, expect: "not_applicable", deps: { "readme-exists": { status: "not_applicable" } } },
});

// A service of the organization's: a secret from the case, and the network played by the case.
const gateIsOpen = defineRecipe({
  id: "quality-gate-open",
  version: "1.0.0",
  title: "The quality gate is open",
  description: "d",
  severity: "high",
  inputs: ["external"],
  ttl: "6h",
  network: ["quality.example.com"],
  secrets: ["QUALITY_TOKEN"],
  async check(ctx) {
    const token = await ctx.secrets.get("QUALITY_TOKEN");
    const response = await ctx.http.fetch(`https://quality.example.com/gate/${ctx.repo.name}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (response.status === 401) return fail({ message: `Refused the token ${token}`, evidence: [] });
    const gate = await response.json<{ open: boolean }>();
    return gate.open ? pass() : fail({ message: "The gate is closed", evidence: [] });
  },
});
const gate =
  (open: boolean) =>
  (url: string, init: { headers: Record<string, string> }): { status?: number; json?: unknown } =>
    url === "https://quality.example.com/gate/fixture" && init.headers.authorization === "Bearer a-test-value"
      ? { json: { open } }
      : { status: 401 };

testRecipe(gateIsOpen, {
  "open, with the token the case gives": { expect: "pass", secrets: { QUALITY_TOKEN: "a-test-value" }, http: gate(true) },
  closed: { expect: "fail", message: "The gate is closed", secrets: { QUALITY_TOKEN: "a-test-value" }, http: gate(false) },
  // As a worker stores it: the value is never part of what a recipe reports.
  "a token that is refused": {
    expect: "fail",
    message: "Refused the token [REDACTED]",
    secrets: { QUALITY_TOKEN: "another-value" },
    http: gate(true),
  },
});

// The org input, from a fake directory.
testRecipe(ownersAreMembers, {
  "all owners known": {
    files: { CODEOWNERS: "* @alice @acme/platform" },
    expect: "pass",
    org: { members: ["alice"], teams: { platform: ["alice"] } },
  },
  "a former member": {
    files: { CODEOWNERS: "* @alice @mallory" },
    expect: "fail",
    message: "Unknown: @mallory",
    org: { members: ["alice"] },
  },
});

describe("when a case does not behave as declared, the error says why", () => {
  const expectError = (promise: Promise<unknown>, message: RegExp) => expect(promise).rejects.toThrow(message);

  test("wrong status", async () => {
    await expectError(
      assertRecipeCase(readmeExists, { files: {}, expect: "pass" }),
      /Expected "readme-exists" to report pass, but it reported fail — No README/,
    );
  });
  test("wrong message, evidence and data", async () => {
    await expectError(
      assertRecipeCase(readmeExists, { files: {}, expect: "fail", message: "Nope" }),
      /Failure message: expected Nope, got "No README"/,
    );
    await expectError(
      assertRecipeCase(readmeExists, { files: {}, expect: "fail", evidence: [{ path: "LICENSE" }] }),
      /Evidence \{"path":"LICENSE"\} not found/,
    );
    await expectError(
      assertRecipeCase(readmeExists, { files: { "README.md": "x" }, expect: "pass", data: { path: "x" } }),
      /Data: expected/,
    );
  });
  test("a fix that is missing, rejected, or produces something else", async () => {
    await expectError(
      assertRecipeCase(readmeHasTitle, { files: { "README.md": "T" }, expect: "fail", fix: true }, { with: [readmeExists] }),
      /produce a verified fix, but: the recipe has no fix/,
    );
    await expectError(
      assertRecipeCase(readmeExists, { files: {}, expect: "fail", fix: true }, { templates: "fixtures/empty" }),
      /produce a verified fix, but: The fix threw: TemplateError: Template not found/,
    );
    await expectError(
      assertRecipeCase(
        readmeExists,
        { files: {}, expect: "fail", fix: { files: { "README.md": "other" } } },
        { templates: { "readme.md.hbs": "# x\n" } },
      ),
      /Content of README\.md after the fix: expected other, got "# x\\n"/,
    );
    await expectError(
      assertRecipeCase(
        readmeExists,
        { files: {}, expect: "fail", fix: { files: { LICENSE: "x" } } },
        { templates: { "readme.md.hbs": "# x\n" } },
      ),
      /The fix does not touch LICENSE; it changes README\.md/,
    );
  });
  test("a missing dependency or input is explained", async () => {
    await expectError(
      runRecipe(readmeHasTitle, { files: {} }),
      /depends on "readme-exists"\. Supply the real recipe through the `with` option/,
    );
    await expectError(
      runRecipe(ownersAreMembers, { files: { CODEOWNERS: "* @a" } }),
      /was not evaluated: it needs org\. Supply `org` in the test case/,
    );
    await expectError(
      runRecipe(gateIsOpen, { http: gate(true) }),
      /was not evaluated: it declares the secret QUALITY_TOKEN\. Give it a value in `secrets` in the test case/,
    );
    await expectError(
      runRecipe(gateIsOpen, { secrets: { QUALITY_TOKEN: "a-test-value" } }),
      /was not evaluated: it needs external\. Supply `http` in the test case/,
    );
    // The environment of the test is no source of secrets.
    process.env.LR_SECRET_QUALITY_TOKEN = "from-the-environment";
    try {
      await expectError(runRecipe(gateIsOpen, { http: gate(true) }), /it declares the secret QUALITY_TOKEN/);
    } finally {
      delete process.env.LR_SECRET_QUALITY_TOKEN;
    }
    // A host the recipe does not declare is refused before the case is asked anything.
    const elsewhere = defineRecipe({
      ...gateIsOpen,
      id: "calls-elsewhere",
      secrets: [],
      check: async (ctx) => ((await ctx.http.fetch("https://elsewhere.example.com/")).ok ? pass() : fail({ message: "no", evidence: [] })),
    });
    let asked = 0;
    const run = await runRecipe(elsewhere, {
      http: () => {
        asked++;
        return {};
      },
    });
    expect(run.outcome.error?.message).toContain("elsewhere.example.com denied");
    expect(asked).toBe(0);
  });
  test("a missing fixture directory, or both fixture and files", async () => {
    await expectError(runRecipe(readmeExists, { fixture: "fixtures/nope" }), /Fixture directory not found/);
    await expectError(runRecipe(readmeExists, { fixture: "fixtures/empty", files: {} }), /either `fixture` or `files`, not both/);
  });
});

test("fixtures are never modified by a fix", async () => {
  const dir = join(import.meta.dir, "fixtures", "empty");
  const before = readdirSync(dir);
  const run = await runRecipe(readmeExists, { fixture: "fixtures/empty" }, { templates: "templates" });
  expect((await run.fix()).status).toBe("fixed");
  expect(readdirSync(dir)).toEqual(before);
});

test("fixtures are read as they are, including files the surrounding repository ignores", async () => {
  const run = await runRecipe(
    defineRecipe({
      id: "lists",
      version: "1.0.0",
      title: "t",
      description: "d",
      severity: "low",
      check: async (ctx) => pass({ data: (await ctx.files.list()).map((f) => f.path) }),
    }),
    { fixture: "fixtures/with-readme" },
  );
  expect(run.outcome.data).toEqual([".gitignore", "README.md"]);
});
