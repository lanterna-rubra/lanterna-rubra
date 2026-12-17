/** The catalog's recipes, and one of them. */
import { createMemo, createSignal, For, refresh, Show } from "solid-js";

import { A, Async, Empty, Notice, PageHeader, Section, SeverityBadge, Stat, TableFrame } from "../components/basics.tsx";
import { Meter, TrendChart } from "../components/charts.tsx";
import { createAction, useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import { formatDuration, formatShare, formatWait, median, plural, relativeTime, severityRank } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Coverage, Recipe, Selector } from "../lib/types.ts";
import { api, can, navigate } from "../state.ts";
import { CampaignsTable } from "./remediation.tsx";
import { ResultRow } from "./repositories.tsx";

/** Recipes the circuit breaker stopped in the last finished run; empty when that cannot be read. */
const suspended = async (): Promise<string[]> => {
  try {
    const value = (await api.call("status")).lastFinishedRun?.health.suspendedRecipes;
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
};

export function Recipes() {
  useTitle(() => "Recipes");
  const recipes = createMemo(() => api.call("recipes"));
  const stopped = createMemo(suspended);
  const failing = (recipe: Recipe) => recipe.latest?.enforced.fail ?? 0;
  const ordered = createMemo(() =>
    [...recipes().items].sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        failing(b) - failing(a) ||
        severityRank(a.severity) - severityRank(b.severity) ||
        a.id.localeCompare(b.id),
    ),
  );
  return (
    <>
      <PageHeader
        title="Recipes"
        lead="The checks of the control repo's catalog. Compliance is the share of the repositories a recipe is applied to that pass it."
      />
      <Async>
        <Show
          when={ordered().length > 0}
          fallback={
            <Empty title="There are no recipes yet">They appear when the first run has built the catalog from the control repo.</Empty>
          }
        >
          <TableFrame label="Recipes">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Recipe</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Compliance</th>
                  <th scope="col" class="numeric">
                    Failing, enforced
                  </th>
                  <th scope="col" class="numeric">
                    Failing, advisory
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={ordered()}>
                  {(recipe) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "recipe", id: recipe.id })}>{recipe.title}</A>
                        <span class="muted"> {recipe.id}</span>
                        <Show when={!recipe.active}>
                          {" "}
                          <span class="tag">No longer in the catalog</span>
                        </Show>
                        <Show when={stopped().includes(recipe.id)}>
                          {" "}
                          <span class="tag tag-warning">Suspended in the last run</span>
                        </Show>
                      </th>
                      <td>
                        <SeverityBadge severity={recipe.severity} />
                      </td>
                      <td>
                        <span class="with-meter">
                          <Meter share={recipe.latest?.compliance ?? null} label={`Compliance ${formatShare(recipe.latest?.compliance)}`} />
                          <span class="number">{formatShare(recipe.latest?.compliance)}</span>
                        </span>
                      </td>
                      <td class="numeric">{failing(recipe).toLocaleString("en")}</td>
                      <td class="numeric">{(recipe.latest?.advisory.fail ?? 0).toLocaleString("en")}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
        </Show>
      </Async>
    </>
  );
}

export function RecipePage(props: { id: string }) {
  const recipe = createMemo(() => api.call("recipe", { params: { id: props.id } }));
  useTitle(() => recipe().title);
  const trend = createMemo(() => api.call("recipeTrend", { params: { id: props.id }, query: { limit: 500 } }));
  const stopped = createMemo(suspended);
  const evaluations = createMemo(() => api.call("evaluations", { query: { recipeId: props.id, limit: 200 } }));
  const health = createMemo(() => {
    const items = evaluations().items;
    return {
      count: items.length,
      errors: items.filter((item) => item.status === "error").length,
      median: median(items.map((item) => item.durationMs)),
      slowest: items.reduce((most, item) => Math.max(most, item.durationMs), 0),
      whole: evaluations().nextCursor === null,
    };
  });
  const failing = createPaged(
    () => props.id,
    (id, cursor) => api.call("recipeResults", { params: { id }, query: { status: "fail", limit: 50, cursor } }),
  );
  const run = createAction(() => api.call("runRecipe", { params: { id: props.id } }));

  return (
    <Async on={props.id}>
      <PageHeader
        title={recipe().title}
        back={{ href: "/recipes", label: "Recipes" }}
        lead={
          <>
            <code>{recipe().id}</code> · <SeverityBadge severity={recipe().severity} />
            <Show when={recipe().category}> · {recipe().category}</Show>
            <Show when={recipe().manifest?.version}> · version {recipe().manifest?.version}</Show>
            <Show when={recipe().package}>
              {(from) => (
                <>
                  {" "}
                  · from the package <code>{from().name}</code> {from().version}
                </>
              )}
            </Show>
          </>
        }
        actions={
          <Show when={can("scan:trigger") && recipe().active}>
            <button type="button" class="button" disabled={run.busy()} onClick={() => void run.run()}>
              {run.busy() ? "Asking…" : "Evaluate everywhere"}
            </button>
          </Show>
        }
      />
      <Show when={run.done()}>
        {(started) => (
          <Notice kind="success">
            The recipe will be evaluated on every repository: <A href={hrefOf({ name: "run", id: started().id })}>run {started().id}</A>.
          </Notice>
        )}
      </Show>
      <Show when={run.error()}>
        <Notice kind="error">{run.error()}</Notice>
      </Show>
      <Show when={!recipe().active}>
        <Notice kind="warning">This recipe is no longer part of the catalog. Its history is kept; it is not evaluated any more.</Notice>
      </Show>
      <Show when={stopped().includes(props.id)}>
        <Notice kind="warning">
          This recipe was suspended in the last run: it failed with errors too often, and was stopped so that it would not hold the run up.
          Its earlier results stand. The run's page has the errors.
        </Notice>
      </Show>

      <Show when={recipe().manifest}>
        {(manifest) => (
          <div class="prose">
            <p>{manifest().description}</p>
            <Show when={manifest().docsUrl}>
              <p>
                <a href={manifest().docsUrl} rel="noopener noreferrer">
                  Documentation of this recipe
                </a>
              </p>
            </Show>
            <Show when={manifest().dependsOn.length > 0}>
              <p class="muted">Depends on: {manifest().dependsOn.join(", ")}.</p>
            </Show>
          </div>
        )}
      </Show>

      <div class="stats">
        <Stat label="Compliance" value={formatShare(recipe().latest?.compliance)} note="of the repositories it is applied to" />
        <Stat label="Failing, enforced" value={(recipe().latest?.enforced.fail ?? 0).toLocaleString("en")} />
        <Stat label="Failing, advisory" value={(recipe().latest?.advisory.fail ?? 0).toLocaleString("en")} />
        <Stat
          label="Exempt"
          value={((recipe().latest?.enforced.exempt ?? 0) + (recipe().latest?.advisory.exempt ?? 0)).toLocaleString("en")}
        />
      </div>

      <Section title="Compliance over time" note="One point per day that a run completed.">
        <TrendChart
          label={`Compliance with ${recipe().title} per day`}
          measure="Compliance"
          format={(value) => `${Math.round(value)}%`}
          points={trend().items.map((item) => ({ day: item.day, value: item.compliance === null ? null : item.compliance * 100 }))}
        />
      </Section>

      <Show when={recipe().manifest?.hasFix && recipe().active && can("fixes:read")}>
        <RecipeFixes id={props.id} />
      </Show>

      <Section title="Repositories where it fails">
        <Show when={failing.items().length > 0} fallback={<Empty title="It fails nowhere" />}>
          <TableFrame label="Repositories where the recipe fails">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Status</th>
                  <th scope="col">Enforcement</th>
                  <th scope="col">What it found</th>
                  <th scope="col">Since</th>
                </tr>
              </thead>
              <tbody>
                <For each={failing.items()}>{(result) => <ResultRow result={result} subject="repository" />}</For>
              </tbody>
            </table>
          </TableFrame>
          <MoreButton list={failing} noun="repository" nouns="repositories" />
        </Show>
      </Section>

      <Section
        title="Health"
        note={`From the ${health().whole ? "" : "first "}${health().count} evaluation records the server keeps for this recipe. Records are kept for a limited time.`}
      >
        <Show when={health().count > 0} fallback={<p class="muted">There is no evaluation record of this recipe.</p>}>
          <div class="stats">
            <Stat
              label="Ended in an error"
              value={formatShare(health().errors / health().count)}
              note={`${health().errors} of ${health().count}`}
            />
            <Stat label="Typical duration" value={formatDuration(health().median)} note="the median" />
            <Stat label="Slowest" value={formatDuration(health().slowest)} />
          </div>
        </Show>
      </Section>
    </Async>
  );
}

/** What became of the recipe's fix: its pull requests, whether it is still opened by itself, and its campaigns. */
function RecipeFixes(props: { id: string }) {
  const fixes = createMemo(() => api.call("recipeFixes", { params: { id: props.id } }));
  const campaigns = createMemo(async () => (await api.call("campaigns", { query: { recipe: props.id } })).items);
  /** Whether anything can be written at all. Not knowing is not a reason to hide the way to ask. */
  const canWrite = createMemo(async () => {
    try {
      return (await api.call("status")).remediation.writable;
    } catch {
      return true;
    }
  });
  const resume = createAction(async () => {
    await api.call("resumeRecipe", { params: { id: props.id }, body: {} });
    await refresh(fixes);
  });
  const decided = () => fixes().merged + fixes().declined;
  const fixed = () => fixes().fixedByPullRequest + fixes().fixedOtherwise;

  return (
    <Section title="Its fix" note="The recipe comes with a fix: one pull request per repository, opened for people to review.">
      <Show when={fixes().suspended}>
        {(suspended) => (
          <Notice kind="warning">
            <p>
              <strong>Its auto mode is suspended</strong> since {relativeTime(suspended().at)}, by{" "}
              {suspended().by === "breaker" ? "the engine" : suspended().by}
              {suspended().reason ? `: ${suspended().reason}` : "."} None of its pull requests is opened by a policy or a campaign until its
              fix changes or somebody resumes it. A person can still ask for one.
            </p>
            <Show when={can("remediation:control")}>
              <button type="button" class="button" disabled={resume.busy()} onClick={() => void resume.run()}>
                {resume.busy() ? "Resuming…" : "Resume auto mode"}
              </button>
            </Show>
          </Notice>
        )}
      </Show>
      <Show when={resume.error()}>
        <Notice kind="error">{resume.error()}</Notice>
      </Show>

      <div class="stats">
        <Stat
          label="Pull requests opened"
          value={fixes().opened.toLocaleString("en")}
          href={`/fixes?recipe=${encodeURIComponent(props.id)}`}
        />
        <Stat
          label="Merged"
          value={fixes().merged.toLocaleString("en")}
          note={decided() > 0 ? `${formatShare(fixes().mergeRate)} of the ${decided()} decided` : undefined}
        />
        <Stat
          label="Declined"
          value={fixes().declined.toLocaleString("en")}
          note={`${fixes().lastThirtyDays.declined} in the last 30 days`}
        />
        <Stat label="Open now" value={fixes().open.toLocaleString("en")} />
        <Stat label="Did not hold" value={fixes().rejected.toLocaleString("en")} note="rejected by the checks; nothing delivered" />
        <Stat
          label="Fixed by a pull request"
          value={fixed() > 0 ? formatShare(fixes().fixedByPullRequest / fixed()) : "—"}
          note={`${fixes().fixedByPullRequest} of ${plural(fixed(), "finding")} fixed`}
        />
        <Stat label="From opening to merging" value={formatWait(fixes().meanSecondsToMerge)} note="on average" />
      </div>

      <h3>Campaigns</h3>
      <Show when={campaigns().length > 0} fallback={<p class="muted">No campaign has rolled this fix out.</p>}>
        <CampaignsTable campaigns={campaigns()} label="Campaigns of this recipe" recipe={false} />
      </Show>
      <Show
        when={canWrite()}
        fallback={
          <p class="muted">
            Fixes need write access: no connection of this installation is read-write, so there is no campaign to start. The{" "}
            <A href="/remediation">Remediation</A> page says why.
          </p>
        }
      >
        <Show when={can("campaigns:manage")}>
          <StartCampaign id={props.id} />
        </Show>
      </Show>
    </Section>
  );
}

/** Start a campaign: what it would cover is shown before it can begin. */
function StartCampaign(props: { id: string }) {
  const [name, setName] = createSignal("");
  const [rate, setRate] = createSignal("5");
  const [attribute, setAttribute] = createSignal("");
  const [value, setValue] = createSignal("");
  const [covered, setCovered] = createSignal<{ key: string; coverage: Coverage } | null>(null);
  const selector = (): Selector =>
    attribute().trim() !== "" && value().trim() !== "" ? { attributes: { [attribute().trim()]: value().trim() } } : {};
  const key = () => JSON.stringify(selector());
  const half = () => (attribute().trim() === "") !== (value().trim() === "");
  const perRun = () => Number(rate());
  const valid = () => Number.isInteger(perRun()) && perRun() >= 1 && perRun() <= 500 && !half();
  /** What it covers, for the repositories as they are chosen now. */
  const shown = () => (covered()?.key === key() ? covered()?.coverage : undefined);
  const look = createAction(async () => {
    const asked = key();
    const coverage = await api.call("campaignCoverage", { body: { recipeId: props.id, selector: selector() } });
    setCovered({ key: asked, coverage });
  });
  const start = createAction(async () => {
    const campaign = await api.call("startCampaign", {
      body: { recipeId: props.id, rate: perRun(), selector: selector(), ...(name().trim() === "" ? {} : { name: name().trim() }) },
    });
    navigate(hrefOf({ name: "campaign", id: campaign.id }));
  });

  return (
    <form
      class="form"
      onSubmit={(event) => {
        event.preventDefault();
        void (shown() ? start.run() : look.run());
      }}
    >
      <h3>Start a campaign</h3>
      <p class="section-note">
        A campaign opens this fix's pull request in every repository it covers where the recipe fails, a number of them per run, within the
        limits of the installation.
      </p>
      <div class="form-row">
        <label>
          Name (optional)
          <input
            type="text"
            name="name"
            maxlength="120"
            autocomplete="off"
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label>
          Pull requests per run
          <input
            type="number"
            name="rate"
            min="1"
            max="500"
            step="1"
            value={rate()}
            onInput={(event) => setRate(event.currentTarget.value)}
          />
        </label>
      </div>
      <div class="form-row">
        <label>
          Only repositories whose attribute
          <input
            type="text"
            name="attribute"
            placeholder="team"
            autocomplete="off"
            value={attribute()}
            onInput={(event) => setAttribute(event.currentTarget.value)}
          />
        </label>
        <label>
          is
          <input
            type="text"
            name="value"
            placeholder="payments"
            autocomplete="off"
            value={value()}
            onInput={(event) => setValue(event.currentTarget.value)}
          />
        </label>
      </div>
      <p class="muted">Leave both empty for every repository the recipe is applied to.</p>
      <Show when={look.error() ?? start.error()}>{(message) => <Notice kind="error">{message()}</Notice>}</Show>
      <Show when={shown()}>
        {(coverage) => (
          <p class="summary" role="status">
            <strong>It covers {plural(coverage().covered, "repository", "repositories")}.</strong> {coverage().failing} of them fail the
            recipe now, and a pull request could be opened for {coverage().candidates} — {Math.min(perRun() || 0, coverage().candidates)} in
            the first run.
          </p>
        )}
      </Show>
      <div class="actions">
        <Show
          when={shown()}
          fallback={
            <button type="submit" class="button" disabled={!valid() || look.busy()}>
              {look.busy() ? "Counting…" : "See what it covers"}
            </button>
          }
        >
          <button type="submit" class="button button-primary" disabled={!valid() || start.busy() || shown()?.covered === 0}>
            {start.busy() ? "Starting…" : "Start the campaign"}
          </button>
        </Show>
      </div>
    </form>
  );
}
