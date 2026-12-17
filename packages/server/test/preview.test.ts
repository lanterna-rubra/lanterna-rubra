/** `lr preview` (W10): a recipe from a ref of the control repo, tried everywhere, with nothing recorded. */
import { afterEach, describe, expect, test } from "bun:test";

import { sql } from "kysely";

import { updateControlRepo } from "../src/testing.ts";
import { cleanup, code, described, type Json, type World, world } from "./world.ts";

afterEach(cleanup);

async function git(root: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(
    ["git", "-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: root } },
  );
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

/** A recipe the catalog does not have: a repository has a README that says what it is. */
const hasTitle = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: readme-has-title
  version: 1.0.0
  title: The README starts with a title
  description: A README begins with the name of what it describes.
  severity: low
spec:
  check:
    fileMatches:
      path: README.md
      pattern: '^# (api|docs)'
  failureMessage: The README has no title we know.
`;

/** `ignores-env` as somebody means to tighten it: `dist` has to be ignored as well. */
const stricter = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ignores-env
  version: 2.0.0
  title: Local environment files are ignored
  description: A .env file never belongs in version control.
  severity: medium
spec:
  check:
    fileMatches:
      path: .gitignore
      pattern: '^dist$'
  fix:
    title: Ignore dist
    body: Adds dist to .gitignore.
    appendLine:
      file: .gitignore
      line: dist
`;

/**
 * A world whose control repo is under version control, with a branch `try` that has a new
 * recipe, a changed one, and one whose fix does not hold. The working directory is `main`.
 */
async function versioned(): Promise<World> {
  const w = await world();
  await git(w.control, "init", "-q", "-b", "main");
  await git(w.control, "add", "-A");
  await git(w.control, "commit", "-q", "-m", "The catalog");
  await git(w.control, "checkout", "-q", "-b", "try");
  await updateControlRepo(w.control, {
    "recipes/readme-has-title.yml": hasTitle,
    "recipes/ignores-env.yml": stricter,
    "recipes/no-fix.ts": code("no-fix", `await ctx.changes.write("OTHER", "x\\n");\n${described}`),
  });
  await git(w.control, "add", "-A");
  await git(w.control, "commit", "-q", "-m", "Try a few recipes");
  await git(w.control, "checkout", "-q", "main");
  await w.night("full");
  return w;
}

/** Everything a status, a finding, a score or a trend is read from — row for row. */
const RECORDED = [
  ["result_state", "repository_id, recipe_id"],
  ["result_transition", "id"],
  ["evaluation", "id"],
  ["finding", "id"],
  ["repository_score", "repository_id"],
  ["repo_score_daily", "day, repository_id"],
  ["rollup_daily", "day, dimension, value"],
  ["recipe_daily", "day, recipe_id"],
  ["run_recipe_stat", "run_id, recipe_id"],
  ["recipe", "id"],
  ["exemption", "id"],
  ["repository", "id"],
] as const;

async function recorded(w: World): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [table, order] of RECORDED) {
    const rows = await sql`select * from ${sql.table(table)} order by ${sql.raw(order)}`.execute(w.installation.db);
    out[table] = JSON.stringify(rows.rows);
  }
  // A preview that verifies fixes leaves attempts that were never anybody's fix: those apart, none.
  const attempts = await sql`select * from fix_attempt where not preview_only order by id`.execute(w.installation.db);
  out.fix_attempt = JSON.stringify(attempts.rows);
  const events = await sql`
    select fix_event.* from fix_event join fix_attempt on fix_attempt.id = fix_event.attempt_id
    where not fix_attempt.preview_only order by fix_event.id`.execute(w.installation.db);
  out.fix_event = JSON.stringify(events.rows);
  return out;
}

async function preview(w: World, body: Record<string, unknown>): Promise<Json> {
  const begun = await w.api("/previews", { body });
  expect(`${begun.status} ${begun.body.error?.message ?? ""}`).toBe("202 ");
  expect(begun.body).toMatchObject({ status: "pending", report: null });
  await w.settle();
  return (await w.api(`/previews/${begun.body.id}`)).body;
}

describe("lr preview (W10)", () => {
  test("a recipe from a branch is evaluated everywhere, and no stored row changes", async () => {
    const w = await versioned();
    const before = await recorded(w);
    const status = (await w.api("/status")).body;
    const versions = (await w.api("/catalog-versions")).body.items.length;
    const recipes = (await w.api("/recipes")).body.items.map((item: Json) => item.id);

    // A recipe that is new at the branch: api and docs pass, web fails.
    const fresh = await preview(w, { recipeId: "readme-has-title", ref: "try" });
    expect(fresh).toMatchObject({
      status: "completed",
      ref: "try",
      error: null,
      report: {
        recipe: { title: "The README starts with a title", isNew: true, changed: false, hasFix: false },
        repositories: { inScope: 3, applied: 3, evaluated: 3, failed: 0, sampled: false },
        byStatus: { pass: 2, fail: 1 },
        newlyFailing: 1,
        newlyPassing: 0,
        notEvaluatedBefore: 3,
        fixes: null,
      },
    });
    expect(fresh.commit).toBe(await git(w.control, "rev-parse", "try"));

    // A recipe that the branch changes: stored, api and web fail it and docs passes; as changed,
    // web passes, api still fails and docs fails.
    const changed = await preview(w, { recipeId: "ignores-env", ref: "try" });
    expect(changed.report).toMatchObject({
      recipe: { version: "2.0.0", isNew: false, changed: true, hasFix: true },
      byStatus: { pass: 1, fail: 2 },
      newlyFailing: 1,
      newlyPassing: 1,
      notEvaluatedBefore: 0,
    });
    const results = (await w.api(`/previews/${changed.id}/results`)).body.items;
    expect(results.map((item: Json) => `${item.repository} ${item.storedStatus} -> ${item.status} ${item.change}`)).toEqual([
      "acme/api fail -> fail same",
      "acme/docs pass -> fail newly_failing",
      "acme/web fail -> pass newly_passing",
    ]);
    const failing = (await w.api(`/previews/${changed.id}/results?change=newly_failing`)).body.items;
    expect(failing.map((item: Json) => item.repository)).toEqual(["acme/docs"]);

    // Nothing that is recorded has changed, and the catalog is the one it was.
    expect(await recorded(w)).toEqual(before);
    const after = (await w.api("/status")).body;
    expect(after.activeCatalogVersionId).toBe(status.activeCatalogVersionId);
    expect((await w.api("/catalog-versions")).body.items.length).toBe(versions);
    expect((await w.api("/recipes")).body.items.map((item: Json) => item.id)).toEqual(recipes);
    expect((await w.api("/recipes/readme-has-title")).status).toBe(404);
    expect(w.writes()).toEqual({});

    // And the night after is the night it would have been: the catalog of the working directory,
    // nothing to evaluate again, no finding opened or closed.
    const night = await w.night();
    expect(night.catalog_version_id).toBe(status.activeCatalogVersionId);
    expect(night.stages.plan.detail.jobs).toBe(0);
    const later = await recorded(w);
    for (const table of ["result_state", "result_transition", "finding", "repository_score", "recipe"])
      expect(later[table]).toBe(before[table] as string);

    // Previews are listed, newest first, and audited.
    const list = (await w.api("/previews")).body.items;
    expect(list.map((item: Json) => item.recipeId)).toEqual(["ignores-env", "readme-has-title"]);
    expect((await w.api("/previews?recipe=ignores-env")).body.items).toHaveLength(1);
    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action === "preview.begin");
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ actor: "omar", resourceType: "preview" });
  }, 120_000);

  test("the fix of the recipe is tried on the failures, and nothing is delivered", async () => {
    const w = await versioned();
    const before = await recorded(w);
    const next = (await w.api("/remediation")).body.next;

    const held = await preview(w, { recipeId: "ignores-env", ref: "try", fixes: 10 });
    expect(held.report).toMatchObject({ byStatus: { pass: 1, fail: 2 }, fixes: { tried: 2, verified: 2 } });

    const broken = await preview(w, { recipeId: "no-fix", ref: "try", fixes: 2 });
    expect(broken.report).toMatchObject({
      recipe: { isNew: true, hasFix: true },
      byStatus: { fail: 3 },
      newlyFailing: 3,
      fixes: { tried: 2, verified: 0 },
    });
    const results = (await w.api(`/previews/${broken.id}/results`)).body.items;
    expect(results.map((item: Json) => item.fixVerified).sort()).toEqual([false, false, null]);
    expect(results.find((item: Json) => item.fixVerified === false).fixReason).toContain("the check reports fail instead of pass");

    expect(w.writes()).toEqual({});
    expect(await recorded(w)).toEqual(before);
    // What the preview tried is nobody's fix: no list shows it as one that is under way or was opened.
    expect((await w.api("/fixes?state=open")).body.items).toEqual([]);
    expect((await w.api("/remediation")).body.next).toEqual(next);
  }, 120_000);

  test("a sample, a selector, and the things that cannot be previewed", async () => {
    const w = await versioned();
    const before = await recorded(w);

    const sample = await preview(w, { recipeId: "ignores-env", ref: "try", sample: 2 });
    expect(sample.report.repositories).toMatchObject({ applied: 3, evaluated: 2, sampled: true });

    const one = await preview(w, {
      recipeId: "ignores-env",
      ref: "try",
      selector: { exclude: [{ repo: "github:acme/api" }, { repo: "github:acme/web" }] },
    });
    expect(one.report).toMatchObject({ repositories: { applied: 1, evaluated: 1, sampled: false }, byStatus: { fail: 1 } });

    // Without a ref: the control repo as the server tracks it — the recipe as the catalog has it.
    const same = await preview(w, { recipeId: "ignores-env" });
    expect(same.report).toMatchObject({ recipe: { isNew: false, changed: false }, newlyFailing: 0, newlyPassing: 0 });

    const noRef = await preview(w, { recipeId: "ignores-env", ref: "no-such-branch" });
    expect(noRef).toMatchObject({ status: "failed", report: null });
    expect(noRef.error).toContain('no branch, tag or commit "no-such-branch"');

    const noRecipe = await preview(w, { recipeId: "readme-has-title", ref: "main" });
    expect(noRecipe.status).toBe("failed");
    expect(noRecipe.error).toContain('has no recipe "readme-has-title"');

    expect((await w.api("/previews", { body: { recipeId: "ignores-env", ref: "--upload-pack=x" } })).status).toBe(400);
    expect((await w.api("/previews", { body: { recipeId: "ignores-env", fixes: 51 } })).status).toBe(400);
    expect((await w.api("/previews/9999")).status).toBe(404);

    expect(await recorded(w)).toEqual(before);
    // A preview that failed is not a failed night: the server is as healthy as it was.
    const status = (await w.api("/status")).body;
    expect(status.activeCatalogVersionId).not.toBeNull();
    expect(status.lastFinishedRun).toMatchObject({ kind: "full", status: "completed" });

    // Previews are kept for `retention.previewDays`, a week unless the control repo says otherwise.
    await sql`update preview set created_at = now() - interval '8 days' where id <= 2`.execute(w.installation.db);
    const kept = (await w.api("/previews")).body.items.length;
    const night = await w.night();
    expect(night.stages.finalize.detail.previewsPruned).toBe(2);
    expect((await w.api("/previews")).body.items).toHaveLength(kept - 2);
    expect((await w.api("/previews/1/results")).status).toBe(404);
  }, 120_000);

  test("the command line follows a preview and prints its report", async () => {
    const w = await versioned();
    const before = await recorded(w);

    const text = await w.lr(["preview", "--recipe", "ignores-env", "--ref", "try", "--fixes", "5"]);
    expect(`${text.code} ${text.stderr}`).toBe("0 ");
    expect(text.stdout).toContain("ignores-env at try (");
    expect(text.stdout).toContain("changed: the catalog has another version of it");
    expect(text.stdout).toContain("applied to 3 of 3 repositories in scope; evaluated on 3");
    expect(text.stdout).toContain("pass 1, fail 2");
    expect(text.stdout).toContain("would newly fail: 1   would newly pass: 1");
    expect(text.stdout).toMatch(/fail {2}acme\/docs/);
    expect(text.stdout).toMatch(/pass {2}acme\/web/);
    expect(text.stdout).toContain("fix: held on 2 of the 2 failures it was tried on");
    expect(text.stdout).toContain("Nothing was recorded.");

    const json = await w.lr(["preview", "--recipe", "readme-has-title", "--ref", "try", "--format", "json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed).toMatchObject({ command: "preview", preview: { status: "completed", report: { newlyFailing: 1 } } });
    expect(parsed.newlyFailing.map((item: Json) => item.repository)).toEqual(["acme/web"]);

    const missing = await w.lr(["preview", "--recipe", "ignores-env", "--ref", "nowhere"]);
    expect(missing.code).toBe(2);
    expect(missing.stdout).toContain("FAILED");
    expect(missing.stdout).toContain('no branch, tag or commit "nowhere"');

    const usage = await w.lr(["preview"]);
    expect(usage.code).not.toBe(0);
    expect(usage.stderr).toContain("--recipe");

    expect(await recorded(w)).toEqual(before);
  }, 120_000);

  test("a control repo that is not under version control has no refs to preview", async () => {
    const w = await world();
    await w.night("full");
    const made = await preview(w, { recipeId: "ignores-env", ref: "main" });
    expect(made.status).toBe("failed");
    expect(made.error).toContain("is not a git repository");
    // Without a ref it can still be asked what the catalog's own recipe finds.
    const same = await preview(w, { recipeId: "ignores-env" });
    expect(same.report).toMatchObject({ byStatus: { pass: 1, fail: 2 }, newlyFailing: 0 });
  }, 120_000);
});
