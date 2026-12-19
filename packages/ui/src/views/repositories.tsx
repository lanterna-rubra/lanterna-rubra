/** The inventory, and one repository of it. */
import { createMemo, createSignal, For, Show } from "solid-js";

import {
  A,
  Async,
  Empty,
  EnforcementText,
  GradeBadge,
  Notice,
  PageHeader,
  ScoreText,
  Section,
  StatusBadge,
  TableFrame,
} from "../components/basics.tsx";
import { ScoreRing, TrendChart } from "../components/charts.tsx";
import { createAction, useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import { formatDay, formatScore, plural, relativeTime, statusLabel } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Result, Status } from "../lib/types.ts";
import { api, can, queryValue, setQuery } from "../state.ts";
import { RepositoryFixes } from "./fixes.tsx";

const SORTS = [
  { value: "score", label: "Lowest score first" },
  { value: "-score", label: "Highest score first" },
  { value: "id", label: "In the order they were found" },
];

export function Repositories() {
  useTitle(() => "Repositories");
  const [draft, setDraft] = createSignal(queryValue("q"));
  const filters = createMemo(() => ({
    q: queryValue("q"),
    grade: queryValue("grade"),
    visibility: queryValue("visibility"),
    sort: queryValue("sort") || "score",
  }));
  const list = createPaged(filters, (query, cursor) =>
    api.call("repositories", { query: { ...query, inScope: "true", limit: 50, cursor } }),
  );
  return (
    <>
      <PageHeader
        title="Repositories"
        lead="Every repository in scope, with its score. Repositories that are archived, empty or excluded are not evaluated."
      />
      <form
        class="filters"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setQuery({ q: draft().trim() });
        }}
      >
        <label>
          Name contains
          <input type="search" value={draft()} onInput={(event) => setDraft(event.currentTarget.value)} />
        </label>
        <label>
          Grade
          <select value={filters().grade} onChange={(event) => setQuery({ grade: event.currentTarget.value })}>
            <option value="">Any</option>
            <For each={["A", "B", "C", "D", "F"]}>{(grade) => <option value={grade}>{grade}</option>}</For>
          </select>
        </label>
        <label>
          Visibility
          <select value={filters().visibility} onChange={(event) => setQuery({ visibility: event.currentTarget.value })}>
            <option value="">Any</option>
            <option value="public">Public</option>
            <option value="private">Private</option>
            <option value="internal">Internal</option>
          </select>
        </label>
        <label>
          Order
          <select
            value={filters().sort}
            onChange={(event) => setQuery({ sort: event.currentTarget.value === "score" ? "" : event.currentTarget.value })}
          >
            <For each={SORTS}>{(sort) => <option value={sort.value}>{sort.label}</option>}</For>
          </select>
        </label>
        <button type="submit" class="button">
          Search
        </button>
      </form>
      <Async>
        <Show
          when={list.items().length > 0}
          fallback={
            <Empty title="No repository matches">
              {filters().q || filters().grade || filters().visibility
                ? "Try fewer filters."
                : "Repositories appear after the first run has read the connected organizations."}
            </Empty>
          }
        >
          <TableFrame label="Repositories">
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
                  <th scope="col">Visibility</th>
                  <th scope="col">Last push</th>
                </tr>
              </thead>
              <tbody>
                <For each={list.items()}>
                  {(repository) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "repository", id: repository.id })}>{repository.fullName}</A>
                        <Show when={repository.fork}>
                          {" "}
                          <span class="tag">Fork</span>
                        </Show>
                      </th>
                      <td>
                        <GradeBadge grade={repository.score?.grade} capped={repository.score?.capped} />
                      </td>
                      <td class="numeric">
                        <ScoreText score={repository.score?.score} />
                      </td>
                      <td class="numeric">{(repository.score?.enforced.fail ?? 0).toLocaleString("en")}</td>
                      <td>{repository.visibility}</td>
                      <td>{relativeTime(repository.pushedAt)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
          <MoreButton list={list} noun="repository" nouns="repositories" />
        </Show>
      </Async>
    </>
  );
}

const ORDER: Status[] = ["fail", "error", "blocked", "exempt", "pass", "not_applicable"];

const EXCLUDED: Record<string, string> = {
  archived: "It is archived.",
  disabled: "It is disabled at the provider.",
  empty: "It has no commits.",
  fork: "It is a fork, and forks are excluded.",
  excluded: "The configuration excludes it.",
};

export function RepositoryPage(props: { id: number }) {
  const repository = createMemo(() => api.call("repository", { params: { id: props.id } }));
  useTitle(() => repository().fullName);
  const trend = createMemo(() => api.call("repositoryTrend", { params: { id: props.id }, query: { limit: 500 } }));
  const policies = createMemo(() => api.call("repositoryPolicies", { params: { id: props.id } }));
  const badge = createMemo(() => api.call("repositoryBadge", { params: { id: props.id } }));
  /** What goes into a README: the picture, leading to this page. */
  const badgeMarkdown = () =>
    `[![standards](${location.origin}${badge().path})](${location.origin}${hrefOf({ name: "repository", id: props.id })})`;
  const results = createPaged(
    () => props.id,
    (id, cursor) => api.call("repositoryResults", { params: { id }, query: { limit: 200, cursor } }),
  );
  const applied = createMemo(() =>
    results
      .items()
      .filter((result) => result.enforcement !== null)
      .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.recipeId.localeCompare(b.recipeId)),
  );
  const exempted = createMemo(() => results.items().filter((result) => result.exemptionId !== null));
  const rescan = createAction(() => api.call("rescan", { params: { id: props.id } }));
  /** The recipes that come with a fix: where one fails, the row leads to it. */
  const fixable = createMemo(async () =>
    can("fixes:read")
      ? new Set(
          (await api.call("recipes", { query: { limit: 500 } })).items
            .filter((recipe) => recipe.manifest?.hasFix)
            .map((recipe) => recipe.id),
        )
      : new Set<string>(),
  );

  return (
    <Async on={props.id}>
      <PageHeader
        title={repository().fullName}
        back={{ href: "/repositories", label: "Repositories" }}
        lead={
          <>
            <a href={repository().url} rel="noopener noreferrer">
              Open at the provider
            </a>
            {" · "}
            {repository().visibility}
            <Show when={repository().defaultBranch}> · default branch {repository().defaultBranch}</Show>
            <Show when={repository().pushedAt}> · last push {relativeTime(repository().pushedAt)}</Show>
          </>
        }
        actions={
          <Show when={can("scan:trigger") && repository().inScope && repository().deletedAt === null}>
            <button type="button" class="button" disabled={rescan.busy()} onClick={() => void rescan.run()}>
              {rescan.busy() ? "Asking…" : "Rescan"}
            </button>
          </Show>
        }
      />
      <Show when={rescan.done()}>
        {(run) => (
          <Notice kind="success">
            A rescan was asked for: <A href={hrefOf({ name: "run", id: run().id })}>run {run().id}</A>. This page shows its results when it
            completes.
          </Notice>
        )}
      </Show>
      <Show when={rescan.error()}>
        <Notice kind="error">{rescan.error()}</Notice>
      </Show>
      <Show when={repository().deletedAt}>
        <Notice kind="warning">This repository no longer exists at the provider. What is shown is the last that was known of it.</Notice>
      </Show>
      <Show when={!repository().inScope && repository().deletedAt === null}>
        <Notice kind="info">
          This repository is not evaluated.{" "}
          {EXCLUDED[repository().excludedReason ?? ""] ?? `Reason: ${repository().excludedReason ?? "not given"}.`}
        </Notice>
      </Show>

      <div class="hero">
        <div class="hero-figure">
          <ScoreRing score={repository().score?.score}>
            <span class="hero-value">
              <Show when={repository().score?.score !== null && repository().score !== null} fallback="—">
                {formatScore(repository().score?.score)}
              </Show>
            </span>
          </ScoreRing>
          <span class="hero-label">
            <Show when={repository().score?.grade} fallback="Not scored">
              <GradeBadge grade={repository().score?.grade} capped={repository().score?.capped} /> Score, out of 100
            </Show>
          </span>
        </div>
        <div class="hero-text">
          <Show
            when={repository().score && repository().score?.score !== null}
            fallback={
              <Show when={repository().inScope}>
                <p>
                  <strong>Not scored.</strong> No enforced recipe has passed or failed here: either no policy enforces anything on this
                  repository, or nothing that is enforced could be evaluated yet.
                </p>
              </Show>
            }
          >
            <p>
              {plural(repository().score?.enforced.pass ?? 0, "enforced recipe")} pass and {repository().score?.enforced.fail ?? 0} fail
              {(repository().score?.advisory.fail ?? 0) > 0 ? `; ${repository().score?.advisory.fail} advisory fail and do not count` : ""}.
            </p>
            <Show when={repository().score?.capped}>
              <p>
                <strong>The grade is held at C</strong> because {plural(repository().score?.criticalFailures ?? 0, "critical recipe")}{" "}
                {(repository().score?.criticalFailures ?? 0) === 1 ? "fails" : "fail"}. The score itself is not changed.
              </p>
            </Show>
          </Show>
        </div>
      </div>

      <Section
        title="Score over time"
        note="One point per day that a run completed. A break in the line is a day without one, or a day it was not scored."
      >
        <TrendChart
          label={`Score of ${repository().fullName} per day`}
          measure="Score"
          format={(value) => formatScore(value)}
          points={trend().items.map((item) => ({ day: item.day, value: item.score }))}
        />
      </Section>

      <Section title="Recipes applied here" note="What each recipe that a policy applies to this repository found, failures first.">
        <Show
          when={applied().length > 0}
          fallback={
            <Empty title={repository().inScope ? "No recipe has a result here yet" : "Nothing is evaluated here"}>
              {repository().inScope ? "Results appear after the next run, if a policy applies a recipe to this repository." : undefined}
            </Empty>
          }
        >
          <TableFrame label="Recipes applied to this repository">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Recipe</th>
                  <th scope="col">Status</th>
                  <th scope="col">Enforcement</th>
                  <th scope="col">What it found</th>
                  <th scope="col">Since</th>
                </tr>
              </thead>
              <tbody>
                <For each={applied()}>
                  {(result) => (
                    <ResultRow result={result} subject="recipe" fixable={result.status === "fail" && fixable().has(result.recipeId)} />
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
          <MoreButton list={results} noun="result" />
        </Show>
      </Section>

      <Show when={can("fixes:read")}>
        <Section
          title="Fixes"
          note="Pull requests proposed here for this repository, and the changes that were only shown. A failing recipe that comes with a fix has a link to it in the table above."
        >
          <RepositoryFixes repositoryId={props.id} />
        </Section>
      </Show>

      <Section title="Exemptions in effect">
        <Show when={exempted().length > 0} fallback={<p class="muted">No exemption covers a recipe here.</p>}>
          <ul class="plain-list">
            <For each={exempted()}>
              {(result) => (
                <li>
                  <A href={`/exemptions?recipe=${encodeURIComponent(result.recipeId)}`}>{result.exemptionId}</A> covers{" "}
                  <A href={hrefOf({ name: "recipe", id: result.recipeId })}>{result.recipeId}</A>
                  <Show
                    when={result.rawStatus === "pass"}
                    fallback={<> — without it the recipe would be {statusLabel(result.rawStatus).toLowerCase()}.</>}
                  >
                    {" "}
                    — <strong>the recipe passes now</strong>, so the exemption is no longer needed.
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Section>

      <Section title="Policies">
        <Show when={policies().matched.length > 0} fallback={<p class="muted">No policy matches this repository.</p>}>
          <p>
            Policies that match this repository, in the order they are applied: <strong>{policies().matched.join(", ")}</strong>.
          </p>
          <Show when={policies().implied.length > 0}>
            <p class="muted">Evaluated only because another recipe depends on them, and not scored: {policies().implied.join(", ")}.</p>
          </Show>
        </Show>
      </Section>

      <Show when={badge().enabled && badge().path}>
        {(path) => (
          <Section
            title="Badge"
            note="A picture of the grade and the score, for the repository's README. Anyone who has its address can see it, without signing in."
          >
            <p>
              <img class="badge-preview" src={path()} alt="The badge as it is served now" height="20" />
            </p>
            <p class="secret">
              <code>{badgeMarkdown()}</code>
            </p>
          </Section>
        )}
      </Show>
    </Async>
  );
}

/** One result, in a repository's table (`subject` "recipe") or a recipe's (`subject` "repository"). */
export function ResultRow(props: { result: Result; subject: "recipe" | "repository"; fixable?: boolean }) {
  return (
    <tr>
      <th scope="row">
        <Show
          when={props.subject === "recipe"}
          fallback={<A href={hrefOf({ name: "repository", id: props.result.repositoryId })}>{props.result.repository}</A>}
        >
          <A href={hrefOf({ name: "recipe", id: props.result.recipeId })}>{props.result.recipeId}</A>
        </Show>
      </th>
      <td>
        <StatusBadge status={props.result.status} />
        <Show when={props.result.rawStatus !== props.result.status}>
          <span class="muted"> (without the exemption: {statusLabel(props.result.rawStatus).toLowerCase()})</span>
        </Show>
      </td>
      <td>
        <EnforcementText enforcement={props.result.enforcement} />
        <Show when={props.result.policy}>
          <span class="muted"> · {props.result.policy}</span>
        </Show>
      </td>
      <td class="wrap">
        <Show when={props.result.error} fallback={props.result.message ?? <span class="muted">—</span>}>
          {(error) => (
            <>
              <strong>{error().kind}:</strong> {error().message}
            </>
          )}
        </Show>
        <Show when={props.result.blockedBy && props.result.blockedBy.length > 0}>
          <span class="muted"> Waiting on {props.result.blockedBy?.join(", ")}.</span>
        </Show>
        <Show when={props.fixable}>
          {" "}
          <A class="row-action" href={hrefOf({ name: "fix", repositoryId: props.result.repositoryId, recipeId: props.result.recipeId })}>
            Fix…
          </A>
        </Show>
        <Show when={props.result.evidence.length > 0}>
          <details>
            <summary>
              Evidence ({props.result.evidence.length}
              {props.result.evidenceTruncated ? "+" : ""})
            </summary>
            <ul class="evidence">
              <For each={props.result.evidence}>
                {(item) => (
                  <li>
                    <Show when={item.path}>
                      <code>
                        {item.path}
                        {item.line === undefined ? "" : `:${item.line}`}
                      </code>{" "}
                    </Show>
                    {item.detail}
                  </li>
                )}
              </For>
            </ul>
          </details>
        </Show>
      </td>
      <td>
        <span title={props.result.since}>{formatDay(props.result.since)}</span>
      </td>
    </tr>
  );
}
