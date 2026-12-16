/** The catalog's recipes, and one of them. */
import { createMemo, For, Show } from "solid-js";

import { A, Async, Empty, Notice, PageHeader, Section, SeverityBadge, Stat, TableFrame } from "../components/basics.tsx";
import { Meter, TrendChart } from "../components/charts.tsx";
import { createAction, useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import { formatDuration, formatShare, median, severityRank } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Recipe } from "../lib/types.ts";
import { api, can } from "../state.ts";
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
