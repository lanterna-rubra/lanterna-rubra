/** Exemptions: what is excused, why, until when — and which of them are no longer needed. */
import { createMemo, For, Show } from "solid-js";

import { A, Async, Empty, PageHeader, TableFrame } from "../components/basics.tsx";
import { useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import { capitalize, describeSelector, exemptionEnd, plural } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Exemption } from "../lib/types.ts";
import { api, queryValue, setQuery } from "../state.ts";

const STATES: Array<{ value: string; label: string }> = [
  { value: "", label: "All" },
  { value: "active", label: "In effect" },
  { value: "expiring", label: "Ending soon" },
  { value: "expired", label: "Ended" },
  { value: "permanent", label: "Without an end date" },
  { value: "removed", label: "Removed from the control repo" },
];
const STATE_LABELS: Record<Exemption["state"], string> = {
  active: "In effect",
  expiring: "Ending soon",
  expired: "Ended",
  permanent: "No end date",
  removed: "Removed",
};

export function Exemptions() {
  useTitle(() => "Exemptions");
  const filters = createMemo(() => ({ state: queryValue("state"), recipe: queryValue("recipe") }));
  const list = createPaged(filters, (query, cursor) => api.call("exemptions", { query: { ...query, limit: 50, cursor } }));
  return (
    <>
      <PageHeader
        title="Exemptions"
        lead="An exemption excuses a recipe on some repositories, for a stated reason, usually until a date. They are written in the control repo; this page reports them."
      />
      <div class="filters">
        <label>
          Show
          <select value={filters().state} onChange={(event) => setQuery({ state: event.currentTarget.value })}>
            <For each={STATES}>{(state) => <option value={state.value}>{state.label}</option>}</For>
          </select>
        </label>
      </div>
      <Show when={filters().recipe}>
        <p class="chips">
          <button type="button" class="chip" onClick={() => setQuery({ recipe: "" })}>
            Recipe: {filters().recipe} <span aria-hidden="true">×</span>
            <span class="visually-hidden"> (remove this filter)</span>
          </button>
        </p>
      </Show>
      <Async>
        <Show
          when={list.items().length > 0}
          fallback={
            <Empty title={filters().state || filters().recipe ? "No exemption matches" : "There are no exemptions"}>
              {filters().state || filters().recipe ? "Try another filter." : "None is written in the control repo."}
            </Empty>
          }
        >
          <TableFrame label="Exemptions">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Exemption</th>
                  <th scope="col">Recipe</th>
                  <th scope="col">Repositories</th>
                  <th scope="col">State</th>
                  <th scope="col">Covers</th>
                </tr>
              </thead>
              <tbody>
                <For each={list.items()}>
                  {(exemption) => (
                    <tr>
                      <th scope="row" class="wrap">
                        {exemption.id}
                        <span class="row-note">
                          {exemption.reason}
                          <Show when={exemption.ticket}> · {exemption.ticket}</Show>
                        </span>
                      </th>
                      <td>
                        <A href={hrefOf({ name: "recipe", id: exemption.recipeId })}>{exemption.recipeId}</A>
                      </td>
                      <td class="wrap">{describeSelector(exemption.repos)}</td>
                      <td>
                        <span class={["tag", { "tag-warning": exemption.state === "expiring" || exemption.state === "permanent" }]}>
                          {STATE_LABELS[exemption.state] ?? capitalize(exemption.state)}
                        </span>
                        <span class="row-note">{exemptionEnd(exemption)}</span>
                      </td>
                      <td>
                        {plural(exemption.covered.results, "result")}
                        <Show when={exemption.covered.passing > 0}>
                          <span class="row-note">
                            <strong>{exemption.covered.passing} already pass</strong> — the exemption is not needed there.
                          </span>
                        </Show>
                        <Show
                          when={
                            exemption.covered.results === 0 &&
                            (exemption.state === "active" || exemption.state === "expiring" || exemption.state === "permanent")
                          }
                        >
                          <span class="row-note">It matches nothing that is evaluated.</span>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
          <MoreButton list={list} noun="exemption" />
        </Show>
      </Async>
    </>
  );
}
