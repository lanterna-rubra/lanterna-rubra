import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

import { FakeAzureDevOps } from "@lanterna-rubra/provider-azure-devops/fake";
import { FakeGitHub } from "@lanterna-rubra/provider-github/fake";

import { controlRepoWithTestRecipes, lr, tempDir, testId, yamlRecipe } from "./helpers.ts";

const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("lr-remote-")).length;

describe("lr run --repo <url>", () => {
  let fake: FakeGitHub;
  let env: Record<string, string>;
  let root: string;

  beforeAll(() => {
    fake = new FakeGitHub({ owner: "acme" }).start();
    fake.members = ["ana", "ben"];
    fake.teams = { platform: ["ana"] };
    fake.addRepository({
      name: "tidy",
      description: "A tidy service",
      files: {
        "README.md": "# tidy",
        LICENSE: "MIT",
        ".gitignore": "node_modules\n",
        "SECURITY.md": "report here",
        ".github/workflows/ci.yml": "on: push\n",
        ".github/CODEOWNERS": "* @ana @acme/platform\n",
      },
      protection: { requiredApprovals: 1 },
      properties: { tier: "1" },
      topics: ["service"],
    });
    fake.addRepository({
      name: "messy",
      description: null,
      defaultBranch: "master",
      files: { "main.go": "package main\n", ".github/CODEOWNERS": "* @gone\n" },
    });
    fake.addRepository({ name: "hollow", empty: true });
    env = { GITHUB_TOKEN: "fake-personal-token", LR_GITHUB_API_URL: fake.url };
    // The recipes that read settings and the organization come from the tests' package of recipes.
    root = controlRepoWithTestRecipes(
      {
        "recipes/tier-one-has-owners.yml": yamlRecipe(
          "tier-one-has-owners",
          "  appliesTo:\n    attributes: { tier: '1' }\n  check:\n    fileExists: .github/CODEOWNERS",
        ),
        "recipes/add-readme.yml": yamlRecipe(
          "add-readme",
          '  check:\n    fileExists: README.md\n  fix:\n    title: Add a README\n    body: Every repository needs one.\n    createFile: { path: README.md, content: "# {{repo.name}}\\n" }',
        ),
      },
      ["tier-one-has-owners", "add-readme"],
    );
  });
  afterAll(async () => {
    await fake.stop();
  });

  test("evaluates the repository as the server would: files, settings, organization and attributes come from the provider", async () => {
    const before = leftovers();
    const result = await lr(["run", "--repo", "https://github.com/acme/tidy", "--format", "json"], root, env);
    const json = result.json();
    expect(json.repository).toMatchObject({
      path: "https://github.com/acme/tidy",
      provider: "github",
      fullName: "acme/tidy",
      defaultBranch: "main",
      headSha: fake.headSha("tidy"),
    });
    expect(json.repository.attributes).toMatchObject({ tier: "1", org: "acme", archived: false, fork: false });
    // Nothing is skipped: what a checkout lacks, the provider supplied.
    expect(json.skipped).toEqual([]);
    const status = Object.fromEntries(json.results.map((item: { recipeId: string; status: string }) => [item.recipeId, item.status]));
    expect(status).toMatchObject({
      [testId("readme-exists")]: "pass",
      [testId("default-branch-protected")]: "pass",
      [testId("default-branch-requires-review")]: "pass",
      [testId("default-branch-name")]: "pass",
      [testId("repo-has-description")]: "pass",
      [testId("codeowners-members-valid")]: "pass",
      "tier-one-has-owners": "pass",
    });
    expect(result.code).toBe(json.summary.fail > 0 ? 1 : 0);
    // Read-only: the token was used for reads alone, and the download is gone.
    expect(fake.log.every((line) => line.startsWith("GET ") || line === "POST /graphql")).toBe(true);
    expect(leftovers()).toBe(before);
  });

  test("failures, settings-based results and recipes that do not apply are reported as on a checkout", async () => {
    const result = await lr(["run", "--repo", "https://github.com/acme/messy"], root, env);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("messy  https://github.com/acme/messy  (master @ ");
    expect(result.stdout).toMatch(/FAIL\s+standard-catalog\.default-branch-protected/);
    expect(result.stdout).toMatch(/FAIL\s+standard-catalog\.default-branch-name/);
    expect(result.stdout).toMatch(/FAIL\s+standard-catalog\.codeowners-members-valid/);
    expect(result.stdout).toContain("@gone");
    expect(result.stdout).toMatch(/n\/a\s+tier-one-has-owners/);
    expect(result.stdout).not.toContain("Skipped");
  });

  test("an empty repository has no files and is still evaluated on what it has", async () => {
    const json = (await lr(["run", "--repo", "https://github.com/acme/hollow", "--format", "json"], root, env)).json();
    const status = Object.fromEntries(json.results.map((item: { recipeId: string; status: string }) => [item.recipeId, item.status]));
    expect(status[testId("readme-exists")]).toBe("fail");
    expect(json.repository.headSha ?? null).toBeNull();
  });

  test("--context and --attr still override what the provider says", async () => {
    const json = (
      await lr(
        ["run", "--repo", "https://github.com/acme/messy", "--attr", "tier=1", "--recipe", "tier-one-has-owners", "--format", "json"],
        root,
        env,
      )
    ).json();
    expect(json.results).toMatchObject([{ recipeId: "tier-one-has-owners", status: "pass" }]);
  });

  test("a token that cannot read the organization leaves those recipes skipped, with the reason", async () => {
    fake.failNext(/\/orgs\/acme\/members/, 403);
    const result = await lr(["run", "--repo", "https://github.com/acme/tidy"], root, env);
    expect(result.stdout).toContain("Skipped — needs data the token could not read:");
    expect(result.stdout).toMatch(/skipped\s+standard-catalog\.codeowners-members-valid\s+needs org/);
    fake.clearFailures();
  });

  test("problems are usage errors that say what to do", async () => {
    const cases: Array<[string[], Record<string, string>, string]> = [
      [["run", "--repo", "https://github.com/acme/tidy"], {}, "set GITHUB_TOKEN"],
      [["run", "--repo", "https://github.com/acme/ghost"], env, "acme/ghost does not exist, or the token cannot read it"],
      [["run", "--repo", "https://github.com/acme"], env, "is not the URL of a repository"],
      [["run", "--repo", "git@github.com:acme/tidy.git"], env, "is not the URL of a repository"],
      [["run", "--repo", "https://github.com/acme/tidy"], { ...env, GITHUB_TOKEN: "not-a-token" }, "--repo: "],
      // The token is never sent to a host the user did not name as their GitHub.
      [
        ["run", "--repo", "https://git.example.com/acme/tidy"],
        { GITHUB_TOKEN: "fake-personal-token" },
        "git.example.com is not github.com",
      ],
    ];
    for (const [args, extra, message] of cases) {
      const result = await lr(args, root, extra);
      expect(result.code, args.join(" ")).toBe(3);
      expect(result.stderr, args.join(" ")).toContain(message);
    }
  });

  test("lr fix --dry-run shows the verified fix for a remote repository; --apply is refused", async () => {
    const requests = fake.log.length;
    const refused = await lr(["fix", "--repo", "https://github.com/acme/messy", "--recipe", "add-readme", "--apply"], root, env);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("--apply needs a local checkout: lr never writes to a remote repository");
    expect(fake.log.length).toBe(requests);

    const before = leftovers();
    const dry = await lr(["fix", "--repo", "https://github.com/acme/messy", "--recipe", "add-readme", "--dry-run"], root, env);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("Add a README");
    expect(dry.stdout).toContain("+++ b/README.md");
    expect(dry.stdout).toContain("+# messy");
    expect(dry.stdout).toContain("Dry run — nothing was written");
    expect(fake.log.every((line) => line.startsWith("GET ") || line === "POST /graphql")).toBe(true);
    expect(leftovers()).toBe(before);
  });

  test("a local path still works as before", async () => {
    const repo = tempDir("lr-repo-");
    const result = await lr(["run", "--repo", repo, "--recipe", testId("readme-exists")], root, env);
    expect(result.code).toBe(1);
    expect(fake.log.length).toBeGreaterThan(0);
  });
});

describe("lr run --repo <url of a repository at Azure DevOps>", () => {
  let fake: FakeAzureDevOps;
  let env: Record<string, string>;
  let root: string;
  const address = (name: string) => `${fake.url}/contoso/Payments%20Platform/_git/${encodeURIComponent(name)}`;

  beforeAll(() => {
    fake = new FakeAzureDevOps({ organization: "contoso", project: "Payments Platform", tokens: { "fake-pat": { name: "me" } } }).start();
    fake.members = ["ana@example.com", "ben@example.com"];
    fake.teams = { platform: ["ana@example.com"] };
    fake.addRepository({ name: "Billing API", files: { "README.md": "# billing\n", LICENSE: "MIT" } });
    fake.protect("Billing API", 2);
    fake.addRepository({ name: "tools.git", defaultBranch: "master", files: { "main.go": "package main\n" } });
    env = { AZURE_DEVOPS_EXT_PAT: "fake-pat", LR_AZURE_DEVOPS_URL: fake.url };
    root = controlRepoWithTestRecipes(
      {
        "recipes/in-payments.yml": yamlRecipe(
          "in-payments",
          "  appliesTo:\n    attributes: { project: Payments Platform }\n  check:\n    fileExists: README.md",
        ),
      },
      ["in-payments"],
    );
  });
  afterAll(async () => {
    await fake.stop();
  });

  test("the host of the URL says which provider: files, settings, teams and the project come from Azure DevOps", async () => {
    const before = leftovers();
    const json = (await lr(["run", "--repo", address("Billing API"), "--format", "json"], root, env)).json();
    expect(json.repository).toMatchObject({
      provider: "azure-devops",
      fullName: "Payments Platform/Billing API",
      defaultBranch: "main",
      headSha: fake.branches("Billing API").main,
    });
    expect(json.repository.attributes).toMatchObject({ org: "contoso", project: "Payments Platform", archived: false, fork: false });
    expect(json.skipped).toEqual([]);
    const status = Object.fromEntries(json.results.map((item: { recipeId: string; status: string }) => [item.recipeId, item.status]));
    expect(status).toMatchObject({
      [testId("readme-exists")]: "pass",
      [testId("default-branch-protected")]: "pass",
      [testId("default-branch-requires-review")]: "pass",
      "in-payments": "pass",
    });
    // Read-only, and the download is gone.
    expect(fake.writes).toEqual([]);
    expect(leftovers()).toBe(before);
  });

  test("a name that ends in .git is the repository of that name, or the one without the ending", async () => {
    const exact = (await lr(["run", "--repo", address("tools.git"), "--format", "json"], root, env)).json();
    expect(exact.repository).toMatchObject({ fullName: "Payments Platform/tools.git", defaultBranch: "master" });
    const cloned = (await lr(["run", "--repo", address("Billing API.git"), "--format", "json"], root, env)).json();
    expect(cloned.repository.fullName).toBe("Payments Platform/Billing API");
  });

  test("problems are usage errors that say what to do", async () => {
    const cases: Array<[string[], Record<string, string>, string]> = [
      [["run", "--repo", "https://dev.azure.com/contoso/acme/_git/api"], {}, "set AZURE_DEVOPS_EXT_PAT"],
      // The token of one provider is never what another is asked with.
      [
        ["run", "--repo", "https://dev.azure.com/contoso/acme/_git/api"],
        { GITHUB_TOKEN: "fake-personal-token" },
        "set AZURE_DEVOPS_EXT_PAT",
      ],
      [["run", "--repo", address("ghost")], env, "Payments Platform/ghost does not exist, or the token cannot read it"],
      [["run", "--repo", "https://dev.azure.com/contoso/acme"], env, "is not the URL of a repository (https://dev.azure.com/"],
      [["run", "--repo", address("Billing API")], { ...env, AZURE_DEVOPS_EXT_PAT: "not-a-token" }, "--repo: "],
      [["fix", "--repo", address("Billing API"), "--recipe", "in-payments", "--apply"], env, "--apply needs a local checkout"],
    ];
    for (const [args, extra, message] of cases) {
      const result = await lr(args, root, extra);
      expect(result.code, args.join(" ")).toBe(3);
      expect(result.stderr, args.join(" ")).toContain(message);
    }
  });
});
