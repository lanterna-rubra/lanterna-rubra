import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { MemoryProvider } from "@lanterna-rubra/core";
import { sql } from "kysely";

import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";

const README_RECIPE = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: has-readme
  version: 1.0.0
  title: Repository has a README
  description: Every repository needs a README.
  severity: medium
spec:
  check:
    fileExists: README.md
`;
const DESCRIPTION_RECIPE = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: has-description
  version: 1.0.0
  title: Repository has a description
  description: Every repository needs a description.
  severity: low
spec:
  check:
    setting: { path: description, exists: true }
`;
const OWNERS_RECIPE = `export default {
  id: "owners-are-members",
  version: "1.0.0",
  title: "Owners are members",
  description: "Everyone in OWNERS is a member of the organization.",
  severity: "high",
  inputs: ["content", "org"],
  dependsOn: ["has-readme"],
  appliesTo: { fileExists: "OWNERS" },
  async check(ctx) {
    const owners = (await ctx.files.read("OWNERS")).split("\\n").map((line) => line.trim()).filter(Boolean);
    const missing = [];
    for (const owner of owners) if (!(await ctx.org.exists(owner))) missing.push(owner);
    return missing.length === 0 ? { status: "pass" } : { status: "fail", message: missing.join(", ") + " left the organization", evidence: missing.map((m) => ({ path: "OWNERS", detail: m })) };
  },
};
`;

describe("a run, end to end, over an in-memory provider", () => {
  let provider: MemoryProvider;
  let control: string;
  let installation: TestInstallation;

  const states = async () =>
    Object.fromEntries(
      (
        await installation.db
          .selectFrom("result_state")
          .innerJoin("repository", "repository.id", "result_state.repository_id")
          .select(["repository.name", "result_state.recipe_id", "result_state.effective_status"])
          .execute()
      ).map((row) => [`${row.name}/${row.recipe_id}`, row.effective_status]),
    );
  const evaluationsOf = async (runId: number) =>
    (
      await installation.db
        .selectFrom("evaluation")
        .innerJoin("repository", "repository.id", "evaluation.repository_id")
        .select(["repository.name", "evaluation.recipe_id"])
        .where("run_id", "=", runId)
        .orderBy("repository.name")
        .orderBy("evaluation.recipe_id")
        .execute()
    ).map((row) => `${row.name}/${row.recipe_id}`);
  const health = (run: { health: Record<string, unknown> }) =>
    run.health as {
      repositories: Record<string, number>;
      pairs: Record<string, number>;
      downloads: number;
      evaluations: Record<string, number>;
      confirmed: number;
      inconsistencies: unknown[];
      apiCalls: Record<string, Record<string, number>>;
    };

  beforeAll(async () => {
    provider = new MemoryProvider("acme", {
      directory: { members: ["dana", "noa"], teams: { platform: ["dana"] } },
      repositories: [
        {
          name: "api",
          files: { "README.md": "# api", OWNERS: "dana\nnoa\n" },
          settings: { visibility: "private", description: "The API" } as never,
        },
        { name: "web", files: { "index.html": "<html>" }, settings: { visibility: "private" } as never },
        { name: "docs", files: { "README.md": "# docs" }, settings: { visibility: "public", description: "Docs" } as never },
        { name: "old", files: { "README.md": "old" }, archived: true },
      ],
    });
    control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\n"),
      "recipes/has-readme.yml": README_RECIPE,
      "recipes/has-description.yml": DESCRIPTION_RECIPE,
      "recipes/owners-are-members.ts": OWNERS_RECIPE,
    });
    installation = await testInstallation({ control, kit: providerKit({ main: provider }) });
  }, 120_000);
  afterAll(async () => {
    await installation.close();
    await rm(control, { recursive: true, force: true });
  });

  test("the first run evaluates every in-scope repository and stores every status", async () => {
    const run = await installation.run();
    expect(run).toMatchObject({ status: "completed", error: null });
    expect(await states()).toEqual({
      "api/has-readme": "pass",
      "api/has-description": "pass",
      "api/owners-are-members": "pass",
      "web/has-readme": "fail",
      "web/has-description": "fail",
      "web/owners-are-members": "blocked",
      "docs/has-readme": "pass",
      "docs/has-description": "pass",
      "docs/owners-are-members": "not_applicable",
    });
    expect(health(run).repositories).toEqual({ inScope: 3, planned: 3, evaluated: 3, failed: 0, carriedForward: 0 });
    expect(health(run).pairs).toEqual({ total: 9, stale: 9, carriedForward: 0, retired: 0 });
    expect(health(run).apiCalls.main).toMatchObject({ "content.archive": 3, token: 3 });
    expect(Object.keys(run.stages).sort()).toEqual(["catalog", "evaluate", "finalize", "inventory", "plan", "remediate", "resolve"]);
    expect(Object.values(run.stages).every((stage) => stage.finishedAt !== undefined)).toBe(true);
    // The archived repository is in the inventory, out of scope, with the reason.
    expect(
      await installation.db.selectFrom("repository").select(["in_scope", "excluded_reason"]).where("name", "=", "old").executeTakeFirst(),
    ).toEqual({ in_scope: false, excluded_reason: "archived" });
    // Workspaces do not outlive their jobs.
    expect([...new Bun.Glob("job-*").scanSync({ cwd: installation.workDir, onlyFiles: false })]).toEqual([]);
  }, 60_000);

  test("every stored result names its commit, its recipe digest and its run", async () => {
    const rows = await installation.db.selectFrom("result_state").select(["head_sha", "recipe_digest", "run_id", "fingerprint"]).execute();
    expect(
      rows.every(
        (row) =>
          /^[0-9a-f]{40}$/.test(row.head_sha ?? "") &&
          /^[0-9a-f]{64}$/.test(row.recipe_digest) &&
          row.run_id > 0 &&
          row.fingerprint.length === 64,
      ),
    ).toBe(true);
    const transitions = await installation.db
      .selectFrom("result_transition")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirst();
    expect(transitions).toEqual({ n: 9 });
  });

  test("a second run with nothing changed evaluates nothing and downloads nothing", async () => {
    const before = { ...provider.requests };
    const run = await installation.run();
    expect(run.status).toBe("completed");
    expect(await evaluationsOf(run.id)).toEqual([]);
    expect(health(run).repositories).toMatchObject({ planned: 0, evaluated: 0, carriedForward: 3 });
    expect(health(run).pairs).toEqual({ total: 9, stale: 0, carriedForward: 9, retired: 0 });
    expect(provider.requests["content.archive"]).toBe(before["content.archive"]);
    expect(provider.requests.token).toBe(before.token);
    expect((run.stages.catalog?.detail as { built: boolean } | undefined)?.built).toBe(false);
  }, 60_000);

  test("after a push, only that repository is evaluated — and only recipes that read content", async () => {
    provider.push("web", { "README.md": "# web" });
    const run = await installation.run();
    expect(await evaluationsOf(run.id)).toEqual(["web/has-readme", "web/owners-are-members"]);
    expect(await states()).toMatchObject({
      "web/has-readme": "pass",
      "web/owners-are-members": "not_applicable",
      "web/has-description": "fail",
    });
    expect(health(run).downloads).toBe(1);
  }, 60_000);

  test("after a settings change, only recipes that read settings are evaluated, and nothing is downloaded", async () => {
    const downloads = provider.requests["content.archive"];
    provider.update("web", { settings: { visibility: "private", description: "The web site" } as never });
    const run = await installation.run();
    expect(await evaluationsOf(run.id)).toEqual(["web/has-description"]);
    expect(provider.requests["content.archive"]).toBe(downloads);
    expect((await states())["web/has-description"]).toBe("pass");
  }, 60_000);

  test("after a membership change, only recipes that declare `org` are evaluated — with what they depend on", async () => {
    provider.directory = { members: ["dana"], teams: { platform: ["dana"] } };
    const run = await installation.run();
    // has-readme is re-evaluated as a dependency, and must reproduce its stored result.
    expect(await evaluationsOf(run.id)).toEqual([
      "api/has-readme",
      "api/owners-are-members",
      "docs/has-readme",
      "docs/owners-are-members",
      "web/has-readme",
      "web/owners-are-members",
    ]);
    expect(health(run).pairs.stale).toBe(3);
    expect(health(run).inconsistencies).toEqual([]);
    expect(await states()).toMatchObject({ "api/owners-are-members": "fail", "docs/owners-are-members": "not_applicable" });
    const state = await installation.db
      .selectFrom("result_state")
      .select(["message", "evidence"])
      .where("recipe_id", "=", "owners-are-members")
      .where("effective_status", "=", "fail")
      .executeTakeFirst();
    expect(state).toEqual({ message: "noa left the organization", evidence: [{ path: "OWNERS", detail: "noa" }] });
  }, 60_000);

  test("after a recipe changes, only that recipe is evaluated, on every repository", async () => {
    await updateControlRepo(control, { "recipes/has-description.yml": DESCRIPTION_RECIPE.replace("version: 1.0.0", "version: 1.1.0") });
    const run = await installation.run();
    expect((run.stages.catalog?.detail as { built: boolean } | undefined)?.built).toBe(true);
    expect(await evaluationsOf(run.id)).toEqual(["api/has-description", "docs/has-description", "web/has-description"]);
    expect(health(run).downloads).toBe(0);
  }, 60_000);

  test("a full run re-evaluates everything and finds no cache inconsistency", async () => {
    const verified = async () =>
      (await installation.db.selectFrom("result_state").select("evaluated_at").execute()).map((row) => row.evaluated_at.getTime());
    const before = Math.max(...(await verified()));
    const run = await installation.run("full");
    // CO6, S16: everything was looked at, and everything was as stored. That is nine
    // confirmations — each result verified anew — and not nine records saying "still the same".
    expect(health(run).repositories).toMatchObject({ evaluated: 3 });
    expect(health(run).confirmed).toBe(9);
    expect(health(run).evaluations).toEqual({});
    expect(await evaluationsOf(run.id)).toEqual([]);
    expect((await verified()).every((at) => at > before)).toBe(true);
    expect(health(run).inconsistencies).toEqual([]);
    expect(health(run).pairs).toEqual({ total: 9, stale: 9, carriedForward: 0, retired: 0 });
    // Nothing changed, so no status changed: the history is where it was.
    const changed = await installation.db
      .selectFrom("result_transition")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("run_id", "=", run.id)
      .executeTakeFirst();
    expect(changed).toEqual({ n: 0 });
  }, 60_000);

  test("a stored result that no longer matches reality is reported as a cache inconsistency", async () => {
    // Corrupt one stored status without touching its fingerprint: exactly what a bug in
    // carry-forward would look like.
    await sql`update result_state set raw_status = 'fail', effective_status = 'fail' where recipe_id = 'has-readme' and repository_id = (select id from repository where name = 'docs')`.execute(
      installation.db,
    );
    const run = await installation.run("full");
    // What a full run found to be otherwise than stored is recorded; the rest is confirmed.
    expect(await evaluationsOf(run.id)).toEqual(["docs/has-readme"]);
    expect(health(run).confirmed).toBe(8);
    expect(health(run).inconsistencies).toEqual([{ recipeId: "has-readme", count: 1 }]);
    expect((await states())["docs/has-readme"]).toBe("pass");
    expect(installation.logs.some((line) => String(line.message).startsWith("cache inconsistency") && line.recipe === "has-readme")).toBe(
      true,
    );
  }, 60_000);

  test("rescanning one repository evaluates all of its recipes and nothing else", async () => {
    const id = (await installation.db.selectFrom("repository").select("id").where("name", "=", "api").executeTakeFirstOrThrow()).id;
    const run = await installation.run("rescan", { repositoryId: id });
    expect(await evaluationsOf(run.id)).toEqual(["api/has-description", "api/has-readme", "api/owners-are-members"]);
  }, 60_000);

  test("running one recipe everywhere evaluates it and what depends on it", async () => {
    const run = await installation.run("recipe", { recipeId: "has-description" });
    expect(await evaluationsOf(run.id)).toEqual(["api/has-description", "docs/has-description", "web/has-description"]);
  }, 60_000);

  test("a renamed repository keeps its results and history; a deleted one keeps them too, out of scope", async () => {
    const before = await installation.db.selectFrom("repository").select(["id", "name"]).execute();
    provider.rename("docs", "handbook");
    provider.remove("web");
    const run = await installation.run();
    expect(run.status).toBe("completed");
    const after = await installation.db
      .selectFrom("repository")
      .select(["id", "name", "in_scope", "excluded_reason"])
      .orderBy("id")
      .execute();
    const idOf = (name: string) => before.find((row) => row.name === name)?.id;
    expect(after.find((row) => row.id === idOf("docs"))).toMatchObject({ name: "handbook", in_scope: true });
    expect(after.find((row) => row.id === idOf("web"))).toMatchObject({ name: "web", in_scope: false, excluded_reason: "deleted" });
    const kept = await installation.db
      .selectFrom("result_state")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("repository_id", "=", idOf("web") as number)
      .executeTakeFirst();
    expect(kept).toEqual({ n: 3 });
    // A new name is a change in what recipes see of the repository: its results are refreshed.
    expect((await evaluationsOf(run.id)).every((pair) => pair.startsWith("handbook/"))).toBe(true);
  }, 60_000);

  test("an invalid catalog fails the run in stage 1 and changes nothing", async () => {
    const snapshot = await states();
    await updateControlRepo(control, { "recipes/broken.yml": "apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata:\n  id: broken\n" });
    const run = await installation.run();
    expect(run.status).toBe("failed");
    expect(run.stage).toBe("catalog");
    expect(run.error).toContain("recipes/broken.yml");
    expect(await states()).toEqual(snapshot);
    await updateControlRepo(control, { "recipes/broken.yml": null });
    expect((await installation.run()).status).toBe("completed");
  }, 60_000);
});
