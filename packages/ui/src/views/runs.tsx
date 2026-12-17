/** Runs: what the server did, how long each stage took, and what went wrong. */
import { createMemo, For, Match, Show, Switch } from "solid-js";

import { A, Async, Empty, Notice, PageHeader, Section, TableFrame } from "../components/basics.tsx";
import { createAction, usePolling, useTitle } from "../components/hooks.ts";
import { createPaged, MoreButton } from "../components/paged.tsx";
import { capitalize, formatDateTime, formatDuration, relativeTime, stageDuration } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Run } from "../lib/types.ts";
import { api, can } from "../state.ts";

const KINDS: Record<Run["kind"], string> = {
  incremental: "Incremental",
  full: "Full",
  rescan: "Rescan of one repository",
  recipe: "One recipe everywhere",
  fix: "A fix for one repository",
  campaign: "A campaign's pull requests",
  preview: "A preview of one recipe",
};
const STATUSES: Record<Run["status"], string> = {
  pending: "Waiting",
  running: "In progress",
  completed: "Completed",
  failed: "Failed",
  skipped: "Skipped",
};

export function RunStatus(props: { status: Run["status"] }) {
  return <span class={["tag", `run-${props.status}`]}>{STATUSES[props.status] ?? props.status}</span>;
}

const duration = (run: Run): string =>
  run.startedAt === null
    ? "—"
    : formatDuration((run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now()) - new Date(run.startedAt).getTime());

const asker = (run: Run): string =>
  run.trigger === "schedule" ? "The schedule" : run.trigger === "startup" ? "Start-up" : (run.requestedBy ?? "The API");

export function Runs() {
  useTitle(() => "Runs");
  const list = createPaged(
    () => "runs",
    (_query, cursor) => api.call("runs", { query: { limit: 30, cursor } }),
  );
  const incremental = createAction(() => api.call("startRun", { body: { kind: "incremental" } }));
  const full = createAction(() => api.call("startRun", { body: { kind: "full" } }));
  return (
    <>
      <PageHeader
        title="Runs"
        lead="A run reads the organizations, evaluates what changed, and writes the day's scores. An incremental run evaluates only what changed; a full run evaluates everything again."
        actions={
          <Show when={can("scan:trigger")}>
            <button type="button" class="button" disabled={incremental.busy()} onClick={() => void incremental.run()}>
              Start an incremental run
            </button>
            <button type="button" class="button button-quiet" disabled={full.busy()} onClick={() => void full.run()}>
              Start a full run
            </button>
          </Show>
        }
      />
      <For each={[incremental, full]}>
        {(action) => (
          <>
            <Show when={action.done()}>
              {(run) => (
                <Notice kind="success">
                  <A href={hrefOf({ name: "run", id: run().id })}>Run {run().id}</A> was asked for. It waits behind a run that is in
                  progress.
                </Notice>
              )}
            </Show>
            <Show when={action.error()}>
              <Notice kind="error">{action.error()}</Notice>
            </Show>
          </>
        )}
      </For>
      <Async>
        <Show
          when={list.items().length > 0}
          fallback={<Empty title="There has been no run yet">The first one starts by the schedule, or when someone asks for it.</Empty>}
        >
          <TableFrame label="Runs">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Status</th>
                  <th scope="col">Asked by</th>
                  <th scope="col">Started</th>
                  <th scope="col" class="numeric">
                    Took
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={list.items()}>
                  {(run) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "run", id: run.id })}>Run {run.id}</A>
                      </th>
                      <td>{KINDS[run.kind] ?? run.kind}</td>
                      <td class="wrap">
                        <RunStatus status={run.status} />
                        <Show when={run.status === "running" && run.stage}>
                          <span class="muted"> {run.stage}</span>
                        </Show>
                        <Show when={run.error}>
                          <span class="row-note">{run.error}</span>
                        </Show>
                      </td>
                      <td>{asker(run)}</td>
                      <td>
                        <span title={formatDateTime(run.startedAt ?? run.createdAt)}>{relativeTime(run.startedAt ?? run.createdAt)}</span>
                      </td>
                      <td class="numeric">{duration(run)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
          <MoreButton list={list} noun="run" />
        </Show>
      </Async>
    </>
  );
}

const words = (key: string): string =>
  capitalize(
    key
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replaceAll("_", " ")
      .toLowerCase(),
  );

/** A value of a run's record — counts, lists, nested groups — as text a person can read. */
function Facts(props: { value: unknown }) {
  const kind = () => {
    const value = props.value;
    if (value === null || value === undefined || value === "") return "nothing";
    if (Array.isArray(value))
      return value.length === 0 ? "nothing" : value.every((item) => item !== null && typeof item === "object") ? "records" : "list";
    if (typeof value === "object") return Object.keys(value).length === 0 ? "nothing" : "group";
    return "plain";
  };
  const plain = () => {
    const value = props.value;
    return typeof value === "number" ? value.toLocaleString("en") : typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
  };
  return (
    <Switch>
      <Match when={kind() === "nothing"}>
        <span class="muted">None</span>
      </Match>
      <Match when={kind() === "plain"}>
        <span class="number">{plain()}</span>
      </Match>
      <Match when={kind() === "list"}>{(props.value as unknown[]).map(String).join(", ")}</Match>
      <Match when={kind() === "records"}>
        <ul class="plain-list">
          <For each={props.value as unknown[]}>
            {(item) => (
              <li>
                <Facts value={item} />
              </li>
            )}
          </For>
        </ul>
      </Match>
      <Match when={kind() === "group"}>
        <dl class="facts">
          <For each={Object.entries(props.value as Record<string, unknown>)}>
            {([key, value]) => (
              <div>
                <dt>{words(key)}</dt>
                <dd>
                  <Facts value={value} />
                </dd>
              </div>
            )}
          </For>
        </dl>
      </Match>
    </Switch>
  );
}

export function RunPage(props: { id: number }) {
  const run = createMemo(() => api.call("run", { params: { id: props.id } }));
  useTitle(() => `Run ${props.id}`);
  // While it is under way, the page follows it.
  usePolling(run, 5000, () => run().status === "running" || run().status === "pending");
  const stages = createMemo(() =>
    Object.entries(run().stages).sort(([, a], [, b]) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime()),
  );
  const health = createMemo(() => {
    const { durationsMs: _durations, apiCalls: _calls, ...rest } = run().health as Record<string, unknown>;
    return rest;
  });
  return (
    <Async on={props.id}>
      <PageHeader
        title={`Run ${props.id}`}
        back={{ href: "/runs", label: "Runs" }}
        lead={
          <>
            <RunStatus status={run().status} /> {KINDS[run().kind] ?? run().kind} · asked by {asker(run())} ·{" "}
            {formatDateTime(run().startedAt ?? run().createdAt)}
            <Show when={run().startedAt}> · took {duration(run())}</Show>
          </>
        }
      />
      <Show when={run().status === "running" || run().status === "pending"}>
        <Notice kind="info">
          {run().status === "pending"
            ? "This run is waiting for its turn."
            : `This run is in progress${run().stage ? `: ${run().stage}` : ""}.`}{" "}
          The page follows it.
        </Notice>
      </Show>
      <Show when={run().status === "failed"}>
        <Notice kind="error">
          <strong>This run failed.</strong> {run().error ?? "No reason was recorded."} Results and scores stay as the last run that
          completed left them.
        </Notice>
      </Show>
      <Show when={run().status === "skipped"}>
        <Notice kind="warning">This run was skipped: it came due while another run was still in progress, and is not made up for.</Notice>
      </Show>
      <Show when={run().params.repositoryId !== undefined}>
        <p>
          Of <A href={hrefOf({ name: "repository", id: run().params.repositoryId as number })}>repository {run().params.repositoryId}</A>.
        </p>
      </Show>
      <Show when={run().params.recipeId !== undefined}>
        <p>
          Of the recipe <A href={hrefOf({ name: "recipe", id: run().params.recipeId as string })}>{run().params.recipeId}</A>.
        </p>
      </Show>

      <Section title="Stages">
        <Show when={stages().length > 0} fallback={<p class="muted">No stage has started.</p>}>
          <TableFrame label="Stages of the run">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Stage</th>
                  <th scope="col">Started</th>
                  <th scope="col" class="numeric">
                    Took
                  </th>
                  <th scope="col">What it did</th>
                </tr>
              </thead>
              <tbody>
                <For each={stages()}>
                  {([name, stage]) => (
                    <tr>
                      <th scope="row">{capitalize(name)}</th>
                      <td>{formatDateTime(stage.startedAt)}</td>
                      <td class="numeric">
                        {formatDuration(stageDuration(stage))}
                        <Show when={!stage.finishedAt}>
                          <span class="muted"> so far</span>
                        </Show>
                      </td>
                      <td class="wrap">
                        <Show when={stage.detail && Object.keys(stage.detail).length > 0} fallback={<span class="muted">—</span>}>
                          <Facts value={stage.detail} />
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
        </Show>
      </Section>

      <Section
        title="What the run counted"
        note="A healthy run has no repository given up, no errors, no suspended recipe and no inconsistency."
      >
        <Show when={Object.keys(health()).length > 0} fallback={<p class="muted">The counts are written when the run finishes.</p>}>
          <Facts value={health()} />
        </Show>
      </Section>
    </Async>
  );
}
