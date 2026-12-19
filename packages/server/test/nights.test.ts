/**
 * Thirty nights of auto mode (M3 W7).
 *
 * An estate of thirty repositories, two recipes in `auto`, a third that only a campaign asks
 * for, and people: every day some of them merge a pull request of the engine, close one, push
 * a commit of their own to its branch, fix the finding by hand, edit the file the fix would
 * edit, or break something that was fine. An operator begins a campaign, pauses it, lets it go
 * on, and resumes a recipe the breaker suspended.
 *
 * After every run, what the engine stored is compared with a computation made here — which
 * pull requests exist and in which state, what each limit let through and what it held back,
 * which recipes are suspended, and every figure of the funnel — from what this file knows the
 * people did, sharing no code with the engine. The provider is asked too: the pull requests
 * that exist in the fake are the ones this file expects.
 *
 * Time is simulated, and lies in the past: a night is a day after the one before, people act
 * at midday. Whatever the server stamps by the clock it is given follows; leases and queues
 * follow the system clock, as they must.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { calendarDay } from "@lanterna-rubra/core";
import { sql } from "kysely";

import { resumeRecipe } from "../src/remediation/breaker.ts";
import { updateControlRepo } from "../src/testing.ts";
import { cleanup, config, type Json, ready } from "./world.ts";

afterEach(cleanup);

// ---- What the installation is told -------------------------------------------------------------

const LIMITS = { perRun: 6, perRecipe: 4, perRepository: 1, cooldownDays: 7, minSample: 4, threshold: 0.5 };
const NIGHTS = 30;
const DAY = 86_400_000;

type Recipe = "has-owners" | "has-license" | "ignores-env";
/** In the order of their severity: critical, high, medium. */
const RECIPES: Record<Recipe, { rank: number; auto: boolean }> = {
  "has-owners": { rank: 0, auto: false },
  "has-license": { rank: 1, auto: true },
  "ignores-env": { rank: 2, auto: true },
};
const IDS = Object.keys(RECIPES) as Recipe[];

const owners = `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: has-owners
  version: 1.0.0
  title: Repository names its owners
  description: Every repository says who reviews changes to it.
  severity: critical
spec:
  check:
    fileExists: CODEOWNERS
  fix:
    title: Add CODEOWNERS
    body: Names the platform team as owners until the repository names its own.
    createFile:
      path: CODEOWNERS
      template: owners.hbs
`;
const policy = `apiVersion: lanterna-rubra/v1
kind: Policy
metadata:
  name: all
spec:
  recipes:
${IDS.map((id) => `    - id: ${id}\n      enforcement: enforced\n      fix:\n        mode: ${RECIPES[id].auto ? "auto" : "manual"}\n`).join("")}`;

/** What a person writes to make a recipe pass, to break it, and to make a pull request their own. */
const FIXED: Record<Recipe, Record<string, string>> = {
  "has-owners": { CODEOWNERS: "* @acme/owners\n" },
  "has-license": { LICENSE: "MIT\n" },
  "ignores-env": { ".gitignore": "dist\n.env\n" },
};
const BROKEN: Record<Recipe, Record<string, string | null>> = {
  "has-owners": { CODEOWNERS: null },
  "has-license": { LICENSE: null },
  "ignores-env": { ".gitignore": "dist\n" },
};
const THEIRS: Record<Recipe, Record<string, string>> = {
  "has-owners": { CODEOWNERS: "* @acme/us\n" },
  "has-license": { LICENSE: "Our own words.\n" },
  "ignores-env": { ".gitignore": "dist\n.env\n# ours\n" },
};
/** How likely, on a day, each thing is to happen to an open pull request. People like one recipe less. */
const PEOPLE: Record<Recipe, { merge: number; close: number; push: number; byHand: number; edit: number }> = {
  "has-owners": { merge: 0.3, close: 0.1, push: 0.05, byHand: 0.05, edit: 0 },
  "has-license": { merge: 0.3, close: 0.08, push: 0.05, byHand: 0.05, edit: 0 },
  "ignores-env": { merge: 0.12, close: 0.3, push: 0.04, byHand: 0.04, edit: 0.08 },
};
const FIXED_BY_HAND = 0.03;
const REGRESSION = 0.015;

/** Deterministic: the same people on every machine. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- The reference: what this file says the engine should have done ---------------------------

interface Pair {
  repo: string;
  recipe: Recipe;
  /** As the engine knows it since its last evaluation. */
  failing: boolean;
  /** The night its finding opened. */
  since: number;
  declinedUntil: number | null;
}
interface Pull {
  repo: string;
  recipe: Recipe;
  origin: "auto" | "campaign";
  campaign: number | null;
  state: "open" | "merged" | "declined" | "obsolete";
  takenOver: boolean;
  openedAt: number;
  endedAt?: number;
  mergedAt?: number;
  /** What a person did to it that the engine has not been told yet, and when. */
  did?: "merged" | "closed" | "pushed" | "fixed" | "edited";
  didAt?: number;
}
interface Campaign {
  id: number;
  recipe: Recipe;
  rate: number;
  covers(repo: string): boolean;
  state: "active" | "paused" | "completed";
}
interface Candidate {
  pair: Pair;
  auto: boolean;
  campaigns: Campaign[];
}
type Held = { run: number; recipe: number; repository: number; campaignRate: number };

const key = (repo: string, recipe: string) => `${repo} ${recipe}`;

class Reference {
  readonly pairs = new Map<string, Pair>();
  readonly pulls: Pull[] = [];
  readonly campaigns: Campaign[] = [];
  /** Recipes whose auto mode is suspended, and from when decisions count again for one that was resumed. */
  readonly suspended = new Set<Recipe>();
  readonly resumedAt = new Map<Recipe, number>();
  /** Findings closed as fixed without a pull request of ours being merged, by recipe. */
  readonly fixedOtherwise = new Map<Recipe, number>();

  open(): Pull[] {
    return this.pulls.filter((pull) => pull.state === "open");
  }
  openOf(repo: string, recipe: string): Pull | undefined {
    return this.pulls.find((pull) => pull.state === "open" && pull.repo === repo && pull.recipe === recipe);
  }

  /** The engine evaluates: it learns which pairs fail now. */
  evaluate(truth: ReadonlyMap<string, boolean>, night: number): void {
    for (const pair of this.pairs.values()) {
      const passes = truth.get(key(pair.repo, pair.recipe)) as boolean;
      if (!passes && !pair.failing) Object.assign(pair, { failing: true, since: night, declinedUntil: null });
      else if (passes && pair.failing) {
        Object.assign(pair, { failing: false, declinedUntil: null });
        // Fixed by our pull request when that is what was merged; any other way otherwise.
        if (this.openOf(pair.repo, pair.recipe)?.did !== "merged")
          this.fixedOtherwise.set(pair.recipe, (this.fixedOtherwise.get(pair.recipe) ?? 0) + 1);
      }
    }
  }

  /** The engine reads its open pull requests: it learns what people did to them. */
  reconcile(now: number, only?: Recipe) {
    const found = { checked: 0, merged: 0, declined: 0, obsolete: 0, takenOver: 0, updating: 0 };
    for (const pull of this.open()) {
      if (only !== undefined && pull.recipe !== only) continue;
      found.checked++;
      const pair = this.pairs.get(key(pull.repo, pull.recipe)) as Pair;
      if (pull.did === "merged") {
        Object.assign(pull, { state: "merged", endedAt: now, mergedAt: pull.didAt });
        found.merged++;
      } else if (pull.did === "closed") {
        Object.assign(pull, { state: "declined", endedAt: now });
        pair.declinedUntil = (pull.didAt as number) + LIMITS.cooldownDays * DAY;
        found.declined++;
      } else if (pull.did === "pushed") {
        pull.takenOver = true;
        found.takenOver++;
      } else if (pull.did === "fixed") {
        // No longer needed: the engine closes it itself.
        Object.assign(pull, { state: "obsolete", endedAt: now });
        found.obsolete++;
      } else if (pull.did === "edited") found.updating++;
      delete pull.did;
      delete pull.didAt;
    }
    return found;
  }

  /** A recipe whose pull requests people decline too often stops opening them by itself. */
  breaker(now: number): Recipe[] {
    const tripped: Recipe[] = [];
    for (const recipe of [...IDS].sort()) {
      if (this.suspended.has(recipe)) continue;
      const decided = this.pulls.filter(
        (pull) =>
          pull.recipe === recipe &&
          (pull.state === "merged" || pull.state === "declined") &&
          (pull.endedAt as number) >= now - 30 * DAY &&
          (pull.endedAt as number) > (this.resumedAt.get(recipe) ?? 0),
      );
      const declined = decided.filter((pull) => pull.state === "declined").length;
      if (decided.length >= LIMITS.minSample && declined / decided.length > LIMITS.threshold) {
        this.suspended.add(recipe);
        tripped.push(recipe);
      }
    }
    return tripped;
  }

  /** Who would get a pull request, were there no limits — in the order they are taken — and why the others would not. */
  candidates(now: number, active: readonly Campaign[]) {
    const not = { manual: 0, underWay: 0, cooldown: 0, suspended: 0 };
    const list: Candidate[] = [];
    for (const pair of this.pairs.values()) {
      if (!pair.failing) continue;
      const campaigns = active.filter((campaign) => campaign.recipe === pair.recipe && campaign.covers(pair.repo));
      const wanted = RECIPES[pair.recipe].auto;
      if (!wanted && campaigns.length === 0) not.manual++;
      else if (this.openOf(pair.repo, pair.recipe)) not.underWay++;
      else if (pair.declinedUntil !== null && pair.declinedUntil > now) not.cooldown++;
      else if (campaigns.length === 0 && this.suspended.has(pair.recipe)) not.suspended++;
      else list.push({ pair, auto: wanted && !this.suspended.has(pair.recipe), campaigns });
    }
    list.sort(
      (a, b) =>
        RECIPES[a.pair.recipe].rank - RECIPES[b.pair.recipe].rank ||
        a.pair.since - b.pair.since ||
        a.pair.repo.localeCompare(b.pair.repo) ||
        a.pair.recipe.localeCompare(b.pair.recipe),
    );
    return { list, not };
  }

  /** One run opens what the limits allow, in order; the rest is held, each by the first limit that says no at the end. */
  opens(list: readonly Candidate[], now: number): { asked: { auto: number; campaign: number }; held: Held } {
    const used = { run: 0, recipe: new Map<Recipe, number>(), campaign: new Map<number, number>(), repository: new Map<string, number>() };
    for (const pull of this.open()) used.repository.set(pull.repo, (used.repository.get(pull.repo) ?? 0) + 1);
    const refusal = (candidate: Candidate): keyof Held | undefined => {
      if ((used.recipe.get(candidate.pair.recipe) ?? 0) >= LIMITS.perRecipe) return "recipe";
      if ((used.repository.get(candidate.pair.repo) ?? 0) >= LIMITS.perRepository) return "repository";
      if (!candidate.auto && !candidate.campaigns.some((campaign) => (used.campaign.get(campaign.id) ?? 0) < campaign.rate))
        return "campaignRate";
      if (used.run >= LIMITS.perRun) return "run";
      return undefined;
    };
    const asked = { auto: 0, campaign: 0 };
    const left: Candidate[] = [];
    for (const candidate of list) {
      if (refusal(candidate) !== undefined) {
        left.push(candidate);
        continue;
      }
      const { pair } = candidate;
      const campaign = candidate.campaigns.find((item) => (used.campaign.get(item.id) ?? 0) < item.rate);
      used.run++;
      used.recipe.set(pair.recipe, (used.recipe.get(pair.recipe) ?? 0) + 1);
      used.repository.set(pair.repo, (used.repository.get(pair.repo) ?? 0) + 1);
      if (campaign) used.campaign.set(campaign.id, (used.campaign.get(campaign.id) ?? 0) + 1);
      asked[campaign ? "campaign" : "auto"]++;
      this.pulls.push({
        repo: pair.repo,
        recipe: pair.recipe,
        origin: campaign ? "campaign" : "auto",
        campaign: campaign?.id ?? null,
        state: "open",
        takenOver: false,
        openedAt: now,
      });
    }
    const held: Held = { run: 0, recipe: 0, repository: 0, campaignRate: 0 };
    for (const candidate of left) held[refusal(candidate) as keyof Held]++;
    return { asked, held };
  }

  /** A campaign with nobody left to open a pull request for is complete. */
  complete(now: number, campaigns: readonly Campaign[]): number[] {
    const done: number[] = [];
    for (const campaign of campaigns) {
      if (campaign.state !== "active") continue;
      const { list } = this.candidates(now, [campaign]);
      if (list.some((candidate) => candidate.campaigns.includes(campaign))) continue;
      campaign.state = "completed";
      done.push(campaign.id);
    }
    return done;
  }

  /** The figures of one day, for all recipes or for one, as the last run of that day would store them. */
  day(day: string, recipe?: Recipe) {
    const mine = this.pulls.filter((pull) => recipe === undefined || pull.recipe === recipe);
    const on = (time: number | undefined) => time !== undefined && calendarDay(new Date(time)) === day;
    const merged = mine.filter((pull) => pull.state === "merged" && on(pull.endedAt));
    return {
      opened: mine.filter((pull) => on(pull.openedAt)).length,
      merged: merged.length,
      declined: mine.filter((pull) => pull.state === "declined" && on(pull.endedAt)).length,
      open: mine.filter((pull) => pull.state === "open").length,
      mergeSeconds: merged.reduce((sum, pull) => sum + ((pull.mergedAt as number) - pull.openedAt) / 1000, 0),
      // Every merge here fixes its finding, and the engine sees both in the same run.
      fixedByPullRequest: merged.length,
    };
  }
}

// ---- The thirty nights ------------------------------------------------------------------------

describe("W7: thirty nights of auto mode", () => {
  test("every fix, every limit and every figure is what a computation of its own gives, night after night", async () => {
    const next = random(20270601);
    // Yesterday's night is the thirtieth: nothing here lies in the future.
    const today = new Date();
    const first = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 1) - NIGHTS * DAY;
    const at = (night: number) => first + (night - 1) * DAY;
    let clock = new Date(at(0));

    const names = Array.from({ length: 30 }, (_, index) => `s${String(index + 1).padStart(2, "0")}`);
    const truth = new Map<string, boolean>();
    const reference = new Reference();
    const repositories = names.map((name) => {
      const files: Record<string, string> = { "README.md": `# ${name}\n`, ".gitignore": "dist\n" };
      for (const recipe of IDS) {
        const passes = next() >= 0.7;
        truth.set(key(name, recipe), passes);
        reference.pairs.set(key(name, recipe), { repo: name, recipe, failing: false, since: 0, declinedUntil: null });
        if (passes) Object.assign(files, FIXED[recipe]);
      }
      return { name, files };
    });

    const w = await ready({
      clock: () => clock,
      config: config({
        mode: "read-write",
        remediation: `  maxNewPerRun: ${LIMITS.perRun}\n  maxNewPerRecipePerRun: ${LIMITS.perRecipe}\n  maxOpenPerRepository: ${LIMITS.perRepository}\n  declineCooldownDays: ${LIMITS.cooldownDays}\n  declineMinSample: ${LIMITS.minSample}\n  declineThreshold: ${LIMITS.threshold}\n`,
      }),
      files: { "recipes/has-owners.yml": owners, "templates/owners.hbs": "* @acme/platform\n" },
      repositories,
      // A month passes here in a minute: the pace of requests, which is by the system clock, is not what is tried.
      remediator: { pace: { perMinute: 1_000_000, perHour: 1_000_000 } },
    });
    const db = w.installation.db;
    // The night before the first: everything is evaluated, and no policy asks for a fix yet.
    reference.evaluate(truth, 0);
    expect(w.fake.git.writes).toEqual([]);
    await updateControlRepo(w.control, { "policies/all.yml": policy });

    // ---- What the engine stored, and what the provider has -------------------------------------
    const stored = async () =>
      (
        await sql<{ name: string; recipe_id: string; origin: string; state: string; taken_over: boolean; campaign_id: number | null }>`
          select r.name, a.recipe_id, a.origin, a.state, a.taken_over, a.campaign_id
          from fix_attempt a join repository r on r.id = a.repository_id
          order by r.name, a.recipe_id, a.id`.execute(db)
      ).rows.map(
        (row) =>
          `${row.name} ${row.recipe_id} ${row.origin}${row.campaign_id === null ? "" : `:${row.campaign_id}`} ${row.state}${row.taken_over ? " taken-over" : ""}`,
      );
    const expected = () =>
      reference.pulls
        .map((pull, index) => ({ pull, index }))
        .sort((a, b) => key(a.pull.repo, a.pull.recipe).localeCompare(key(b.pull.repo, b.pull.recipe)) || a.index - b.index)
        .map(
          ({ pull }) =>
            `${pull.repo} ${pull.recipe} ${pull.origin}${pull.campaign === null ? "" : `:${pull.campaign}`} ${pull.state}${pull.takenOver ? " taken-over" : ""}`,
        );
    const recipeOf = (head: string) => IDS.find((id) => head.startsWith(`lanterna-rubra/${id}`)) as Recipe;
    const atProvider = () =>
      names
        .flatMap((name) =>
          w.fake.git.pulls(name).map((pull) => `${name} ${recipeOf(pull.head)} ${pull.merged ? "merged" : pull.state} #${pull.number}`),
        )
        .sort();
    const expectedAtProvider = () => {
      const numbers = new Map<string, number>();
      return reference.pulls
        .map((pull) => {
          // A person's decision the engine has not heard of is already true at the provider.
          const state =
            pull.did === "merged" || pull.state === "merged"
              ? "merged"
              : pull.did === "closed" || pull.state !== "open"
                ? "closed"
                : "open";
          const number = (numbers.get(pull.repo) ?? 0) + 1;
          numbers.set(pull.repo, number);
          return `${pull.repo} ${pull.recipe} ${state} #${number}`;
        })
        .sort();
    };
    const numberOf = (pull: Pull) => {
      const found = w.fake.git.pulls(pull.repo).find((item) => item.state === "open" && recipeOf(item.head) === pull.recipe);
      if (!found) throw new Error(`The provider has no open pull request for ${pull.repo} ${pull.recipe}`);
      return found;
    };
    const figures = async (day: string) => {
      const all = (await w.api(`/rollups?dimension=all&day=${day}`)).body.items[0].metrics.fixes;
      const byRecipe: Record<string, Json> = {};
      for (const id of IDS) byRecipe[id] = (await w.api(`/recipes/${id}/trend?from=${day}&to=${day}`)).body.items[0].metrics.fixes;
      return { all, byRecipe };
    };
    const expectedFigures = (day: string) => ({
      all: reference.day(day),
      byRecipe: Object.fromEntries(IDS.map((id) => [id, reference.day(day, id)])),
    });
    /** The limits, counted in what the run recorded and in what the provider has — not in the reference. */
    const withinLimits = async (runId: number) => {
      const mine = (
        await sql<{ recipe_id: string; campaign_id: number | null; count: number }>`
          select recipe_id, campaign_id, count(*)::int as count from fix_attempt where first_run_id = ${runId} group by 1, 2`.execute(db)
      ).rows;
      expect(mine.reduce((sum, row) => sum + row.count, 0)).toBeLessThanOrEqual(LIMITS.perRun);
      for (const id of IDS)
        expect(mine.filter((row) => row.recipe_id === id).reduce((sum, row) => sum + row.count, 0)).toBeLessThanOrEqual(LIMITS.perRecipe);
      for (const campaign of reference.campaigns)
        expect(mine.filter((row) => Number(row.campaign_id) === campaign.id).reduce((sum, row) => sum + row.count, 0)).toBeLessThanOrEqual(
          campaign.rate,
        );
      for (const name of names)
        expect(w.fake.git.pulls(name).filter((pull) => pull.state === "open").length).toBeLessThanOrEqual(LIMITS.perRepository);
    };
    const funnels = async () => {
      for (const id of IDS) {
        const mine = reference.pulls.filter((pull) => pull.recipe === id);
        const count = (state: Pull["state"]) => mine.filter((pull) => pull.state === state).length;
        const merged = mine.filter((pull) => pull.state === "merged");
        const funnel = (await w.api(`/recipes/${id}/fixes`)).body;
        expect(funnel).toMatchObject({
          recipeId: id,
          hasFix: true,
          byState: Object.fromEntries(
            (["open", "merged", "declined", "obsolete"] as const).map((state) => [state, count(state)]).filter(([, value]) => value !== 0),
          ),
          opened: mine.length,
          merged: merged.length,
          declined: count("declined"),
          open: count("open"),
          rejected: 0,
          mergeRate: merged.length + count("declined") === 0 ? null : merged.length / (merged.length + count("declined")),
          fixedByPullRequest: merged.length,
          fixedOtherwise: reference.fixedOtherwise.get(id) ?? 0,
          // Everything here was decided within the last thirty days.
          lastThirtyDays: { merged: merged.length, declined: count("declined") },
        });
        expect(Object.keys(funnel.byState).sort()).toEqual(
          (["declined", "merged", "obsolete", "open"] as const).filter((state) => count(state) !== 0),
        );
        expect(funnel.suspended === null ? null : funnel.suspended.by).toBe(reference.suspended.has(id) ? "breaker" : null);
        if (merged.length === 0) expect(funnel.meanSecondsToMerge).toBeNull();
        else
          expect(funnel.meanSecondsToMerge).toBeCloseTo(
            merged.reduce((sum, pull) => sum + ((pull.mergedAt as number) - pull.openedAt) / 1000, 0) / merged.length,
            3,
          );
      }
    };
    const campaigns = async () => {
      for (const campaign of reference.campaigns) {
        const mine = reference.pulls.filter((pull) => pull.campaign === campaign.id);
        const count = (state: Pull["state"]) => mine.filter((pull) => pull.state === state).length;
        const covered = names.filter((name) => campaign.covers(name));
        // The API answers by the system clock, which is after every night here: a cool-down that has run out by now has run out.
        const remaining =
          campaign.state === "completed"
            ? 0
            : reference.candidates(Date.now(), [campaign]).list.filter((candidate) => candidate.campaigns.includes(campaign)).length;
        expect((await w.api(`/campaigns/${campaign.id}`)).body).toMatchObject({
          id: campaign.id,
          state: campaign.state,
          counts: { opened: mine.length, merged: count("merged"), declined: count("declined"), open: count("open"), rejected: 0 },
          covered: covered.length,
          failing: covered.filter((name) => reference.pairs.get(key(name, campaign.recipe))?.failing).length,
          remaining,
        });
      }
    };
    const everything = async (what: string) => {
      expect(await stored(), what).toEqual(expected());
      expect(atProvider(), what).toEqual(expectedAtProvider());
      await funnels();
      await campaigns();
    };

    // ---- What was seen along the way: the test is of no use if nothing of this ever happened ----
    const seen = { merged: 0, declined: 0, obsolete: 0, takenOver: 0, updating: 0, tripped: 0, completed: 0, again: 0 };
    const heldBy: Held = { run: 0, recipe: 0, repository: 0, campaignRate: 0 };
    const days = new Map<string, ReturnType<typeof expectedFigures>>();
    let edits = 0;

    /** A run that a campaign begins or goes on with: for that campaign alone, at once. */
    const campaignRun = async (campaign: Campaign, runId: number) => {
      await w.settle();
      const now = clock.getTime();
      reference.reconcile(now, campaign.recipe);
      const { list } = reference.candidates(now, [campaign]);
      const { asked } = reference.opens(
        list.filter((candidate) => candidate.campaigns.includes(campaign)).map((candidate) => ({ ...candidate, auto: false })),
        now,
      );
      const completed = reference.complete(now, [campaign]);
      const run = (await w.api(`/runs/${runId}`)).body;
      expect(run).toMatchObject({ kind: "campaign", status: "completed" });
      expect(run.health.remediation.byItself.asked).toEqual({ auto: 0, campaign: asked.campaign });
      expect(run.health.remediation.campaignsCompleted).toEqual(completed);
      await withinLimits(runId);
      const day = calendarDay(clock);
      days.set(day, expectedFigures(day));
      expect(await figures(day)).toEqual(days.get(day) as Json);
    };

    for (let night = 1; night <= NIGHTS; night++) {
      clock = new Date(at(night));
      const now = clock.getTime();
      const day = calendarDay(clock);
      const run = await w.night();

      // ---- The reference, for this night ----
      const openBefore = reference.open().length;
      reference.evaluate(truth, night);
      const reconciled = reference.reconcile(now);
      const tripped = reference.breaker(now);
      const active = reference.campaigns.filter((campaign) => campaign.state === "active");
      const { list, not } = reference.candidates(now, active);
      const { asked, held } = reference.opens(list, now);
      const completed = reference.complete(now, active);

      // ---- What the run says it did ----
      const said = run.health.remediation;
      expect(said, `night ${night}`).toMatchObject({
        mode: "read-write",
        paused: false,
        dryRun: false,
        reconciled: openBefore === 0 ? { checked: 0 } : reconciled,
        settled: { fixed: reconciled.merged, withoutEffect: 0 },
        breaker: { tripped, resumed: [] },
        byItself: {
          candidates: list.length,
          not: { ...not, disabled: 0, readOnly: 0, unchanged: 0, withoutEffect: 0 },
          asked,
          held: { ...held, stopped: 0 },
          stopped: [],
        },
        campaignsCompleted: completed,
      });
      expect(said.left, `night ${night}`).toBeUndefined();
      expect(said.suspended.map((item: Json) => item.recipeId).sort()).toEqual([...reference.suspended].sort());
      await withinLimits(run.id);

      // ---- What is stored, what the provider has, and every figure ----
      await everything(`night ${night}`);
      days.set(day, expectedFigures(day));
      expect(await figures(day), `night ${night}`).toEqual(days.get(day) as Json);

      for (const what of ["merged", "declined", "obsolete", "takenOver", "updating"] as const) seen[what] += reconciled[what];
      seen.tripped += tripped.length;
      seen.completed += completed.length;
      for (const limit of Object.keys(heldBy) as Array<keyof Held>) heldBy[limit] += held[limit];
      if (night === NIGHTS) break;

      // ---- The operator, a minute later ----
      clock = new Date(now + 60_000);
      if (night === 4) {
        const begun = await w.api("/campaigns", {
          body: { name: "Owners everywhere", recipeId: "has-owners", rate: 2, selector: { exclude: [{ repo: "github:acme/s0*" }] } },
        });
        expect(begun.status).toBe(201);
        const campaign: Campaign = {
          id: begun.body.id,
          recipe: "has-owners",
          rate: 2,
          covers: (repo) => !repo.startsWith("s0"),
          state: "active",
        };
        reference.campaigns.push(campaign);
        await campaignRun(campaign, begun.body.runId);
        await everything("the campaign begins");
      }
      const campaign = reference.campaigns[0];
      if (night === 7 && campaign?.state === "active") {
        expect((await w.api(`/campaigns/${campaign.id}/pause`, { body: { reason: "A release week." } })).status).toBe(200);
        campaign.state = "paused";
      }
      if (night === 10 && campaign?.state === "paused") {
        const resumed = await w.api(`/campaigns/${campaign.id}/resume`, { body: {} });
        expect(resumed.status).toBe(200);
        campaign.state = "active";
        await campaignRun(campaign, resumed.body.runId);
        await everything("the campaign goes on");
      }
      if (night === 16)
        for (const recipe of [...reference.suspended]) {
          // By the clock of the nights, as the server would stamp it were this a night: the API stamps by the system clock.
          expect(await resumeRecipe(db, recipe, "omar", "The description was unclear; rewritten.", clock)).toBe(true);
          reference.suspended.delete(recipe);
          reference.resumedAt.set(recipe, clock.getTime());
        }

      // ---- People, at midday ----
      clock = new Date(now + DAY / 2);
      const touched = new Set<string>();
      for (const pull of reference.open()) {
        touched.add(key(pull.repo, pull.recipe));
        const odds = PEOPLE[pull.recipe];
        const draw = next();
        const did = (what: NonNullable<Pull["did"]>) => Object.assign(pull, { did: what, didAt: clock.getTime() });
        if (draw < odds.merge) {
          w.fake.git.merge(pull.repo, numberOf(pull).number);
          truth.set(key(pull.repo, pull.recipe), true);
          did("merged");
        } else if (draw < odds.merge + odds.close) {
          w.fake.git.close(pull.repo, numberOf(pull).number, "alice");
          did("closed");
        } else if (pull.takenOver) {
          // Theirs by now, and they have not made up their mind.
        } else if (draw < odds.merge + odds.close + odds.push) {
          w.fake.git.pushTo(pull.repo, numberOf(pull).head, THEIRS[pull.recipe], "bob");
          did("pushed");
        } else if (draw < odds.merge + odds.close + odds.push + odds.byHand) {
          w.fake.push(pull.repo, FIXED[pull.recipe]);
          truth.set(key(pull.repo, pull.recipe), true);
          did("fixed");
        } else if (draw < odds.merge + odds.close + odds.push + odds.byHand + odds.edit) {
          // The same file, changed on the default branch, and still not fixed: ours can no longer be merged.
          w.fake.push(pull.repo, { ".gitignore": `dist\ntmp${++edits}\n` });
          did("edited");
        }
      }
      for (const pair of reference.pairs.values()) {
        if (touched.has(key(pair.repo, pair.recipe))) continue;
        const draw = next();
        if (pair.failing && draw < FIXED_BY_HAND) {
          w.fake.push(pair.repo, FIXED[pair.recipe]);
          truth.set(key(pair.repo, pair.recipe), true);
        } else if (!pair.failing && draw < REGRESSION) {
          w.fake.push(pair.repo, BROKEN[pair.recipe]);
          truth.set(key(pair.repo, pair.recipe), false);
        }
      }
    }

    // ---- Afterwards: the trend is read from snapshots alone, and every day is what it was ----
    for (const [day, figuresOfDay] of days) expect(await figures(day), day).toEqual(figuresOfDay as Json);
    const opened = reference.pulls.length;
    expect(w.writes().pull).toBe(opened);
    for (const pair of reference.pairs.values())
      if (reference.pulls.filter((pull) => pull.repo === pair.repo && pull.recipe === pair.recipe).length > 1) seen.again++;

    // Everything the test is about did happen.
    expect(opened).toBeGreaterThanOrEqual(50);
    for (const [what, count] of Object.entries({ ...seen, ...heldBy })) expect(count, what).toBeGreaterThan(0);
    expect(reference.campaigns[0]?.state).toBe("completed");
  }, 900_000);
});
