/** Findings across the estate: every period in which an applied recipe failed somewhere. */
import { createMemo, For, Show } from "solid-js";

import { A, Async, Empty, PageHeader, SeverityBadge, TableFrame } from "../components/basics.tsx";
import { useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import { urlOf } from "../lib/api.ts";
import { capitalize, closeReasonLabel, formatDay, plural, SEVERITIES } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import { api, queryValue, setQuery } from "../state.ts";

export function Findings() {
  useTitle(() => "Findings");
  const filters = createMemo(() => ({
    state: queryValue("state") || "open",
    severity: queryValue("severity"),
    enforcement: queryValue("enforcement"),
    regression: queryValue("regression"),
    minAgeDays: queryValue("minAgeDays"),
    recipe: queryValue("recipe"),
    attribute: queryValue("attribute"),
  }));
  const summary = createMemo(() => api.call("findingsSummary", { query: filters() }));
  const list = createPaged(filters, (query, cursor) => api.call("findings", { query: { ...query, limit: 50, cursor } }));
  const narrowed = () => Object.entries(filters()).some(([name, value]) => (name === "state" ? value !== "open" : value !== ""));
  return (
    <>
      <PageHeader
        title="Findings"
        lead="A finding is a recipe failing on a repository where a policy applies it, from the day it began to the day it ended. Oldest first."
      />
      <div class="filters">
        <label>
          State
          <select
            value={filters().state}
            onChange={(event) => setQuery({ state: event.currentTarget.value === "open" ? "" : event.currentTarget.value })}
          >
            <option value="open">Open</option>
            <option value="closed">Closed</option>
            <option value="all">Open and closed</option>
          </select>
        </label>
        <label>
          Severity
          <select value={filters().severity} onChange={(event) => setQuery({ severity: event.currentTarget.value })}>
            <option value="">Any</option>
            <For each={SEVERITIES}>{(severity) => <option value={severity}>{capitalize(severity)}</option>}</For>
          </select>
        </label>
        <label>
          Enforcement
          <select value={filters().enforcement} onChange={(event) => setQuery({ enforcement: event.currentTarget.value })}>
            <option value="">Either</option>
            <option value="enforced">Enforced</option>
            <option value="advisory">Advisory</option>
          </select>
        </label>
        <label>
          Open for at least
          <select value={filters().minAgeDays} onChange={(event) => setQuery({ minAgeDays: event.currentTarget.value })}>
            <option value="">Any time</option>
            <option value="7">A week</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
          </select>
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={filters().regression === "true"}
            onChange={(event) => setQuery({ regression: event.currentTarget.checked ? "true" : "" })}
          />
          Regressions only
        </label>
      </div>
      <Show when={filters().recipe || filters().attribute}>
        <p class="chips">
          <Show when={filters().recipe}>
            <button type="button" class="chip" onClick={() => setQuery({ recipe: "" })}>
              Recipe: {filters().recipe} <span aria-hidden="true">×</span>
              <span class="visually-hidden"> (remove this filter)</span>
            </button>
          </Show>
          <Show when={filters().attribute}>
            <button type="button" class="chip" onClick={() => setQuery({ attribute: "" })}>
              {filters().attribute.replace(":", " is ")} <span aria-hidden="true">×</span>
              <span class="visually-hidden"> (remove this filter)</span>
            </button>
          </Show>
        </p>
      </Show>
      <Async>
        <p class="summary" role="status">
          <strong>{plural(summary().total, "finding")}</strong>
          <Show when={summary().total > 0}>
            {" "}
            — {SEVERITIES.map((severity) => `${summary().bySeverity[severity]} ${severity}`).join(", ")};{" "}
            {plural(summary().regressions, "regression")}.
          </Show>{" "}
          <a href={urlOf("findings", { query: { ...filters(), format: "csv", limit: 500 } })} download="findings.csv">
            Download as CSV
          </a>
        </p>
        <Show
          when={list.items().length > 0}
          fallback={
            <Empty title={narrowed() ? "No finding matches these filters" : "There are no open findings"}>
              {narrowed()
                ? "Try fewer filters."
                : "Every recipe that a policy applies passes everywhere it is applied, or nothing has been evaluated yet."}
            </Empty>
          }
        >
          <TableFrame label="Findings">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Recipe</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Enforcement</th>
                  <th scope="col">Opened</th>
                  <th scope="col" class="numeric">
                    Days
                  </th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                <For each={list.items()}>
                  {(finding) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "repository", id: finding.repositoryId })}>{finding.repository}</A>
                      </th>
                      <td class="wrap">
                        <A href={hrefOf({ name: "recipe", id: finding.recipeId })}>{finding.title}</A>
                        <Show when={finding.message}>
                          <span class="muted"> — {finding.message}</span>
                        </Show>
                      </td>
                      <td>
                        <SeverityBadge severity={finding.severity} />
                      </td>
                      <td>{capitalize(finding.enforcement)}</td>
                      <td>{formatDay(finding.openedAt)}</td>
                      <td class="numeric">{finding.ageDays.toLocaleString("en")}</td>
                      <td>
                        {closeReasonLabel(finding.closeReason)}
                        <Show when={finding.closedAt}>
                          <span class="muted"> {formatDay(finding.closedAt)}</span>
                        </Show>
                        <Show when={finding.regression}>
                          {" "}
                          <span class="tag tag-warning">Regression</span>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
          <MoreButton list={list} noun="finding" />
        </Show>
      </Async>
    </>
  );
}
