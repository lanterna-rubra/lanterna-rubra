/** The estate at a glance — or, scoped to one value of a roll-up dimension, one group of it. */
import { createMemo, For, Show } from "solid-js";

import { A, Async, Empty, GradeBadge, PageHeader, ScoreText, Section, SeverityBadge, Stat, TableFrame } from "../components/basics.tsx";
import { GradeBar, Meter, ScoreRing, TrendChart } from "../components/charts.tsx";
import { useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import type { Query } from "../lib/api.ts";
import {
  annotationLabel,
  capitalize,
  formatDay,
  formatScore,
  formatShare,
  formatWait,
  plural,
  SEVERITIES,
  severityRank,
} from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Mover, Recipe, Rollup } from "../lib/types.ts";
import { api, can } from "../state.ts";

const BUILT_IN = new Set(["all", "connection", "organization", "visibility"]);

export function Overview(props: { dimension: string; value: string }) {
  const whole = () => props.dimension === "all";
  useTitle(() => (whole() ? "Overview" : `${props.value} (${props.dimension})`));

  const trend = createMemo(() =>
    api.call("rollupTrend", { params: { dimension: props.dimension }, query: { value: whole() ? "all" : props.value, limit: 500 } }),
  );
  const today = createMemo((): Rollup | undefined => trend().items.at(-1));
  /** What became of the engine's pull requests over the days shown, and how much of what was fixed they fixed. */
  const pulls = createMemo(() => {
    const sum = { opened: 0, merged: 0, declined: 0, mergeSeconds: 0, byPullRequest: 0, fixed: 0 };
    for (const day of trend().items) {
      sum.opened += day.metrics.fixes.opened;
      sum.merged += day.metrics.fixes.merged;
      sum.declined += day.metrics.fixes.declined;
      sum.mergeSeconds += day.metrics.fixes.mergeSeconds;
      sum.byPullRequest += day.metrics.fixes.fixedByPullRequest;
      sum.fixed += day.metrics.fixed;
    }
    return { ...sum, any: sum.opened + sum.merged + sum.declined + (trend().items.at(-1)?.metrics.fixes.open ?? 0) > 0 };
  });
  const annotations = createMemo(() => api.call("annotations", { query: { limit: 500 } }));
  /** How the findings of this group are selected, where the API can select them. */
  const findingFilter = (): Query | undefined =>
    whole() ? {} : BUILT_IN.has(props.dimension) ? undefined : { attribute: `${props.dimension}:${props.value}` };
  const findings = createMemo(async () => {
    const filter = findingFilter();
    return filter === undefined ? null : api.call("findingsSummary", { query: filter });
  });

  return (
    <>
      <PageHeader
        title={whole() ? "Overview" : props.value}
        lead={
          whole()
            ? "How the repositories of the connected organizations stand against the recipes that policies enforce."
            : `Repositories whose ${props.dimension} is ${props.value}.`
        }
        {...(whole() ? {} : { back: { href: "/", label: "Overview" } })}
      />
      <Async on={`${props.dimension}/${props.value}`}>
        <Show
          when={today()}
          fallback={
            <Empty title={whole() ? "Nothing has been evaluated yet" : "There are no figures for this group"}>
              {whole()
                ? "Scores appear here when the first run completes. The Runs page shows whether one is in progress."
                : "No day has a snapshot for it. It may be misspelled, or its last repository may have left."}
            </Empty>
          }
        >
          {(rollup) => (
            <>
              <div class="hero">
                <div class="hero-figure">
                  <ScoreRing score={rollup().score}>
                    <span class="hero-value">{formatScore(rollup().score)}</span>
                  </ScoreRing>
                  <span class="hero-label">
                    {rollup().score === null ? "No repository is scored yet" : "Score, out of 100"} · {formatDay(rollup().day)}
                  </span>
                </div>
                <div class="stats">
                  <Stat
                    label="Repositories"
                    value={rollup().repositories.toLocaleString("en")}
                    href={whole() ? "/repositories" : undefined}
                  />
                  <Stat
                    label="Open findings"
                    value={rollup().metrics.open.toLocaleString("en")}
                    href={whole() ? "/findings" : undefined}
                    note={`${rollup().metrics.opened} opened, ${rollup().metrics.fixed} fixed that day`}
                  />
                  <Stat label="Regressions that day" value={rollup().metrics.regressions.toLocaleString("en")} />
                  <Stat
                    label="Results under exemption"
                    value={rollup().metrics.exempt.toLocaleString("en")}
                    href={whole() ? "/exemptions" : undefined}
                  />
                </div>
              </div>

              <div class="split">
                <Section title="Score over time" note="One point per day that a run completed. A break in the line is a day without one.">
                  <TrendChart
                    label={`Score of ${whole() ? "all repositories" : props.value} per day`}
                    measure="Score"
                    format={(value) => formatScore(value)}
                    points={trend().items.map((item) => ({ day: item.day, value: item.score }))}
                    markers={whole() ? annotations().items.map((item) => ({ day: item.day, label: annotationLabel(item) })) : []}
                  />
                </Section>

                <Section title="Repositories by grade" note="Of the repositories that have a score.">
                  <GradeBar grades={rollup().grades} unscored={rollup().unscored} />
                </Section>
              </div>

              <Show when={findings()}>
                {(summary) => (
                  <Section title="Open findings by severity" note="Failures of recipes that policies apply, enforced or advisory.">
                    <div class="stats">
                      <For each={SEVERITIES}>
                        {(severity) => (
                          <Stat
                            label={capitalize(severity)}
                            value={summary().bySeverity[severity].toLocaleString("en")}
                            href={
                              whole()
                                ? `/findings?severity=${severity}`
                                : `/findings?severity=${severity}&attribute=${encodeURIComponent(`${props.dimension}:${props.value}`)}`
                            }
                          />
                        )}
                      </For>
                      <Stat
                        label="Oldest"
                        value={summary().oldestDays === null ? "—" : plural(summary().oldestDays ?? 0, "day")}
                        note={`${summary().byEnforcement.enforced} enforced, ${summary().byEnforcement.advisory} advisory`}
                      />
                    </div>
                  </Section>
                )}
              </Show>

              <Show when={pulls().any}>
                <Section
                  title="Pull requests of ours"
                  note={`Over the ${plural(trend().items.length, "day")} with figures. A fix is one pull request, opened by the engine for people to review.`}
                >
                  <div class="stats">
                    <Stat
                      label="Opened"
                      value={pulls().opened.toLocaleString("en")}
                      href={whole() && can("fixes:read") ? "/fixes" : undefined}
                    />
                    <Stat
                      label="Merged"
                      value={pulls().merged.toLocaleString("en")}
                      note={
                        pulls().merged + pulls().declined > 0
                          ? `${formatShare(pulls().merged / (pulls().merged + pulls().declined))} of those decided`
                          : undefined
                      }
                    />
                    <Stat label="Declined" value={pulls().declined.toLocaleString("en")} />
                    <Stat
                      label="Open now"
                      value={rollup().metrics.fixes.open.toLocaleString("en")}
                      href={whole() && can("fixes:read") ? "/fixes?state=open&order=oldest" : undefined}
                    />
                    <Stat
                      label="Fixed by a pull request of ours"
                      value={pulls().fixed > 0 ? formatShare(pulls().byPullRequest / pulls().fixed) : "—"}
                      note={`${pulls().byPullRequest.toLocaleString("en")} of ${plural(pulls().fixed, "finding")} fixed`}
                    />
                    <Stat
                      label="From opening to merging"
                      value={pulls().merged > 0 ? formatWait(pulls().mergeSeconds / pulls().merged) : "—"}
                      note="on average"
                    />
                  </div>
                </Section>
              </Show>
            </>
          )}
        </Show>
      </Async>

      <Show when={whole()} fallback={<GroupRepositories dimension={props.dimension} value={props.value} />}>
        <FailingRecipes />
        <MoversSection />
        <Groups />
      </Show>
    </>
  );
}

function FailingRecipes() {
  const recipes = createMemo(() => api.call("recipes"));
  const failing = (recipe: Recipe) => recipe.latest?.enforced.fail ?? 0;
  const top = createMemo(() =>
    recipes()
      .items.filter((recipe) => recipe.active && failing(recipe) + (recipe.latest?.advisory.fail ?? 0) > 0)
      .sort((a, b) => failing(b) - failing(a) || severityRank(a.severity) - severityRank(b.severity) || a.id.localeCompare(b.id))
      .slice(0, 8),
  );
  return (
    <Section title="Recipes that fail most" note="By the number of repositories where the recipe is enforced and fails.">
      <Async>
        <Show when={top().length > 0} fallback={<Empty title="No recipe is failing anywhere" />}>
          <TableFrame label="Recipes that fail most">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Recipe</th>
                  <th scope="col">Severity</th>
                  <th scope="col" class="numeric">
                    Failing, enforced
                  </th>
                  <th scope="col" class="numeric">
                    Failing, advisory
                  </th>
                  <th scope="col">Compliance</th>
                </tr>
              </thead>
              <tbody>
                <For each={top()}>
                  {(recipe) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "recipe", id: recipe.id })}>{recipe.title}</A>
                      </th>
                      <td>
                        <SeverityBadge severity={recipe.severity} />
                      </td>
                      <td class="numeric">{failing(recipe).toLocaleString("en")}</td>
                      <td class="numeric">{(recipe.latest?.advisory.fail ?? 0).toLocaleString("en")}</td>
                      <td>
                        <span class="with-meter">
                          <Meter share={recipe.latest?.compliance ?? null} label={`Compliance ${formatShare(recipe.latest?.compliance)}`} />
                          <span class="number">{formatShare(recipe.latest?.compliance)}</span>
                        </span>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
          <p>
            <A href="/recipes">All recipes</A>
          </p>
        </Show>
      </Async>
    </Section>
  );
}

function MoversSection() {
  const movers = createMemo(() => api.call("movers", { query: { limit: 5 } }));
  const list = (title: string, items: Mover[], none: string) => (
    <div>
      <h3>{title}</h3>
      <Show when={items.length > 0} fallback={<p class="muted">{none}</p>}>
        <ul class="plain-list">
          <For each={items}>
            {(mover) => (
              <li class="mover">
                <A href={hrefOf({ name: "repository", id: mover.repositoryId })}>{mover.repository}</A>
                <span class="number">
                  {formatScore(mover.from)} → {formatScore(mover.to)}{" "}
                  <span class="muted">
                    ({mover.delta > 0 ? "+" : "−"}
                    {formatScore(Math.abs(mover.delta))})
                  </span>
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
  return (
    <Section title="Biggest movers">
      <Async>
        <Show
          when={movers().from !== null && movers().to !== null}
          fallback={<p class="muted">Movers appear once two days have a snapshot.</p>}
        >
          <p class="section-note">
            Between {formatDay(movers().from)} and {formatDay(movers().to)}.
          </p>
          <div class="columns">
            {list("Fell most", movers().fallers, "No score fell.")}
            {list("Rose most", movers().risers, "No score rose.")}
          </div>
        </Show>
      </Async>
    </Section>
  );
}

function Groups() {
  const rollups = createMemo(() => api.call("rollups", { query: { limit: 500 } }));
  const dimensions = createMemo(() => {
    const byDimension = new Map<string, Rollup[]>();
    for (const item of rollups().items) {
      if (item.dimension === "all") continue;
      byDimension.set(item.dimension, [...(byDimension.get(item.dimension) ?? []), item]);
    }
    return [...byDimension].map(([dimension, items]) => ({
      dimension,
      items: items.sort((a, b) => (a.score ?? 101) - (b.score ?? 101) || a.value.localeCompare(b.value)),
    }));
  });
  return (
    <Section
      title="Groups"
      note="The same figures for each connection, organization and visibility, and for each attribute listed under rollups.dimensions."
    >
      <Async>
        <Show when={dimensions().length > 0} fallback={<p class="muted">Groups appear with the first completed run.</p>}>
          <TableFrame label="Groups">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Group</th>
                  <th scope="col">By</th>
                  <th scope="col" class="numeric">
                    Score
                  </th>
                  <th scope="col" class="numeric">
                    Repositories
                  </th>
                  <th scope="col" class="numeric">
                    Open findings
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={dimensions()}>
                  {(group) => (
                    <For each={group.items}>
                      {(item) => (
                        <tr>
                          <th scope="row">
                            <A href={hrefOf({ name: "group", dimension: item.dimension, value: item.value })}>{item.value}</A>
                          </th>
                          <td>{capitalize(item.dimension)}</td>
                          <td class="numeric">
                            <ScoreText score={item.score} />
                          </td>
                          <td class="numeric">{item.repositories.toLocaleString("en")}</td>
                          <td class="numeric">{item.metrics.open.toLocaleString("en")}</td>
                        </tr>
                      )}
                    </For>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
        </Show>
      </Async>
    </Section>
  );
}

/** The repositories of a group, lowest score first. */
function GroupRepositories(props: { dimension: string; value: string }) {
  // An organization is listed through the connection that reads it.
  const connections = createMemo(async () => (props.dimension === "organization" ? (await api.call("connections")).items : []));
  const filter = createMemo((): Query | null => {
    switch (props.dimension) {
      case "connection":
        return { connection: props.value };
      case "visibility":
        return { visibility: props.value };
      case "organization": {
        const matching = connections().filter((connection) => connection.organization === props.value && !connection.removed);
        return matching.length === 1 ? { connection: matching[0]?.id } : null;
      }
      default:
        return { attribute: `${props.dimension}:${props.value}` };
    }
  });
  const list = createPaged(
    () => filter(),
    (query, cursor) =>
      query === null
        ? Promise.resolve({ items: [], nextCursor: null })
        : api.call("repositories", { query: { ...query, inScope: "true", sort: "score", limit: 50, cursor } }),
  );
  return (
    <Section title="Repositories" note="Lowest score first.">
      <Async on={`${props.dimension}/${props.value}`}>
        <Show
          when={filter() !== null}
          fallback={
            <p class="muted">
              This organization is read through more than one connection; open each connection's group for its repositories.
            </p>
          }
        >
          <Show when={list.items().length > 0} fallback={<Empty title="No repository is in this group now" />}>
            <TableFrame label="Repositories of the group">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Repository</th>
                    <th scope="col">Grade</th>
                    <th scope="col" class="numeric">
                      Score
                    </th>
                    <th scope="col" class="numeric">
                      Failing
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={list.items()}>
                    {(repository) => (
                      <tr>
                        <th scope="row">
                          <A href={hrefOf({ name: "repository", id: repository.id })}>{repository.fullName}</A>
                        </th>
                        <td>
                          <GradeBadge grade={repository.score?.grade} capped={repository.score?.capped} />
                        </td>
                        <td class="numeric">
                          <ScoreText score={repository.score?.score} />
                        </td>
                        <td class="numeric">{(repository.score?.enforced.fail ?? 0).toLocaleString("en")}</td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </TableFrame>
            <MoreButton list={list} noun="repository" nouns="repositories" />
          </Show>
        </Show>
      </Async>
    </Section>
  );
}
