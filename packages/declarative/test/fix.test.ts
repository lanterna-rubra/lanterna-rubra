import { describe, expect, test } from "bun:test";

import { appendLine, setJsonPath, setYamlPath } from "../src/index.ts";
import { doc, fix, fixedFiles } from "./helpers.ts";

describe("setYamlPath", () => {
  const source = `# Service manifest — owned by platform
name: 'demo'   # quoted on purpose
owner: "team-a"

# Runtime settings
runtime:
    image: node:20 # pinned
    replicas: 2
    args:
        - --port
        - "8080"
tags: [a, b]
`;

  test("changes one value and leaves comments, order, quoting and indentation alone", () => {
    expect(setYamlPath(source, "runtime.replicas", 3)).toBe(source.replace("replicas: 2", "replicas: 3"));
  });

  test("adds a missing key without disturbing the rest", () => {
    const out = setYamlPath(source, "runtime.memory", "512Mi");
    expect(out).toBe(source.replace('        - "8080"\n', '        - "8080"\n    memory: 512Mi\n'));
  });

  test("is idempotent: compliant content is returned untouched", () => {
    expect(setYamlPath(source, "runtime.replicas", 2)).toBe(source);
    expect(setYamlPath(source, "tags", ["a", "b"])).toBe(source);
    const once = setYamlPath(source, "runtime.replicas", 5);
    expect(setYamlPath(once, "runtime.replicas", 5)).toBe(once);
  });

  test("keeps unindented sequences unindented", () => {
    const flat = "steps:\n- checkout\n- build\nmode: fast\n";
    expect(setYamlPath(flat, "mode", "safe")).toBe("steps:\n- checkout\n- build\nmode: safe\n");
  });

  test("creates the document when the file does not exist", () => {
    expect(setYamlPath(null, "version", 2)).toBe("version: 2\n");
  });

  test("refuses invalid YAML", () => {
    expect(() => setYamlPath("a: [1,", "a", 1)).toThrow(/not valid YAML/);
  });
});

describe("setJsonPath", () => {
  test("preserves indentation, key order and the trailing newline", () => {
    const four = '{\n    "name": "demo",\n    "scripts": {\n        "test": "jest"\n    },\n    "private": true\n}\n';
    expect(setJsonPath(four, "scripts.test", "bun test")).toBe(four.replace('"jest"', '"bun test"'));
    expect(setJsonPath(four, "scripts.lint", "biome check")).toBe(
      four.replace('"test": "jest"\n', '"test": "jest",\n        "lint": "biome check"\n'),
    );
  });

  test("preserves tabs and the absence of a trailing newline", () => {
    const tabs = '{\n\t"a": 1\n}';
    expect(setJsonPath(tabs, "b", true)).toBe('{\n\t"a": 1,\n\t"b": true\n}');
  });

  test("keeps comments in JSON-with-comments files", () => {
    const jsonc = '{\n  // keep me\n  "strict": false\n}\n';
    expect(setJsonPath(jsonc, "strict", true)).toBe('{\n  // keep me\n  "strict": true\n}\n');
  });

  test("is idempotent", () => {
    const text = '{\n  "a": { "b": [1, 2] }\n}\n';
    expect(setJsonPath(text, "a.b", [1, 2])).toBe(text);
  });

  test("creates the document when the file does not exist", () => {
    expect(JSON.parse(setJsonPath(null, "engines.bun", ">=1.4"))).toEqual({ engines: { bun: ">=1.4" } });
  });
});

describe("appendLine", () => {
  test("appends once, adding a missing final newline first", () => {
    expect(appendLine("node_modules/", ".env")).toBe("node_modules/\n.env\n");
    expect(appendLine("node_modules/\n", ".env")).toBe("node_modules/\n.env\n");
    expect(appendLine("node_modules/\n.env\n", ".env")).toBe("node_modules/\n.env\n");
    expect(appendLine(null, ".env")).toBe(".env\n");
    expect(appendLine("a\r\nb\r\n", "c")).toBe("a\r\nb\r\nc\r\n");
  });
});

describe("fixes through the engine", () => {
  test("createFile from a template, with repo, params and vars in scope", async () => {
    const text = doc(
      [
        "  params:",
        "    owner: { type: string, default: platform }",
        "  check:",
        "    fileExists: README.md",
        "  fix:",
        "    title: Add a README",
        "    body: Every repository needs a README.",
        "    createFile:",
        "      path: README.md",
        "      template: readme.md.hbs",
        "      vars: { badge: stable }",
      ].join("\n"),
    );
    const result = await fix(
      text,
      { "main.go": "package main" },
      { "readme.md.hbs": "# {{repo.name}}\n\nOwner: {{params.owner}} ({{badge}})\n" },
    );
    expect(result).toMatchObject({ status: "fixed", title: "Add a README", body: "Every repository needs a README." });
    expect(Object.fromEntries((result as { changes: Map<string, string> }).changes)).toEqual({
      "README.md": "# demo\n\nOwner: platform (stable)\n",
    });
  });

  test("createFile with literal content; default title and body", async () => {
    const text = doc(
      "  check:\n    fileExists: .editorconfig\n  fix:\n    createFile:\n      path: .editorconfig\n      content: |\n        root = true\n",
    );
    const result = await fix(text, {});
    expect(result).toMatchObject({ status: "fixed", title: "Fix: Sample recipe", body: "Sample recipe\n\nMissing: .editorconfig" });
  });

  test("several steps compose on the same file and across files", async () => {
    const text = doc(
      [
        "  check:",
        "    allOf:",
        "      - jsonPath: { file: package.json, path: private, equals: true }",
        "      - jsonPath: { file: package.json, path: engines.bun, exists: true }",
        "      - fileMatches: { path: .gitignore, pattern: '^node_modules/$' }",
        "      - fileAbsent: .npmrc",
        "      - fileNotMatches: { path: ci.yml, pattern: 'node-version: 16' }",
        "      - yamlPath: { file: ci.yml, path: jobs.test.timeout-minutes, equals: 10 }",
        "  fix:",
        "    steps:",
        "      - setJsonPath: { file: package.json, path: private, value: true }",
        "      - setJsonPath: { file: package.json, path: engines.bun, value: '>=1.4' }",
        "      - appendLine: { file: .gitignore, line: node_modules/ }",
        "      - deleteFile: { path: .npmrc }",
        "      - replaceRegex: { file: ci.yml, pattern: 'node-version: 16', replacement: 'node-version: 22' }",
        "      - setYamlPath: { file: ci.yml, path: jobs.test.timeout-minutes, value: 10 }",
      ].join("\n"),
    );
    const files = await fixedFiles(text, {
      "package.json": '{\n  "name": "demo"\n}\n',
      ".gitignore": "dist/\n",
      ".npmrc": "registry=x\n",
      "ci.yml": "jobs:\n  test:\n    # matrix\n    node-version: 16\n",
    });
    expect(files).toEqual({
      ".gitignore": "dist/\nnode_modules/\n",
      ".npmrc": null,
      "ci.yml": "jobs:\n  test:\n    # matrix\n    node-version: 22\n    timeout-minutes: 10\n",
      "package.json": '{\n  "name": "demo",\n  "private": true,\n  "engines": {\n    "bun": ">=1.4"\n  }\n}\n',
    });
  });

  test("steps that find nothing to do record nothing, so only real changes are proposed", async () => {
    const text = doc(
      "  check:\n    fileExists: LICENSE\n  fix:\n    steps:\n      - appendLine: { file: .gitignore, line: dist/ }\n      - createFile: { path: LICENSE, content: MIT }",
    );
    expect(await fixedFiles(text, { ".gitignore": "dist/\n" })).toEqual({ LICENSE: "MIT" });
  });

  test("a fix that cannot satisfy the check is rejected by the engine", async () => {
    const text = doc("  check:\n    fileExists: LICENSE\n  fix:\n    createFile: { path: LICENCE, content: oops }");
    expect(await fix(text, {})).toMatchObject({
      status: "rejected",
      reason: expect.stringMatching(/the check reports fail instead of pass \(Missing: LICENSE\)/),
    });
  });

  test("replaceRegex on a missing file is a rejected fix, not a crash", async () => {
    const text = doc("  check:\n    fileExists: a.txt\n  fix:\n    replaceRegex: { file: a.txt, pattern: x, replacement: y }");
    expect(await fix(text, {})).toMatchObject({
      status: "rejected",
      reason: expect.stringMatching(/replaceRegex: file not found: a\.txt/),
    });
  });
});
