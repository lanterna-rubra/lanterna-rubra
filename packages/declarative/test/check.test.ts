import { describe, expect, test } from "bun:test";

import { checkDoc, doc, evaluate } from "./helpers.ts";

const files = {
  "README.md": "# Demo\n\nSee LICENSE.\n",
  "package.json": JSON.stringify(
    { name: "demo", private: true, engines: { node: ">=20" }, scripts: { test: "bun test" }, workspaces: ["a", "b"], version: 3 },
    null,
    2,
  ),
  "tsconfig.json": '{\n  // comments are fine\n  "compilerOptions": { "strict": true, },\n}\n',
  ".github/workflows/ci.yml":
    "name: ci\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: bun test\n",
  "Cargo.toml": '[package]\nname = "demo"\nedition = "2021"\n\n[dependencies]\nserde = "1.0"\n',
  "broken.json": "{ nope",
  "broken.yml": "a: [1, 2\nb: }",
  "broken.toml": "= nope",
  ".env": "SECRET=1\n",
  "src/index.ts": "export {};\n// TODO: remove\nconsole.log('x');\n",
};

const run = (check: string) => evaluate(checkDoc(check), files);
const expectPass = async (check: string) => expect(await run(check)).toMatchObject({ status: "pass" });
const expectFail = async (check: string, message: string | RegExp) => {
  const outcome = await run(check);
  expect(outcome.status).toBe("fail");
  if (typeof message === "string") expect(outcome.message).toBe(message);
  else expect(outcome.message).toMatch(message);
  return outcome;
};

describe("file primitives", () => {
  test("fileExists: path, directory and glob", async () => {
    await expectPass("fileExists: README.md");
    await expectPass("fileExists: .github/workflows");
    await expectPass('fileExists: ".github/workflows/*.{yml,yaml}"');
    const outcome = await expectFail("fileExists: LICENSE", "Missing: LICENSE");
    expect(outcome.evidence).toEqual([{ path: "LICENSE", detail: "not found" }]);
  });

  test("fileAbsent: path and glob", async () => {
    await expectPass("fileAbsent: .npmrc");
    await expectPass('fileAbsent: "**/*.pem"');
    await expectFail("fileAbsent: .env", "Must not exist: .env");
    const outcome = await expectFail('fileAbsent: "**/*.json"', "Must not exist: broken.json, package.json, tsconfig.json");
    expect(outcome.evidence).toHaveLength(3);
  });

  test("fileMatches", async () => {
    await expectPass("fileMatches: { path: README.md, pattern: '^# ' }");
    await expectPass("fileMatches: { path: README.md, pattern: 'see license', flags: i }");
    await expectFail("fileMatches: { path: README.md, pattern: '^## Install' }", "README.md does not match /^## Install/");
    await expectFail("fileMatches: { path: NOPE.md, pattern: x }", "File not found: NOPE.md");
  });

  test("fileNotMatches reports the line of the match; a missing file passes", async () => {
    await expectPass("fileNotMatches: { path: src/index.ts, pattern: 'debugger' }");
    await expectPass("fileNotMatches: { path: NOPE.ts, pattern: 'TODO' }");
    const outcome = await expectFail("fileNotMatches: { path: src/index.ts, pattern: 'TODO' }", "src/index.ts must not match /TODO/");
    expect(outcome.evidence).toEqual([{ path: "src/index.ts", line: 2, detail: "matches /TODO/" }]);
  });
});

describe("structured files", () => {
  test("jsonPath operators", async () => {
    await expectPass("jsonPath: { file: package.json, path: scripts.test, exists: true }");
    await expectPass("jsonPath: { file: package.json, path: scripts.lint, exists: false }");
    await expectPass("jsonPath: { file: package.json, path: private, equals: true }");
    await expectPass("jsonPath: { file: package.json, path: 'workspaces[1]', equals: b }");
    await expectPass("jsonPath: { file: package.json, path: workspaces, equals: [a, b] }");
    await expectPass("jsonPath: { file: package.json, path: $.engines.node, matches: '^>=\\d+' }");
    await expectPass("jsonPath: { file: package.json, path: name, oneOf: [demo, other] }");
    await expectPass("jsonPath: { file: package.json, path: version, gte: 3, lt: 4 }");

    await expectFail("jsonPath: { file: package.json, path: scripts.lint, exists: true }", "package.json: scripts.lint is missing");
    await expectFail(
      "jsonPath: { file: package.json, path: scripts.test, exists: false }",
      'package.json: scripts.test is present ("bun test") but must not be',
    );
    await expectFail("jsonPath: { file: package.json, path: private, equals: false }", "package.json: private is true, expected false");
    await expectFail("jsonPath: { file: package.json, path: license, equals: MIT }", "package.json: license is missing");
    await expectFail(
      "jsonPath: { file: package.json, path: name, matches: '^@acme/' }",
      'package.json: name is "demo", which does not match /^@acme//',
    );
    await expectFail("jsonPath: { file: package.json, path: version, matches: x }", "package.json: version is 3, which is not a string");
    await expectFail(
      "jsonPath: { file: package.json, path: name, oneOf: [a, b] }",
      'package.json: name is "demo", expected one of ["a","b"]',
    );
    await expectFail("jsonPath: { file: package.json, path: version, gt: 3 }", "package.json: version is 3, expected greater than 3");
    await expectFail("jsonPath: { file: package.json, path: name, lte: 3 }", 'package.json: name is "demo", which is not a number');
  });

  test("JSON with comments and trailing commas is read", async () => {
    await expectPass("jsonPath: { file: tsconfig.json, path: compilerOptions.strict, equals: true }");
  });

  test("yamlPath and tomlPath", async () => {
    await expectPass("yamlPath: { file: .github/workflows/ci.yml, path: 'jobs.build.steps[0].uses', matches: '^actions/checkout@v\\d+$' }");
    await expectFail(
      "yamlPath: { file: .github/workflows/ci.yml, path: jobs.build.runs-on, equals: self-hosted }",
      '.github/workflows/ci.yml: jobs.build.runs-on is "ubuntu-latest", expected "self-hosted"',
    );
    await expectPass("tomlPath: { file: Cargo.toml, path: package.edition, oneOf: ['2021', '2024'] }");
    await expectFail("tomlPath: { file: Cargo.toml, path: dependencies.tokio, exists: true }", "Cargo.toml: dependencies.tokio is missing");
  });

  test("a missing or unparseable file fails the check with a clear message — it is not an error", async () => {
    await expectFail("jsonPath: { file: nope.json, path: a, exists: true }", "File not found: nope.json");
    await expectFail("jsonPath: { file: broken.json, path: a, exists: true }", /^broken\.json is not valid JSON: /);
    await expectFail("yamlPath: { file: broken.yml, path: a, exists: true }", /^broken\.yml is not valid YAML: /);
    await expectFail("tomlPath: { file: broken.toml, path: a, exists: true }", /^broken\.toml is not valid TOML: /);
  });
});

describe("combinators", () => {
  test("allOf names every failing branch", async () => {
    await expectPass("allOf:\n  - fileExists: README.md\n  - fileAbsent: .npmrc");
    const outcome = await expectFail(
      "allOf:\n  - fileExists: README.md\n  - fileExists: LICENSE\n  - fileAbsent: .env",
      "Missing: LICENSE; Must not exist: .env",
    );
    expect(outcome.evidence.map((e) => e.path)).toEqual(["LICENSE", ".env"]);
  });

  test("anyOf passes on the first alternative that holds and lists them all when none does", async () => {
    await expectPass("anyOf:\n  - fileExists: README.rst\n  - fileExists: README.md");
    await expectFail(
      "anyOf:\n  - fileExists: LICENSE\n  - fileExists: LICENSE.md",
      "None of the 2 alternatives hold: (1) Missing: LICENSE (2) Missing: LICENSE.md",
    );
  });

  test("not", async () => {
    await expectPass("not:\n  fileExists: LICENSE");
    await expectFail("not:\n  fileExists: README.md", "Must not hold: README.md exists");
    await expectFail(
      "not:\n  jsonPath: { file: package.json, path: private, equals: true }",
      "Must not hold: package.json: private equals true",
    );
  });

  test("combinators nest", async () => {
    const nested =
      "allOf:\n  - anyOf:\n      - fileExists: LICENSE\n      - not:\n          fileExists: README.md\n  - fileExists: README.md";
    await expectFail(nested, "None of the 2 alternatives hold: (1) Missing: LICENSE (2) Must not hold: README.md exists");
  });

  test("a per-node message replaces the generated one; failureMessage replaces the whole", async () => {
    await expectFail(
      "allOf:\n  - fileExists: LICENSE\n    message: Add a LICENSE file.\n  - fileAbsent: .env",
      "Add a LICENSE file.; Must not exist: .env",
    );
    const outcome = await evaluate(doc("  check:\n    fileExists: LICENSE\n  failureMessage: Every repository needs a license."), files);
    expect(outcome.message).toBe("Every repository needs a license.");
  });
});

describe("recipe-level features work as in code recipes", () => {
  test("appliesTo", async () => {
    const text = doc("  appliesTo:\n    fileExists: go.mod\n  check:\n    fileExists: go.sum");
    expect((await evaluate(text, files)).status).toBe("not_applicable");
    expect((await evaluate(text, { "go.mod": "module x" })).status).toBe("fail");
  });

  test("params: defaults, overrides, typed interpolation, validation", async () => {
    const text = doc(
      [
        "  params:",
        "    file: { type: string, default: package.json }",
        "    minVersion: { type: number, default: 2 }",
        "  check:",
        '    jsonPath: { file: "{{params.file}}", path: version, gte: "{{params.minVersion}}" }',
        '    message: "{{repo.name}}: version must be at least {{params.minVersion}}"',
      ].join("\n"),
    );
    expect((await evaluate(text, files)).status).toBe("pass");
    expect(await evaluate(text, files, { minVersion: 5 })).toMatchObject({ status: "fail", message: "demo: version must be at least 5" });
    expect((await evaluate(text, files, { minVersion: "5" })).error?.message).toBe(
      'Invalid parameters for recipe "sample": minVersion: expected a number, got "5"',
    );
    expect((await evaluate(text, files, { typo: 1 })).error?.message).toMatch(/typo: unknown parameter/);
  });

  test("an unknown reference is an error naming what is available", async () => {
    const outcome = await evaluate(checkDoc('fileExists: "{{params.nope}}"'), files);
    expect(outcome.error?.message).toMatch(/Unknown reference \{\{params\.nope\}\}; available roots: params, repo/);
  });
});
