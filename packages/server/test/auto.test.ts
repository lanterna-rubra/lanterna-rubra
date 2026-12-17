import { afterEach, describe, expect, test } from "bun:test";

import { updateControlRepo } from "../src/testing.ts";
import { cleanup, code, config, described, type Json, license, ready, type World } from "./world.ts";

afterEach(cleanup);

/** One policy for every repository, with the fix mode of each recipe as the test wants it. */
const policy = (modes: Record<string, "auto" | "manual" | "disabled">) =>
  `apiVersion: lanterna-rubra/v1
kind: Policy
metadata:
  name: all
spec:
  recipes:
${Object.entries(modes)
  .map(([id, mode]) => `    - id: ${id}\n      enforcement: enforced\n      fix:\n        mode: ${mode}\n`)
  .join("")}`;

/** Repositories that fail both recipes of the world, named so that their order is plain. */
const failing = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ name: `r${index + 1}`, files: { "README.md": "# r\n", ".gitignore": "dist\n" } }));

/** The pull requests that are open in the fake, as `repository recipe`. */
const open = (w: World, names: string[]) =>
  names
    .flatMap((name) =>
      w.fake.git
        .pulls(name)
        .filter((pull) => pull.state === "open")
        .map((pull) => `${name} ${pull.head.replace("lanterna-rubra/", "")}`),
    )
    .sort();

const byItself = (run: Json) => run.health.remediation.byItself;

/** A world whose policy gives the fix modes, without the night that would act on them: the next night does. */
async function withPolicy(
  modes: Record<string, "auto" | "manual" | "disabled">,
  options: { repositories: number; remediation?: string; files?: Record<string, string> },
): Promise<{ w: World; names: string[] }> {
  const w = await ready({
    config: config({ mode: "read-write", ...(options.remediation ? { remediation: options.remediation } : {}) }),
    repositories: failing(options.repositories),
    ...(options.files ? { files: options.files } : {}),
  });
  await updateControlRepo(w.control, { "policies/all.yml": policy(modes) });
  return { w, names: failing(options.repositories).map((repository) => repository.name) };
}

describe("W6: the guardrails hold when pressed", () => {
  test("per run, per recipe, per repository: exactly what the limits allow, in the order that was said beforehand", async () => {
    const { w, names } = await withPolicy(
      { "has-license": "auto", "ignores-env": "auto" },
      { repositories: 5, remediation: "  maxNewPerRun: 3\n  maxNewPerRecipePerRun: 2\n  maxOpenPerRepository: 1\n" },
    );
    // With writing stopped, a night takes the policy in and opens nothing: what the next one would do can be read first.
    expect((await w.api("/remediation/pause", { body: { reason: "looking first" } })).status).toBe(200);
    const quiet = await w.night();
    expect(byItself(quiet)).toMatchObject({ asked: { auto: 0, campaign: 0 }, skipped: "Remediation is paused." });
    expect(w.fake.git.writes).toEqual([]);

    const said = (await w.api("/remediation")).body.next;
    // Ten failing pairs. The more severe recipe first, then by repository; two of one recipe, one in a repository, three in all.
    expect(said).toMatchObject({ candidates: 10, wouldOpen: 3, held: { recipe: 3, repository: 2, run: 2, campaignRate: 0, stopped: 0 } });
    expect(said.first.map((item: Json) => `${item.repository} ${item.recipeId} ${item.origin}`)).toEqual([
      "acme/r1 has-license auto",
      "acme/r2 has-license auto",
      "acme/r3 ignores-env auto",
    ]);

    await w.api("/remediation/resume", { body: {} });
    const first = await w.night();
    expect(byItself(first)).toMatchObject({ candidates: 10, asked: { auto: 3, campaign: 0 }, held: said.held });
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license", "r3 ignores-env"]);
    expect(w.writes().pull).toBe(3);
    const fixes = (await w.api("/fixes?limit=50")).body.items;
    expect(fixes.map((fix: Json) => `${fix.origin} ${fix.requestedBy} ${fix.state}`)).toEqual(Array(3).fill("auto policy:all open"));

    // The following nights open the rest, as far as a repository has room.
    const second = await w.night();
    expect(byItself(second)).toMatchObject({ asked: { auto: 2 } });
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license", "r3 ignores-env", "r4 has-license", "r5 has-license"]);
    const third = await w.night();
    expect(byItself(third)).toMatchObject({ candidates: 5, asked: { auto: 0 }, held: { repository: 5, run: 0, recipe: 0 } });
    expect(w.writes().pull).toBe(5);

    // A pull request that is merged makes room in its repository.
    w.fake.git.merge("r1", 1);
    const fourth = await w.night();
    expect(byItself(fourth)).toMatchObject({ asked: { auto: 1 } });
    expect(open(w, names)).toContain("r1 ignores-env");
    // Every fix of a night that opens by itself is in the audit log, by the policy that asked.
    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action === "fix.propose");
    expect(audit.map((entry: Json) => entry.actor)).toEqual(Array(6).fill("policy:all"));
  }, 240_000);

  test("what a night may open is counted by what it opens: a pull request of an earlier night that was merged or is updated takes none of it", async () => {
    const { w, names } = await withPolicy(
      { "has-license": "auto", "ignores-env": "manual" },
      { repositories: 6, remediation: "  maxNewPerRun: 2\n" },
    );
    expect(byItself(await w.night())).toMatchObject({ asked: { auto: 2 } });
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license"]);
    // One is merged, and the base of the other moves so that it has to be generated again.
    w.fake.git.merge("r1", 1);
    w.fake.push("r2", { "README.md": "# r2, with more to say\n" });
    const second = await w.night();
    expect(second.health.remediation.reconciled).toMatchObject({ merged: 1 });
    // Two new ones all the same: the night's limit is of what it opens.
    expect(byItself(second)).toMatchObject({ candidates: 4, asked: { auto: 2 }, held: { run: 2 } });
    expect(open(w, names)).toEqual(["r2 has-license", "r3 has-license", "r4 has-license"]);
  }, 240_000);

  test("manual and disabled open nothing by themselves; a declined pull request is not opened again", async () => {
    const { w, names } = await withPolicy({ "has-license": "auto", "ignores-env": "manual" }, { repositories: 2 });
    const first = await w.night();
    expect(byItself(first)).toMatchObject({ candidates: 2, asked: { auto: 2 }, not: { manual: 2 } });
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license"]);

    w.fake.git.close("r1", 1, "alice");
    const second = await w.night();
    expect(byItself(second)).toMatchObject({ candidates: 0, asked: { auto: 0 }, not: { cooldown: 1, underWay: 1, manual: 2 } });
    expect(w.fake.git.pulls("r1")).toHaveLength(1);

    await updateControlRepo(w.control, { "policies/all.yml": policy({ "has-license": "disabled", "ignores-env": "manual" }) });
    const third = await w.night();
    expect(byItself(third)).toMatchObject({ candidates: 0, not: { disabled: 2, manual: 2 } });
    expect(open(w, names)).toEqual([]);
  }, 240_000);

  test("dry-run mode: chosen, generated, verified and kept — and no write request is made, night after night", async () => {
    const { w } = await withPolicy(
      { "has-license": "auto", "ignores-env": "manual" },
      { repositories: 3, remediation: "  dryRun: true\n" },
    );
    const first = await w.night();
    expect(byItself(first)).toMatchObject({ candidates: 3, asked: { auto: 3 } });
    expect(first.health.remediation.fixes).toEqual({ dry_run: 3 });
    const fixes = (await w.api("/fixes?limit=50")).body.items;
    expect(fixes.map((fix: Json) => fix.state)).toEqual(["dry_run", "dry_run", "dry_run"]);
    expect((await w.api(`/fixes/${fixes[0].id}/diff`)).body.diff).toContain("+Copyright (c) the owners of");
    expect(w.fake.git.writes).toEqual([]);
    // Nothing changed: nothing is generated again.
    const second = await w.night();
    expect(byItself(second)).toMatchObject({ candidates: 0, asked: { auto: 0 }, not: { unchanged: 3 } });
    expect(w.fake.git.writes).toEqual([]);
  }, 240_000);

  test("a recipe whose fix does not hold is tried on a few repositories, not on all; it takes no place from one that works", async () => {
    const { w, names } = await withPolicy(
      { "has-license": "auto", "ignores-env": "manual", "no-effect": "auto" },
      {
        repositories: 6,
        remediation: "  maxNewPerRun: 6\n",
        // The most severe recipe of the three: its candidates are the first in the order of every run.
        files: {
          "recipes/no-effect.ts": code("no-effect", `ctx.changes.write("UNRELATED.md", "x"); ${described}`).replace(
            'severity: "low"',
            'severity: "critical"',
          ),
        },
      },
    );
    // The policy came with the recipe; the first night with it evaluates the recipe, the fixes follow.
    // Its six candidates come first and would fill the run: three are tried, three wait for them and keep
    // their places — and when the three are refused, the places are free again.
    const run = await w.night();
    expect(byItself(run)).toMatchObject({ asked: { auto: 9, campaign: 0 }, stopped: ["no-effect"], held: { stopped: 3 } });
    // Three of its fixes were refused, and it was left alone; the six places of the run went to the recipe that works.
    expect(run.health.remediation.fixes).toEqual({ open: 6, rejected: 3 });
    expect(open(w, names)).toEqual(names.map((name) => `${name} has-license`));
    const rejected = (await w.api("/fixes?state=rejected&limit=50")).body.items;
    expect(rejected.map((fix: Json) => fix.recipeId)).toEqual(["no-effect", "no-effect", "no-effect"]);
    // Refused where nothing changed since is not tried again; the others get their turn.
    const next = await w.night();
    expect(byItself(next)).toMatchObject({ candidates: 3, asked: { auto: 3 }, not: { unchanged: 3 }, stopped: ["no-effect"] });
  }, 240_000);
});

describe("GRD4: the breaker for auto mode", () => {
  const options = { repositories: 4, remediation: "  declineMinSample: 3\n  declineThreshold: 0.5\n" };

  async function tripped() {
    const made = await withPolicy({ "has-license": "auto", "ignores-env": "auto" }, options);
    const { w } = made;
    await w.night();
    expect(w.writes().pull).toBe(8);
    // Of the license pull requests people close two and merge one; one stays open.
    const number = (name: string, recipe: string) =>
      w.fake.git.pulls(name).find((pull) => pull.head === `lanterna-rubra/${recipe}`)?.number as number;
    w.fake.git.close("r1", number("r1", "has-license"), "alice");
    w.fake.git.close("r2", number("r2", "has-license"), "bob");
    w.fake.git.merge("r3", number("r3", "has-license"));
    // And a repository that is new: a candidate for both recipes.
    w.fake.addRepository({ name: "r9", files: { "README.md": "# r\n", ".gitignore": "dist\n" } });
    const run = await w.night();
    return { ...made, run };
  }

  test("declined beyond the threshold: auto is suspended for that recipe, and for no other", async () => {
    const { w, run } = await tripped();
    expect(run.health.remediation.breaker).toEqual({ tripped: ["has-license"], resumed: [] });
    expect(run.health.remediation.suspended).toMatchObject([{ recipeId: "has-license", by: "breaker", declined: 2, decided: 3 }]);
    // The new repository got the pull request of the other recipe, and not of this one.
    expect(open(w, ["r9"])).toEqual(["r9 ignores-env"]);
    expect(byItself(run).not).toMatchObject({ suspended: 1, cooldown: 2 });

    const status = (await w.api("/remediation")).body;
    expect(status.suspended).toMatchObject([
      { recipeId: "has-license", by: "breaker", reason: "2 of its 3 pull requests that were decided in the last 30 days were declined." },
    ]);
    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action.startsWith("remediation.recipe."));
    expect(audit).toMatchObject([
      { actor: "breaker", action: "remediation.recipe.suspend", resourceId: "has-license", detail: { declined: 2, decided: 3 } },
    ]);
    // A person may still ask: the breaker is about what opens by itself.
    expect((await w.fix("r9", "has-license")).state).toBe("open");
  }, 240_000);

  test("an operator resumes it, with who and why on record; what was declined before is not held against it again", async () => {
    const { w } = await tripped();
    const resumed = await w.api("/remediation/recipes/has-license/resume", { body: { reason: "the template was wrong; fixed" } });
    expect(resumed).toMatchObject({ status: 200, body: { recipeId: "has-license", changed: true } });
    expect((await w.api("/remediation")).body.suspended).toEqual([]);
    const run = await w.night();
    expect(run.health.remediation.breaker).toEqual({ tripped: [], resumed: [] });
    expect(open(w, ["r9"])).toEqual(["r9 has-license", "r9 ignores-env"]);
    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action === "remediation.recipe.resume");
    expect(audit).toMatchObject([
      { actor: "omar", resourceId: "has-license", detail: { changed: true, why: "the template was wrong; fixed" } },
    ]);
    // Resuming what is not suspended changes nothing, and says so.
    expect((await w.api("/remediation/recipes/has-license/resume", { body: {} })).body).toEqual({
      recipeId: "has-license",
      changed: false,
    });
  }, 240_000);

  test("a new version of the recipe resumes it by itself", async () => {
    const { w } = await tripped();
    await updateControlRepo(w.control, { "recipes/has-license.yml": license("2.0.0") });
    const run = await w.night();
    expect(run.health.remediation.breaker).toEqual({ tripped: [], resumed: ["has-license"] });
    expect(run.health.remediation.suspended).toEqual([]);
    expect(open(w, ["r9"])).toEqual(["r9 has-license", "r9 ignores-env"]);
    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action === "remediation.recipe.resume");
    expect(audit).toMatchObject([{ actor: "catalog", resourceId: "has-license" }]);
  }, 240_000);
});

describe("W8: campaigns", () => {
  const repositories = [...failing(5), { name: "fine", files: { "README.md": "# fine\n", LICENSE: "MIT\n", ".gitignore": ".env\n" } }];
  const names = repositories.map((repository) => repository.name);
  const campaignWorld = () => ready({ repositories });

  /** What became of a campaign's pull requests, counted in the fake and not in the engine. */
  const counted = (w: World) => {
    const pulls = names.flatMap((name) => w.fake.git.pulls(name));
    return {
      opened: pulls.length,
      merged: pulls.filter((pull) => pull.merged).length,
      declined: pulls.filter((pull) => pull.state === "closed" && !pull.merged).length,
      open: pulls.filter((pull) => pull.state === "open").length,
    };
  };

  test("at its rate, at once and every night, until every failing repository it covers has a pull request", async () => {
    const w = await campaignWorld();
    const selector = { exclude: [{ repo: "github:acme/r5" }] };
    expect((await w.api("/campaigns/coverage", { body: { recipeId: "has-license", selector } })).body).toEqual({
      recipeId: "has-license",
      covered: 5,
      failing: 4,
      candidates: 4,
    });
    const begun = await w.api("/campaigns", { body: { recipeId: "has-license", name: "Licenses everywhere", selector, rate: 2 } });
    expect(begun.status).toBe(201);
    expect(begun.body).toMatchObject({ state: "active", rate: 2, createdBy: "omar", covered: 5, failing: 4, remaining: 4 });
    const id = begun.body.id;
    // It begins at once: a run of its own, which evaluates nothing.
    await w.settle();
    const run = (await w.api(`/runs/${begun.body.runId}`)).body;
    expect(run).toMatchObject({ kind: "campaign", status: "completed", params: { campaignId: id, recipeId: "has-license" } });
    expect(byItself(run)).toMatchObject({ candidates: 4, asked: { auto: 0, campaign: 2 }, held: { campaignRate: 2 } });
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license"]);
    const fixes = (await w.api("/fixes?limit=50")).body.items;
    expect(fixes.map((fix: Json) => `${fix.origin} ${fix.requestedBy}`)).toEqual(Array(2).fill(`campaign campaign:${id}`));

    // The same campaign twice is refused; so are a recipe without a fix, and one that does not exist.
    expect((await w.api("/campaigns", { body: { recipeId: "has-license", selector, rate: 5 } })).status).toBe(409);
    expect((await w.api("/campaigns", { body: { recipeId: "nothing", rate: 5 } })).status).toBe(404);

    // Paused, a night opens nothing for it. Resumed, it goes on at once.
    expect((await w.api(`/campaigns/${id}/pause`, { body: { reason: "release week" } })).body).toMatchObject({
      state: "paused",
      changedBy: "omar",
      reason: "release week",
      remaining: 2,
    });
    await w.night();
    expect(open(w, names)).toHaveLength(2);
    const resumed = await w.api(`/campaigns/${id}/resume`, { body: {} });
    expect(resumed.body).toMatchObject({ state: "active" });
    await w.settle();
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license", "r3 has-license", "r4 has-license"]);

    // Every repository it covers has one: it is complete. The repository left out has none.
    const done = (await w.api(`/campaigns/${id}`)).body;
    expect(done).toMatchObject({
      state: "completed",
      changedBy: "engine",
      remaining: 0,
      counts: { opened: 4, open: 4, merged: 0, declined: 0 },
    });
    expect(done.endedAt).not.toBeNull();
    expect(w.fake.git.pulls("r5")).toEqual([]);

    // People decide; its figures follow, and are what a count of the pull requests gives.
    w.fake.git.merge("r1", 1);
    w.fake.git.close("r2", 1, "alice");
    await w.night();
    const after = (await w.api(`/campaigns/${id}`)).body;
    expect(after.counts).toMatchObject(counted(w));
    expect(after.counts).toMatchObject({ opened: 4, merged: 1, declined: 1, open: 2, rejected: 0 });
    expect(after.days).toHaveLength(1);
    expect(after.days[0]).toMatchObject({ opened: 4, merged: 1, declined: 1, rejected: 0 });
    expect((await w.api("/campaigns")).body.items).toMatchObject([{ id, state: "completed", counts: { opened: 4 } }]);

    const audit = (await w.api("/audit-log?limit=500")).body.items.filter((entry: Json) => entry.action.startsWith("campaign."));
    expect(audit.map((entry: Json) => `${entry.action} ${entry.actor}`).sort()).toEqual([
      "campaign.begin omar",
      "campaign.complete engine",
      "campaign.pause omar",
      "campaign.resume omar",
    ]);
  }, 240_000);

  test("a night serves campaigns within the limits of a run; cancelling opens nothing more and closes nothing", async () => {
    const w = await campaignWorld();
    const begun = await w.api("/campaigns", { body: { recipeId: "has-license", rate: 1 } });
    await w.settle();
    expect(open(w, names)).toEqual(["r1 has-license"]);
    const night = await w.night();
    expect(byItself(night)).toMatchObject({ asked: { auto: 0, campaign: 1 }, held: { campaignRate: 3 } });
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license"]);

    const cancelled = await w.api(`/campaigns/${begun.body.id}/cancel`, { body: { reason: "not this quarter" } });
    expect(cancelled.body).toMatchObject({ state: "cancelled", reason: "not this quarter", remaining: 0 });
    const mark = w.fake.git.writes.length;
    await w.night();
    expect(w.writes(mark)).toEqual({});
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license"]);
    // What is over cannot be paused, resumed or cancelled again.
    for (const change of ["pause", "resume", "cancel"])
      expect((await w.api(`/campaigns/${begun.body.id}/${change}`, { body: {} })).status).toBe(409);
    expect((await w.api("/campaigns/999")).status).toBe(404);
  }, 240_000);

  test("on a read-only installation a campaign waits, and opens nothing", async () => {
    const w = await ready({ config: config(), repositories });
    const begun = await w.api("/campaigns", { body: { recipeId: "has-license", rate: 5 } });
    expect(begun.status).toBe(201);
    await w.settle();
    const run = (await w.api(`/runs/${begun.body.runId}`)).body;
    expect(byItself(run)).toMatchObject({ skipped: "No connection can be written to.", asked: { campaign: 0 } });
    expect((await w.api(`/campaigns/${begun.body.id}`)).body).toMatchObject({ state: "active", remaining: 5, counts: { opened: 0 } });
    expect(w.fake.git.writes).toEqual([]);
  }, 240_000);
});

describe("the command line", () => {
  test("lr server campaign: say what it would cover, begin, follow, pause, resume, cancel", async () => {
    const w = await ready({ repositories: failing(4) });
    const names = failing(4).map((repository) => repository.name);
    const would = await w.lr(["server", "campaign", "start", "--recipe", "has-license", "--exclude", "github:acme/r4", "--dry-run"]);
    expect(`${would.code} ${would.stderr}`).toBe("0 ");
    expect(would.stdout).toContain("A campaign for has-license over not github:acme/r4 would cover 3 repositories.");
    expect(would.stdout).toContain("3 fail the recipe now; a pull request could be opened for 3 of them.");
    expect((await w.lr(["server", "campaign"])).stdout).toContain("No campaigns.");

    const begun = await w.lr([
      "server",
      "campaign",
      "start",
      "--recipe",
      "has-license",
      "--rate",
      "1",
      "--exclude",
      "github:acme/r4",
      "--name",
      "Licenses",
    ]);
    expect(`${begun.code} ${begun.stderr}`).toBe("0 ");
    expect(begun.stdout).toContain("campaign 1  has-license — Licenses: active, 1 a run");
    expect(begun.stdout).toContain("for: not github:acme/r4");
    expect(begun.stdout).toContain("covers 3 repositories, 3 failing now, 3 still to get a pull request");
    expect(begun.stdout).toMatch(/It begins at once, as run \d+\. Follow it with: lr server campaign show 1/);
    expect(open(w, names)).toEqual(["r1 has-license"]);

    const shown = await w.lr(["server", "campaign", "show", "1"]);
    expect(shown.stdout).toContain("pull requests: 1 opened — 0 merged, 0 declined, 1 open; 0 fixes rejected");
    expect(shown.stdout).toMatch(/^ {4}\d{4}-\d\d-\d\d {2}opened 1, merged 0, declined 0, rejected 0$/m);
    expect((await w.lr(["server", "campaign", "list"])).stdout).toMatch(
      /^ {3}1 {2}active {5}has-license {2}1 a run {2}opened 1, merged 0/m,
    );
    // What the next night would do for it is in the status of remediation.
    const status = await w.lr(["server", "remediation"]);
    expect(status.stdout).toContain("campaigns: 1 active, 0 paused");
    expect(status.stdout).toContain(
      "the next nightly run would open 1 of 2 pull requests it could — held back: 1 by the rate of their campaign",
    );
    expect(status.stdout).toContain("acme/r2  has-license  (campaign 1)");

    const paused = await w.lr(["server", "campaign", "pause", "1", "--reason", "release week"]);
    expect(paused.stdout).toContain("Paused: it opens nothing more until it is resumed.");
    expect(paused.stdout).toMatch(/paused by omar at \S+ — release week/);
    const resumed = await w.lr(["server", "campaign", "resume", "1"]);
    expect(resumed.stdout).toMatch(/Resumed: it goes on at once, as run \d+\./);
    expect(open(w, names)).toEqual(["r1 has-license", "r2 has-license"]);
    const cancelled = await w.lr(["server", "campaign", "cancel", "1"]);
    expect(cancelled.stdout).toContain("Cancelled: it opens nothing more. The pull requests that are open stay open.");
    expect(open(w, names)).toHaveLength(2);
    const again = await w.lr(["server", "campaign", "cancel", "1"]);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("Campaign 1 is cancelled: it cannot be cancelled.");

    const json = JSON.parse((await w.lr(["server", "campaign", "show", "1", "--format", "json"])).stdout);
    expect(json).toMatchObject({
      schemaVersion: 2,
      command: "server campaign",
      campaign: { id: 1, state: "cancelled", counts: { opened: 2 } },
    });
    // What is asked wrongly is a usage error, before the server is asked anything.
    for (const args of [["start"], ["start", "--recipe", "has-license"], ["show"], ["pause", "x"], ["list", "--rate", "2"], ["frobnicate"]])
      expect((await w.lr(["server", "campaign", ...args])).code).toBe(3);
  }, 240_000);

  test("lr server remediation shows a recipe that was suspended, and resumes it", async () => {
    const { w } = await withPolicy(
      { "has-license": "auto", "ignores-env": "manual" },
      { repositories: 3, remediation: "  declineMinSample: 2\n" },
    );
    await w.night();
    w.fake.git.close("r1", 1, "alice");
    w.fake.git.close("r2", 1, "alice");
    await w.night();
    const status = await w.lr(["server", "remediation"]);
    expect(status.stdout).toMatch(
      /auto is SUSPENDED for has-license \(by breaker at \S+\): 2 of its 2 pull requests that were decided in the last 30 days were declined\./,
    );
    expect(status.stdout).toContain("resume it with: lr server remediation resume --recipe has-license");
    const resumed = await w.lr(["server", "remediation", "resume", "--recipe", "has-license", "--reason", "fixed the template"]);
    expect(resumed.stdout).toContain("Resumed: has-license opens pull requests by itself again.");
    expect(resumed.stdout).not.toContain("SUSPENDED");
    expect((await w.lr(["server", "remediation", "resume", "--recipe", "has-license"])).stdout).toContain(
      "has-license was not suspended: nothing changed.",
    );
    expect((await w.lr(["server", "remediation", "pause", "--recipe", "has-license"])).code).toBe(3);
  }, 240_000);
});

describe("ATT4, EP5: what the rest of the API says of fixes", () => {
  test("the day's snapshot counts the pull requests; a finding knows its fix; a recipe has its funnel", async () => {
    const { w } = await withPolicy({ "has-license": "auto", "ignores-env": "manual" }, { repositories: 3 });
    await w.night();
    const id = await w.repositoryId("r1");
    // While they are open.
    const open3 = (await w.api("/findings?recipe=has-license")).body.items;
    // Findings are listed by when they opened, and the three opened in one run: whichever job ended first.
    expect(
      open3.map((finding: Json) => `${finding.repository} ${finding.fixAvailable} ${finding.fix?.state} ${finding.fix?.origin}`).sort(),
    ).toEqual(["acme/r1 true open auto", "acme/r2 true open auto", "acme/r3 true open auto"]);
    expect(open3.find((finding: Json) => finding.repository === "acme/r1").fix.pullRequest).toEqual({
      number: 1,
      url: "https://github.com/acme/r1/pull/1",
    });
    expect((await w.api(`/repositories/${id}`)).body.openPullRequests).toBe(1);
    expect((await w.api("/rollups?dimension=all")).body.items[0].metrics.fixes).toEqual({
      opened: 3,
      merged: 0,
      declined: 0,
      open: 3,
      mergeSeconds: 0,
      fixedByPullRequest: 0,
    });

    // One is merged, one declined; a third finding is fixed by hand.
    w.fake.git.merge("r1", 1);
    w.fake.git.close("r2", 1, "alice");
    await w.night();
    const all = (await w.api("/rollups?dimension=all")).body.items[0].metrics;
    expect(all.fixes).toMatchObject({ opened: 3, merged: 1, declined: 1, open: 1, fixedByPullRequest: 1 });
    expect(all.fixed).toBe(1);
    const recipeDay = (await w.api("/recipes/has-license/trend")).body.items.at(-1);
    expect(recipeDay.metrics.fixes).toMatchObject({ opened: 3, merged: 1, declined: 1, open: 1, fixedByPullRequest: 1 });
    const other = (await w.api("/recipes/ignores-env/trend")).body.items.at(-1);
    expect(other.metrics.fixes).toEqual({ opened: 0, merged: 0, declined: 0, open: 0, mergeSeconds: 0, fixedByPullRequest: 0 });
    const repositoryDay = (await w.api(`/repositories/${id}/trend`)).body.items.at(-1);
    expect(repositoryDay.metrics.fixes).toMatchObject({ opened: 1, merged: 1, declined: 0, open: 0, fixedByPullRequest: 1 });

    const closed = (await w.api(`/findings?recipe=has-license&state=closed`)).body.items;
    expect(closed).toMatchObject([
      {
        repository: "acme/r1",
        closeReason: "fixed",
        fix: { state: "merged" },
        fixedByPullRequest: { number: 1, url: "https://github.com/acme/r1/pull/1" },
      },
    ]);
    const declined = (await w.api("/findings?declined=true")).body.items;
    expect(declined.map((finding: Json) => finding.repository)).toEqual(["acme/r2"]);
    expect(declined[0].declinedUntil).not.toBeNull();
    expect(declined[0].fix).toMatchObject({ state: "declined" });
    expect((await w.api("/findings?declined=false&recipe=has-license")).body.items.map((finding: Json) => finding.repository)).toEqual([
      "acme/r3",
    ]);
    // Both recipes of this world have a fix.
    expect((await w.api("/findings?fixAvailable=false")).body.items).toEqual([]);
    expect((await w.api("/findings/summary?fixAvailable=true")).body.total).toBe(5);
    expect((await w.api("/findings/summary?declined=true")).body.total).toBe(1);

    const funnel = (await w.api("/recipes/has-license/fixes")).body;
    expect(funnel).toMatchObject({
      recipeId: "has-license",
      hasFix: true,
      byState: { merged: 1, declined: 1, open: 1 },
      opened: 3,
      merged: 1,
      declined: 1,
      open: 1,
      rejected: 0,
      mergeRate: 0.5,
      fixedByPullRequest: 1,
      fixedOtherwise: 0,
      lastThirtyDays: { merged: 1, declined: 1 },
      suspended: null,
      campaigns: [],
    });
    expect(funnel.meanSecondsToMerge).toBeGreaterThanOrEqual(0);
    expect((await w.api("/recipes/nothing/fixes")).status).toBe(404);
  }, 240_000);
});
