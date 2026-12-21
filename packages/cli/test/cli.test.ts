import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  codeRecipe,
  controlRepo,
  controlRepoWithTestRecipes,
  git,
  installStarterPackages,
  linkSdk,
  lr,
  tempDir,
  testId,
  write,
  yamlRecipe,
} from "./helpers.ts";

describe("skeleton", () => {
  test("--version, --help and per-command help", async () => {
    const cwd = tempDir();
    expect((await lr(["--version"], cwd)).stdout).toMatch(/^\d+\.\d+\.\d+$/);
    const help = await lr(["--help"], cwd);
    expect(help.code).toBe(0);
    for (const command of [
      "init",
      "recipe new",
      "run",
      "fix",
      "test",
      "validate",
      "server status",
      "server run",
      "server rescan",
      "server results",
      "server fix",
      "server fixes",
      "server remediation",
    ]) {
      expect(help.stdout).toContain(`  ${command}`);
      const own = await lr([...command.split(" "), "--help"], cwd);
      expect(own.code).toBe(0);
      expect(own.stdout).toContain(`Usage: lr ${command}`);
    }
    expect((await lr([], cwd)).stdout).toContain("Usage: lr <command>");
  });

  test("usage errors exit with 3 and point at the help", async () => {
    const cwd = tempDir();
    for (const args of [
      ["frobnicate"],
      ["run", "--bogus"],
      ["run", "extra"],
      ["recipe"],
      ["fix"],
      ["run", "--format", "xml"],
      ["run", "--attr", "novalue"],
    ]) {
      const result = await lr(args, cwd);
      expect(result.code, args.join(" ")).toBe(3);
      expect(result.stderr, args.join(" ")).toMatch(/Usage: lr|lr --help/);
    }
    expect((await lr(["run", "--bogus"], cwd)).stderr).toStartWith("lr run: Unknown option '--bogus'\n");
    expect((await lr(["run", "--repo", "nope"], cwd)).stderr).toContain("--repo: not a directory");
  });

  test("commands that need a control repo say so outside one", async () => {
    const cwd = tempDir();
    for (const args of [["validate"], ["test"], ["recipe", "new", "x"]]) {
      const result = await lr(args, cwd);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("Not inside a control repo");
    }
  });

  test("the control repo is found from a subdirectory", async () => {
    const root = controlRepo({ "recipes/a.yml": yamlRecipe("a", "  check:\n    fileExists: A") });
    expect((await lr(["validate"], join(root, "recipes"))).stdout).toContain(`1 recipe in ${root}`);
  });
});

describe("lr init", () => {
  test("scaffolds a control repo that passes validate and test untouched", async () => {
    const cwd = tempDir();
    const init = await lr(["init", "control"], cwd);
    expect(init.code).toBe(0);
    const root = join(cwd, "control");
    for (const file of [
      "lanterna-rubra.yml",
      "package.json",
      "tsconfig.json",
      ".gitignore",
      "README.md",
      "templates/changelog.md.hbs",
      "recipes/changelog-exists/recipe.yml",
    ]) {
      expect(existsSync(join(root, file)), file).toBe(true);
    }
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.devDependencies["@lanterna-rubra/sdk"]).toBeDefined();
    // `lr` ships no recipes: a new control repo starts with packages of the community library,
    // as dependencies and as names in the configuration.
    const starters = [
      "@lanterna-rubra/recipes-contents",
      "@lanterna-rubra/recipes-docs",
      "@lanterna-rubra/recipes-ownership",
      "@lanterna-rubra/recipes-settings",
    ];
    expect(Object.keys(manifest.dependencies)).toEqual(starters);
    const configured = readFileSync(join(root, "lanterna-rubra.yml"), "utf8");
    for (const name of starters) expect(configured).toContain(`    - "${name}"\n`);

    expect((await lr(["test"], root)).stderr).toContain("Run `bun install` there first");
    // Before the packages are installed, the catalog says which are missing.
    const early = await lr(["validate"], root);
    expect(early.code).toBe(1);
    expect(early.stderr).toContain('"@lanterna-rubra/recipes-docs" is not installed. Run "bun install" in the control repo.');
    linkSdk(root);
    installStarterPackages(root);
    const validate = await lr(["validate"], root);
    expect(validate.stderr).toBe("");
    expect(validate.code).toBe(0);
    expect(validate.stdout).toContain("14 from packages @lanterna-rubra/recipes-contents@0.1.0, ");
    const tests = await lr(["test"], root);
    expect(tests.stderr).toContain("2 pass");
    expect(tests.code).toBe(0);
  });

  test("refuses a non-empty directory unless forced; a bare git repository counts as empty", async () => {
    const cwd = tempDir();
    git(cwd, "init", "-q");
    writeFileSync(join(cwd, "notes.txt"), "mine");
    const refused = await lr(["init"], cwd);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("is not empty (notes.txt)");
    expect(readdirSync(cwd).sort()).toEqual([".git", "notes.txt"]);
    expect((await lr(["init", "--force"], cwd)).code).toBe(0);
    expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("mine");

    const fresh = tempDir();
    git(fresh, "init", "-q");
    expect((await lr(["init"], fresh)).code).toBe(0);
  });
});

describe("lr recipe new", () => {
  test("both kinds pass test and validate as generated", async () => {
    const root = controlRepo();
    expect((await lr(["recipe", "new", "my-code-rule"], root)).code).toBe(0);
    expect((await lr(["recipe", "new", "my-yaml-rule", "--yaml"], root)).code).toBe(0);
    expect(existsSync(join(root, "recipes/my-code-rule/recipe.ts"))).toBe(true);
    expect(existsSync(join(root, "recipes/my-yaml-rule/recipe.yml"))).toBe(true);

    const validate = await lr(["validate"], root);
    expect(validate.stderr).toBe("");
    expect(validate.stdout).toContain("2 recipes in");
    const tests = await lr(["test"], root);
    expect(tests.code).toBe(0);
    expect(tests.stderr).toContain("4 pass");

    // One recipe's tests only.
    const one = await lr(["test", "my-yaml-rule"], root);
    expect(one.code).toBe(0);
    expect(one.stderr).toContain("2 pass");
    expect(one.stderr).toContain("Ran 2 tests across 1 file");
    expect((await lr(["test", "nope"], root)).stderr).toContain("No recipe found at recipes/nope/");
  });

  test("refuses an existing id and a malformed id", async () => {
    const root = controlRepo();
    expect((await lr(["recipe", "new", "mine", "--yaml"], root)).code).toBe(0);
    const again = await lr(["recipe", "new", "mine"], root);
    expect(again.code).toBe(3);
    expect(again.stderr).toContain('Recipe "mine" already exists (recipes/mine/recipe.yml)');
    expect((await lr(["recipe", "new", "Not_Kebab"], root)).stderr).toContain("use kebab-case");
  });

  test("lr test passes the runner's failure through", async () => {
    const root = controlRepo();
    await lr(["recipe", "new", "broken", "--yaml"], root);
    write(root, { "recipes/broken/fixtures/passing/CHANGELOG.md": "" });
    writeFileSync(
      join(root, "recipes/broken/recipe.yml"),
      readFileSync(join(root, "recipes/broken/recipe.yml"), "utf8").replace("fileExists: CHANGELOG.md", "fileExists: HISTORY.md"),
    );
    const result = await lr(["test"], root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Expected "broken" to report pass, but it reported fail');
  });
});

/** A control repo whose recipes produce every status. */
function statusRepo(): string {
  return controlRepo({
    "recipes/a-pass.yml": yamlRecipe("a-pass", "  check:\n    fileExists: README.md"),
    "recipes/b-fail.yml": yamlRecipe(
      "b-fail",
      "  check:\n    fileExists: MISSING.md\n  fix:\n    createFile: { path: MISSING.md, content: here }",
    ),
    "recipes/c-na.yml": yamlRecipe("c-na", "  appliesTo:\n    attributes: { tier: 1 }\n  check:\n    fileExists: MISSING.md"),
    "recipes/d-blocked.yml": yamlRecipe("d-blocked", "  dependsOn: [b-fail]\n  check:\n    fileExists: README.md"),
    "recipes/e-error/recipe.ts": codeRecipe("e-error", 'async check() { throw new Error("boom"); },'),
    "recipes/f-settings.ts": codeRecipe(
      "f-settings",
      'async check(ctx) { const s = await ctx.settings.get(); return s.defaultBranch?.protected ? pass() : fail({ message: "unprotected" }); },',
      'inputs: ["settings"],',
    ),
  });
}

describe("lr run", () => {
  test("shows every status, the skipped recipes and a summary; errors win the exit code", async () => {
    const root = statusRepo();
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r" });
    const result = await lr(["run", "--repo", repo], root);

    expect(result.stdout).toMatch(/pass\s+a-pass\s+Recipe a-pass/);
    expect(result.stdout).toMatch(
      /FAIL\s+b-fail\s+Recipe b-fail\n\s+Missing: MISSING\.md\n\s+MISSING\.md {2}not found\n\s+fix available: lr fix --repo .* --recipe b-fail/,
    );
    expect(result.stdout).toMatch(/n\/a\s+c-na/);
    expect(result.stdout).toMatch(/blocked\s+d-blocked\s+Recipe d-blocked\n\s+.*b-fail/);
    expect(result.stdout).toMatch(/ERROR\s+e-error\s+Recipe e-error\n\s+.*boom/);
    expect(result.stdout).toMatch(/skipped\s+f-settings\s+needs settings \(--context <file>\)/);
    expect(result.stdout).toContain("1 passed, 1 failed, 1 errored, 1 blocked, 1 not applicable, 1 skipped");
    expect(result.code).toBe(2);
  });

  test("exit code 1 for failures only, 0 when clean; --recipe narrows to a recipe and its dependencies", async () => {
    const root = statusRepo();
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r" });

    const blocked = await lr(["run", "--repo", repo, "--recipe", "d-blocked", "--format", "json"], root);
    expect(blocked.code).toBe(1);
    expect(blocked.json().results.map((r: { recipeId: string; status: string }) => [r.recipeId, r.status])).toEqual([
      ["b-fail", "fail"],
      ["d-blocked", "blocked"],
    ]);

    expect((await lr(["run", "--repo", repo, "--recipe", "a-pass"], root)).code).toBe(0);
    expect((await lr(["run", "--repo", repo, "--recipe", "nope"], root)).stderr).toContain('Unknown recipe "nope"');
  });

  test("--attr, --context and --params supply what a checkout does not carry", async () => {
    const root = statusRepo();
    write(root, {
      "recipes/g-params.yml": yamlRecipe(
        "g-params",
        "  params:\n    file: { type: string, default: README.md }\n  check:\n    fileExists: '{{params.file}}'",
      ),
      "ctx.yml": "settings:\n  defaultBranch: { protected: true }\nattributes: { team: payments }\n",
      "params.yml": "g-params:\n  file: NOPE.md\n",
    });
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r" });
    const status = async (args: string[]) => {
      const result = await lr(["run", "--repo", repo, "--format", "json", ...args], root);
      const json = result.json();
      return {
        ...Object.fromEntries(json.results.map((r: { recipeId: string; status: string }) => [r.recipeId, r.status])),
        skipped: json.skipped.map((s: { recipeId: string }) => s.recipeId),
        repo: json.repository,
      };
    };

    const plain = await status([]);
    expect(plain).toMatchObject({ "c-na": "not_applicable", "g-params": "pass", skipped: ["f-settings"] });

    const supplied = await status(["--attr", "tier=1", "--context", join(root, "ctx.yml"), "--params", join(root, "params.yml")]);
    expect(supplied).toMatchObject({ "c-na": "fail", "f-settings": "pass", "g-params": "fail", skipped: [] });
    expect(supplied.repo.attributes).toEqual({ team: "payments", tier: "1" });

    const bad = await lr(["run", "--repo", repo, "--context", join(root, "params.yml")], root);
    expect(bad.code).toBe(3);
    expect(bad.stderr).toContain("unknown keys: g-params");
  });

  test("JSON output is versioned, complete and deterministic", async () => {
    const root = statusRepo();
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r", "src/a.txt": "a" });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    const run = async () => (await lr(["run", "--repo", repo, "--format", "json"], root)).stdout;
    const strip = (text: string) => text.replace(/"durationMs": \d+(\.\d+)?/g, '"durationMs": 0');
    const first = await run();
    const second = await run();
    expect(strip(second)).toBe(strip(first));

    const json = JSON.parse(first);
    expect(json.schemaVersion).toBe(2);
    expect(json.command).toBe("run");
    expect(json.repository).toMatchObject({
      path: repo,
      provider: "local",
      defaultBranch: "main",
      headSha: git(repo, "rev-parse", "HEAD").trim(),
    });
    expect(json.controlRepo).toBe(root);
    // Skipped: the recipe that reads settings, which a checkout does not carry.
    expect(json.summary).toEqual({ pass: 1, fail: 1, error: 1, blocked: 1, not_applicable: 1, exempt: 0, skipped: 1 });
    // No policies in this control repo: every recipe is enforced, and the score says so.
    expect(json.policies).toEqual([]);
    expect(json.policyIssues).toEqual([]);
    expect(json.score.enforced).toMatchObject({ pass: 1, fail: 1, error: 1, blocked: 1, not_applicable: 1 });
    expect(json.score.score).toBeCloseTo((100 * json.score.passedWeight) / (json.score.passedWeight + json.score.failedWeight), 10);
    const failed = json.results.find((r: { recipeId: string }) => r.recipeId === "b-fail");
    expect(Object.keys(failed).sort()).toEqual(
      [
        "blockedBy",
        "category",
        "docsUrl",
        "durationMs",
        "enforcement",
        "error",
        "evidence",
        "evidenceTruncated",
        "exemption",
        "fixAvailable",
        "logs",
        "message",
        "policy",
        "rawStatus",
        "recipeId",
        "severity",
        "status",
        "title",
        "version",
        "weight",
      ].sort(),
    );
    expect(failed).toMatchObject({
      status: "fail",
      rawStatus: "fail",
      enforcement: "enforced",
      exemption: null,
      message: "Missing: MISSING.md",
      fixAvailable: true,
      evidence: [{ path: "MISSING.md", detail: "not found" }],
    });
    expect(json.results.find((r: { recipeId: string }) => r.recipeId === "e-error").error).toMatchObject({ kind: "exception" });
  });

  test("without a control repo or a package there is nothing to run with, and lr says how to get one", async () => {
    const repo = tempDir("lr-repo-");
    write(repo, { "docs/README.md": "# r" });
    const bare = await lr(["run", "--repo", repo], repo);
    expect(bare.code).toBe(3);
    expect(bare.stderr).toContain("No recipes to evaluate with: run lr inside a control repo or a package of recipes");
    expect(bare.stderr).toContain("`lr init` creates a control repo.");
    expect(bare.stdout).toBe("");
  });

  test("a recipe of the control repo with the id a package's recipe was written with is another recipe", async () => {
    const repo = tempDir("lr-repo-");
    write(repo, { "docs/README.md": "# r" });
    const root = controlRepoWithTestRecipes(
      { "recipes/readme-exists.yml": yamlRecipe("readme-exists", "  check:\n    fileExists: docs/README.md") },
      ["readme-exists"],
    );
    // The package's recipe goes by its package's namespace, and is the one it was.
    const packaged = await lr(["run", "--repo", repo, "--recipe", testId("readme-exists")], root);
    expect(packaged.code).toBe(1);
    const local = await lr(["run", "--repo", repo, "--recipe", "readme-exists"], root);
    expect(local.stdout).toContain("Recipe readme-exists");
    expect(local.code).toBe(0);
    expect((await lr(["validate"], root)).code).toBe(0);
  });

  test("a recipe that fails to load is reported, the rest still run, and the exit code is 2", async () => {
    const root = controlRepo({
      "recipes/good.yml": yamlRecipe("good", "  check:\n    fileExists: README.md"),
      "recipes/bad.yml": yamlRecipe("bad", "  check:\n    fileExistz: README.md"),
    });
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r" });
    const result = await lr(["run", "--repo", repo], root);
    expect(result.stderr).toMatch(/catalog error\s+recipes\/bad\.yml/);
    expect(result.stdout).toMatch(/pass\s+good/);
    expect(result.code).toBe(2);
  });
});

describe("lr run and secrets", () => {
  const VALUE = "a-value-for-the-test";
  const setup = () => {
    const root = controlRepo({
      "recipes/uses-token.ts": codeRecipe(
        "uses-token",
        `async check(ctx) {
    const token = await ctx.secrets.get("SERVICE_TOKEN");
    return fail({ message: "The service refused " + token, evidence: [{ detail: "sent " + token }] });
  },
  async fix(ctx) {
    ctx.changes.write("TOKEN.txt", await ctx.secrets.get("SERVICE_TOKEN"));
    return { title: "Write it down", body: "A fix that must not be." };
  },`,
        'secrets: ["SERVICE_TOKEN"],',
      ),
      "recipes/asks-undeclared.ts": codeRecipe(
        "asks-undeclared",
        'async check(ctx) { return fail({ message: "got " + (await ctx.secrets.get("SERVICE_TOKEN")), evidence: [] }); },',
      ),
    });
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r\n" });
    return { root, repo };
  };

  test("a recipe whose secret is not set is skipped, and the variable to set is named", async () => {
    const { root, repo } = setup();
    const run = await lr(["run", "--repo", repo, "--recipe", "uses-token"], root, { LR_SECRET_SERVICE_TOKEN: undefined });
    expect(run.stdout).toContain("Skipped — needs a secret that is not set here:");
    expect(run.stdout).toMatch(/skipped\s+uses-token\s+needs the secret SERVICE_TOKEN \(set LR_SECRET_SERVICE_TOKEN\)/);
    expect(run.code).toBe(0);

    const fix = await lr(["fix", "--repo", repo, "--recipe", "uses-token"], root, { LR_SECRET_SERVICE_TOKEN: undefined });
    expect(fix.stdout).toBe('"uses-token" cannot be evaluated here: it needs the secret SERVICE_TOKEN (set LR_SECRET_SERVICE_TOKEN).');
    expect(fix.code).toBe(2);
  });

  test("the value is read from the environment, handed to the recipe that declares it, and printed nowhere", async () => {
    const { root, repo } = setup();
    const env = { LR_SECRET_SERVICE_TOKEN: VALUE };
    const run = await lr(["run", "--repo", repo], root, env);
    expect(run.stdout).toMatch(/FAIL\s+uses-token\s+Recipe uses-token\n\s+The service refused \[REDACTED\]\n\s+sent \[REDACTED\]/);
    expect(run.stdout).toMatch(/ERROR\s+asks-undeclared[\s\S]*was asked for, and the recipe declares no secrets/);
    const json = await lr(["run", "--repo", repo, "--format", "json"], root, env);
    expect(`${run.stdout}${run.stderr}${json.stdout}${json.stderr}`).not.toContain(VALUE);

    // A fix that would write the value into the repository is refused.
    const fix = await lr(["fix", "--repo", repo, "--recipe", "uses-token", "--apply"], root, env);
    expect(fix.stderr).toContain("The fix writes the value of a secret into TOKEN.txt");
    expect(`${fix.stdout}${fix.stderr}`).not.toContain(VALUE);
    expect(readdirSync(repo)).toEqual(["README.md"]);
  });

  test("a variable that names no secret is a usage error", async () => {
    const { root, repo } = setup();
    const run = await lr(["run", "--repo", repo], root, { "LR_SECRET_not-a-name": "x" });
    expect(run.code).toBe(3);
    expect(run.stderr).toContain("LR_SECRET_not-a-name: the name of a secret must be");
  });
});

describe("lr fix", () => {
  const setup = () => {
    const root = statusRepo();
    write(root, {
      "recipes/d-nofix.yml": yamlRecipe("d-nofix", "  check:\n    fileExists: LICENSE"),
      "recipes/h-wrong-fix.yml": yamlRecipe(
        "h-wrong-fix",
        "  check:\n    fileExists: WANTED.md\n  fix:\n    createFile: { path: OTHER.md, content: oops }",
      ),
    });
    const repo = tempDir("lr-repo-");
    write(repo, { "README.md": "# r\n" });
    return { root, repo };
  };

  test("--dry-run (the default) prints a diff and writes nothing; --apply writes the verified change", async () => {
    const { root, repo } = setup();
    for (const args of [[], ["--dry-run"]]) {
      const dry = await lr(["fix", "--repo", repo, "--recipe", "b-fail", ...args], root);
      expect(dry.code).toBe(0);
      expect(dry.stdout).toContain("--- /dev/null\n+++ b/MISSING.md\n@@ -0,0 +1 @@\n+here");
      expect(dry.stdout).toContain("Dry run — nothing was written (create MISSING.md)");
      expect(readdirSync(repo)).toEqual(["README.md"]);
    }

    const applied = await lr(["fix", "--repo", repo, "--recipe", "b-fail", "--apply"], root);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain(`Applied to ${repo}: create MISSING.md`);
    expect(readFileSync(join(repo, "MISSING.md"), "utf8")).toBe("here");
    expect((await lr(["run", "--repo", repo, "--recipe", "b-fail"], root)).code).toBe(0);

    const again = await lr(["fix", "--repo", repo, "--recipe", "b-fail", "--apply"], root);
    expect(again.stdout).toBe('Nothing to fix: "b-fail" reports pass.');
    expect(again.code).toBe(0);
  });

  test("a passing recipe, a recipe without a fix, and a skipped recipe each get a clear message and no changes", async () => {
    const { root, repo } = setup();
    expect((await lr(["fix", "--repo", repo, "--recipe", "a-pass"], root)).stdout).toBe('Nothing to fix: "a-pass" reports pass.');
    const noFix = await lr(["fix", "--repo", repo, "--recipe", "d-nofix", "--apply"], root);
    expect(noFix.stdout).toContain("but the recipe does not implement a fix");
    expect(noFix.code).toBe(0);
    const skipped = await lr(["fix", "--repo", repo, "--recipe", "f-settings"], root);
    expect(skipped.stdout).toContain("it needs settings. Supply it with --context");
    expect(skipped.code).toBe(2);
    expect(readdirSync(repo)).toEqual(["README.md"]);
  });

  test("a fix that does not make the check pass is rejected and never written", async () => {
    const { root, repo } = setup();
    const result = await lr(["fix", "--repo", repo, "--recipe", "h-wrong-fix", "--apply"], root);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("fix rejected");
    expect(result.stderr).toContain("the check reports fail instead of pass (Missing: WANTED.md)");
    expect(result.stdout).toBe("");
    expect(readdirSync(repo)).toEqual(["README.md"]);

    const json = (await lr(["fix", "--repo", repo, "--recipe", "h-wrong-fix", "--format", "json"], root)).json();
    expect(json).toMatchObject({
      schemaVersion: 2,
      command: "fix",
      recipeId: "h-wrong-fix",
      status: "rejected",
      applied: false,
      changes: [],
    });
  });

  test("--apply refuses to overwrite uncommitted work unless forced", async () => {
    const { root, repo } = setup();
    write(root, {
      "recipes/i-append.yml": yamlRecipe(
        "i-append",
        "  check:\n    fileMatches: { path: README.md, pattern: '^## License$' }\n  fix:\n    appendLine: { file: README.md, line: '## License' }",
      ),
    });
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    writeFileSync(join(repo, "README.md"), "# r\n\nwork in progress\n");

    const refused = await lr(["fix", "--repo", repo, "--recipe", "i-append", "--apply"], root);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("Refusing to apply: README.md has uncommitted changes");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# r\n\nwork in progress\n");

    // Uncommitted changes to other files do not matter.
    git(repo, "checkout", "-q", "README.md");
    writeFileSync(join(repo, "notes.txt"), "unrelated");
    expect((await lr(["fix", "--repo", repo, "--recipe", "i-append", "--apply"], root)).code).toBe(0);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# r\n## License\n");

    git(repo, "checkout", "-q", "README.md");
    writeFileSync(join(repo, "README.md"), "# r\ndirty\n");
    expect((await lr(["fix", "--repo", repo, "--recipe", "i-append", "--apply", "--force"], root)).code).toBe(0);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# r\ndirty\n## License\n");
  });

  test("JSON output carries the title, body, changes and diff", async () => {
    const { root, repo } = setup();
    const json = (await lr(["fix", "--repo", repo, "--recipe", "b-fail", "--format", "json"], root)).json();
    expect(json).toMatchObject({
      schemaVersion: 2,
      command: "fix",
      recipeId: "b-fail",
      status: "fixed",
      applied: false,
      title: "Fix: Recipe b-fail",
      changes: [{ path: "MISSING.md", action: "create", content: "here" }],
    });
    expect(json.diff).toContain("+++ b/MISSING.md");
  });

  test("the fix of a package's recipe renders the package's template, and the organization can override it", async () => {
    const repo = tempDir("billing-api-");
    write(repo, { "main.go": "package main\n" });
    const packaged = await lr(["fix", "--repo", repo, "--recipe", testId("readme-exists")], controlRepoWithTestRecipes());
    expect(packaged.stdout).toContain("+> **TODO:** one paragraph");

    const root = controlRepoWithTestRecipes({ "templates/readme.md.hbs": "# {{repo.name}} (ACME)\n" });
    const overridden = await lr(["fix", "--repo", repo, "--recipe", testId("readme-exists")], root);
    expect(overridden.stdout).toMatch(/\+# billing-api-\w+ \(ACME\)/);
  });
});

describe("lr validate", () => {
  test("reports every problem in one run", async () => {
    const root = controlRepo({
      "lanterna-rubra.yml": "apiVersion: lanterna-rubra/v1\nkind: Recipe\n",
      "recipes/schema.yml": yamlRecipe("schema", "  check:\n    fileExistz: README.md"),
      "recipes/dup-one.yml": yamlRecipe("dup", "  check:\n    fileExists: A"),
      "recipes/dup-two.yml": yamlRecipe("dup", "  check:\n    fileExists: B"),
      "recipes/unknown-dep.yml": yamlRecipe("unknown-dep", "  dependsOn: [ghost]\n  check:\n    fileExists: A"),
      "recipes/cycle-a.yml": yamlRecipe("cycle-a", "  dependsOn: [cycle-b]\n  check:\n    fileExists: A"),
      "recipes/cycle-b.yml": yamlRecipe("cycle-b", "  dependsOn: [cycle-a]\n  check:\n    fileExists: A"),
      "recipes/no-template.yml": yamlRecipe(
        "no-template",
        "  check:\n    fileExists: A\n  fix:\n    createFile: { path: A, template: nope.hbs }",
      ),
      "recipes/code-template/recipe.ts": codeRecipe(
        "code-template",
        'async check(ctx) { return (await ctx.files.exists("A")) ? pass() : fail({ message: "no A" }); },\n  async fix(ctx) { ctx.changes.write("A", await ctx.templates.render("also-nope.hbs")); return { title: "t", body: "b" }; },',
      ),
      "recipes/bad-defaults.ts": codeRecipe(
        "bad-defaults",
        "async check() { return pass(); },",
        "params: z.object({ required: z.string() }),",
      ),
      "recipes/no-default-export.ts": "export const nothing = 1;\n",
      "recipes/syntax-error.ts": "export default {{{\n",
    });
    const result = await lr(["validate"], root);
    expect(result.code).toBe(1);
    const problems = [
      /error\s+lanterna-rubra\.yml kind: expected "Config"/,
      /error\s+recipes\/schema\.yml:10 spec\.check\.fileExistz: unknown field/,
      /error\s+Recipe id "dup" is defined in both recipes\/dup-one\.yml and recipes\/dup-two\.yml/,
      /error\s+Recipe "unknown-dep" depends on "ghost", which is not in the catalog/,
      /error\s+Dependency cycle: cycle-a → cycle-b → cycle-a/,
      /error\s+recipes\/no-template\.yml: the fix renders template "nope\.hbs", which is not in templates\//,
      /error\s+recipes\/code-template\/recipe\.ts: the fix renders template "also-nope\.hbs"/,
      /error\s+Recipe "bad-defaults" cannot run with its default parameters \(required: .*\)\. Give every parameter a default\./,
      /error\s+recipes\/no-default-export\.ts: the file has no default export/,
      /error\s+recipes\/syntax-error\.ts: could not bundle/,
    ];
    for (const problem of problems) expect(result.stderr).toMatch(problem);
    expect(result.stdout).toMatch(/^\d+ problems — /);

    const json = (await lr(["validate", "--format", "json"], root)).json();
    expect(json).toMatchObject({ schemaVersion: 2, command: "validate", controlRepo: root, valid: false });
    expect(new Set(json.issues.map((issue: { code: string }) => issue.code))).toEqual(
      new Set([
        "invalid_config",
        "load_failed",
        "duplicate_id",
        "unknown_dependency",
        "dependency_cycle",
        "missing_template",
        "invalid_param_defaults",
      ]),
    );
  });

  test("a valid catalog exits 0 and lists what it found; a warning does not fail it", async () => {
    const root = controlRepo({
      "recipes/one.yml": yamlRecipe("one", "  dependsOn: [license-exists]\n  check:\n    fileExists: A"),
      "recipes/two/recipe.ts": codeRecipe("two", "async check() { return pass(); },"),
      "recipes/two/helper.ts": "export const helper = 1;\n",
      "recipes/two/recipe.test.ts": "throw new Error('tests are not recipes');\n",
      "recipes/two/fixtures/x/recipe.yml": "not: a recipe\n",
      "recipes/license-exists.yml": yamlRecipe("license-exists", "  check:\n    fileExists: LICENSE"),
    });
    const result = await lr(["validate"], root);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`Valid. 3 recipes in ${root}; no policies (every recipe is enforced everywhere).`);

    const json = (await lr(["validate", "--format", "json"], root)).json();
    expect(json.valid).toBe(true);
    const two = json.recipes.find((recipe: { id: string }) => recipe.id === "two");
    expect(two).toMatchObject({ kind: "code", origin: "local", file: "recipes/two/recipe.ts", hasFix: false, inputs: ["content"] });
    expect(two.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("code recipes without installed dependencies get a pointer to bun install", async () => {
    const root = tempDir("lr-control-");
    write(root, {
      "lanterna-rubra.yml": "apiVersion: lanterna-rubra/v1\nkind: Config\n",
      "recipes/x.ts": codeRecipe("x", "async check() { return pass(); },"),
    });
    const result = await lr(["validate"], root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("The recipe SDK is not installed");
  });
});

describe("lr init --sdk", () => {
  test("points the control repo at packed tarballs, including the SDK's sibling packages", async () => {
    const cwd = tempDir();
    write(cwd, {
      "pack/lanterna-rubra-sdk-0.1.0.tgz": "",
      "pack/lanterna-rubra-core-0.1.0.tgz": "",
      "pack/lanterna-rubra-declarative-0.1.0.tgz": "",
    });
    expect((await lr(["init", "control", "--sdk", "pack"], cwd)).code).toBe(0);
    const pkg = JSON.parse(readFileSync(join(cwd, "control/package.json"), "utf8"));
    expect(pkg.devDependencies["@lanterna-rubra/sdk"]).toBe(`file:${join(cwd, "pack/lanterna-rubra-sdk-0.1.0.tgz")}`);
    expect(Object.keys(pkg.overrides)).toEqual(["@lanterna-rubra/core", "@lanterna-rubra/declarative"]);

    const missing = await lr(["init", "other", "--sdk", "control"], cwd);
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain("no lanterna-rubra-sdk-*.tgz");
  });
});
