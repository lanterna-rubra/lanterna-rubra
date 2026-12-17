/** A fix: asking for one, what became of it, and the change it makes. */
import { createMemo, For, refresh, Show } from "solid-js";

import { A, Async, Empty, Notice, PageHeader, Section, TableFrame } from "../components/basics.tsx";
import { createAction, usePolling, useTitle } from "../components/hooks.ts";
import { parseDiff } from "../lib/diff.ts";
import { formatDateTime, plural, relativeTime } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Fix, FixState } from "../lib/types.ts";
import { api, can } from "../state.ts";

/** The states in which a fix is still on its way to a pull request. */
const ON_ITS_WAY: FixState[] = ["requested", "generating", "verified", "delivering"];

const STATES: Record<FixState, { label: string; tone: "going" | "good" | "bad" | "quiet"; means: string }> = {
  requested: { label: "Asked for", tone: "going", means: "It waits for a worker to generate the change." },
  generating: { label: "Generating", tone: "going", means: "The change is being generated and checked." },
  verified: { label: "Checked", tone: "going", means: "The change was checked: with it, the recipe passes. It waits to be delivered." },
  delivering: { label: "Delivering", tone: "going", means: "The pull request is being opened." },
  open: { label: "Pull request open", tone: "good", means: "Its pull request is open, and waits for someone to merge or close it." },
  merged: { label: "Merged", tone: "good", means: "Its pull request was merged." },
  declined: { label: "Declined", tone: "quiet", means: "A person closed its pull request without merging it." },
  obsolete: { label: "Closed", tone: "quiet", means: "Its pull request was closed here: it was no longer needed." },
  rejected: { label: "Rejected", tone: "bad", means: "The change did not pass the checks, and nothing was delivered." },
  not_needed: { label: "Not needed", tone: "quiet", means: "There was nothing to fix: the recipe no longer failed." },
  failed: { label: "Failed", tone: "bad", means: "It could not be delivered." },
  abandoned: { label: "Abandoned", tone: "quiet", means: "The repository is gone, archived or out of scope." },
  dry_run: { label: "Change only", tone: "quiet", means: "The change was generated and checked. Nothing was delivered." },
};

export function FixStateTag(props: { state: FixState }) {
  return <span class={["tag", `fix-${STATES[props.state]?.tone ?? "quiet"}`]}>{STATES[props.state]?.label ?? props.state}</span>;
}

const ACTIONS = { create: "Added", modify: "Changed", delete: "Deleted" } as const;

/** A change set, as a diff a person can read: file by file, what was added and what was taken away. */
export function DiffView(props: { diff: string }) {
  const files = createMemo(() => parseDiff(props.diff));
  return (
    <div class="diff">
      <p class="section-note">
        {plural(files().length, "file")}:{" "}
        {plural(
          files().reduce((sum, file) => sum + file.added, 0),
          "line",
        )}{" "}
        added, {files().reduce((sum, file) => sum + file.removed, 0)} removed.
      </p>
      <For each={files()}>
        {(file) => (
          <section class="diff-file">
            <h3>
              <span class={["tag", `diff-${file.action}`]}>{ACTIONS[file.action]}</span> <code>{file.path}</code>
            </h3>
            <div class="diff-scroll" role="region" aria-label={`The change to ${file.path}`} tabindex="0">
              <Show when={file.hunks.length > 0} fallback={<p class="muted diff-empty">An empty file.</p>}>
                <For each={file.hunks}>
                  {(hunk) => (
                    <>
                      <div class="diff-line diff-hunk">{hunk.header}</div>
                      <For each={hunk.lines}>
                        {(line) => (
                          <div class={["diff-line", `diff-${line.kind}`]}>
                            <span class="diff-mark">
                              {line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "}
                              <span class="visually-hidden">
                                {line.kind === "add" ? "added: " : line.kind === "remove" ? "removed: " : ""}
                              </span>
                            </span>
                            <span class="diff-text">{line.kind === "note" ? `(${line.text})` : line.text}</span>
                          </div>
                        )}
                      </For>
                    </>
                  )}
                </For>
              </Show>
            </div>
          </section>
        )}
      </For>
    </div>
  );
}

/** One fix in words: its state, why, and where its pull request is. */
function FixFacts(props: { fix: Fix }) {
  return (
    <>
      <p>
        <FixStateTag state={props.fix.state} /> {STATES[props.fix.state]?.means}
        <Show when={props.fix.effect === "fixed"}> The recipe passes since.</Show>
        <Show when={props.fix.effect === "none"}> The recipe still fails.</Show>
      </p>
      <Show when={props.fix.reason}>
        <p class="wrap">{props.fix.reason}</p>
      </Show>
      <Show when={props.fix.takenOver}>
        <Notice kind="info">
          Somebody has pushed commits of their own to its branch. From then on it is theirs: nothing here changes it.
        </Notice>
      </Show>
      <dl class="facts">
        <Show when={props.fix.pullRequest}>
          {(pull) => (
            <div>
              <dt>Pull request</dt>
              <dd>
                <a href={pull().url} rel="noopener noreferrer">
                  #{pull().number} at the provider
                </a>
              </dd>
            </div>
          )}
        </Show>
        <div>
          <dt>Asked for by</dt>
          <dd>
            {props.fix.requestedBy}{" "}
            <span class="muted" title={props.fix.requestedAt}>
              · {relativeTime(props.fix.requestedAt)}
            </span>
          </dd>
        </div>
        <Show when={props.fix.branch}>
          <div>
            <dt>Branch</dt>
            <dd>
              <code>{props.fix.branch}</code>
            </dd>
          </div>
        </Show>
        <Show when={props.fix.baseSha}>
          <div>
            <dt>Checked on commit</dt>
            <dd>
              <code>{props.fix.baseSha?.slice(0, 10)}</code>
            </dd>
          </div>
        </Show>
        <Show when={props.fix.runId}>
          {(run) => (
            <div>
              <dt>Run</dt>
              <dd>
                <A href={hrefOf({ name: "run", id: run() })}>run {run()}</A>
              </dd>
            </div>
          )}
        </Show>
      </dl>
    </>
  );
}

export function FixPage(props: { repositoryId: number; recipeId: string }) {
  useTitle(() => `Fix of ${props.recipeId}`);
  const data = createMemo(async () => {
    const where = { id: props.repositoryId, recipeId: props.recipeId };
    const [repository, state] = await Promise.all([
      api.call("repository", { params: { id: where.id } }),
      api.call("fixability", { params: where }),
    ]);
    const fix = state.live ?? state.last;
    const diff = fix?.diffAvailable ? await api.call("fixDiff", { params: { id: fix.id } }) : null;
    return { repository, state, fix, diff };
  });
  // While a fix is on its way, the page follows it.
  usePolling(data, 2000, () => ON_ITS_WAY.includes(data().fix?.state as FixState));
  const ask = (preview: boolean) =>
    createAction(async () => {
      const fix = await api.call("proposeFix", { params: { id: props.repositoryId, recipeId: props.recipeId }, body: { preview } });
      await refresh(data);
      return fix;
    });
  const propose = ask(false);
  const preview = ask(true);
  const busy = () => propose.busy() || preview.busy();

  return (
    <Async on={`${props.repositoryId}/${props.recipeId}`}>
      <PageHeader
        title={`Fix of ${props.recipeId}`}
        back={{ href: hrefOf({ name: "repository", id: props.repositoryId }), label: data().repository.fullName }}
        lead={
          <>
            What the recipe <A href={hrefOf({ name: "recipe", id: props.recipeId })}>{props.recipeId}</A> would change in{" "}
            {data().repository.fullName} so that it passes — as one pull request, opened for people to review. Nothing is merged here.
          </>
        }
        actions={
          <Show when={can("fix:propose")}>
            <button type="button" class="button" disabled={busy() || !data().state.canPropose} onClick={() => void propose.run()}>
              {propose.busy() ? "Asking…" : "Propose fix"}
            </button>
            <button
              type="button"
              class="button button-quiet"
              disabled={busy() || !data().state.canPreview}
              onClick={() => void preview.run()}
            >
              {preview.busy() ? "Asking…" : "Show the change first"}
            </button>
          </Show>
        }
      />
      <Show when={propose.error() ?? preview.error()}>{(message) => <Notice kind="error">{message()}</Notice>}</Show>
      <Show when={data().state.refusal}>
        {(refusal) => (
          <Notice kind={refusal().code === "fix_in_progress" ? "info" : "warning"}>
            <strong>A pull request cannot be proposed now.</strong> {refusal().reason}
            <Show when={data().state.canPreview && can("fix:propose")}> The change itself can still be shown.</Show>
          </Notice>
        )}
      </Show>
      <Show when={ON_ITS_WAY.includes(data().fix?.state as FixState)}>
        <p class="muted" role="status">
          The page follows it.
        </p>
      </Show>

      <Section title={data().state.live ? "The fix under way" : "The latest fix"}>
        <Show
          when={data().fix}
          fallback={
            <Empty title="No fix has been asked for here">
              {can("fix:propose") && data().state.canPropose
                ? "Ask for the pull request, or look at the change first."
                : can("fix:propose") && data().state.canPreview
                  ? "The change can be shown without delivering anything."
                  : undefined}
            </Empty>
          }
        >
          {(fix) => <FixFacts fix={fix()} />}
        </Show>
      </Section>

      <Show when={data().fix}>
        {(fix) => (
          <Section title="The change" note={fix().title ?? undefined}>
            <Show
              when={data().diff?.available ? data().diff : null}
              fallback={
                <p class="muted">
                  {fix().changeSetHash === null
                    ? "There is no change to show yet."
                    : "The content of the change is no longer stored. It is kept for a while after a fix ends."}
                </p>
              }
            >
              {(diff) => <DiffView diff={diff().diff} />}
            </Show>
          </Section>
        )}
      </Show>
    </Async>
  );
}

/** The fixes of one repository: what is under way, and what became of the earlier ones. */
export function RepositoryFixes(props: { repositoryId: number }) {
  const fixes = createMemo(() => api.call("fixes", { query: { repositoryId: props.repositoryId, limit: 50 } }));
  return (
    <Show when={fixes().items.length > 0} fallback={<p class="muted">No fix has been asked for here.</p>}>
      <TableFrame label="Fixes of this repository">
        <table class="table">
          <thead>
            <tr>
              <th scope="col">Recipe</th>
              <th scope="col">State</th>
              <th scope="col">Pull request</th>
              <th scope="col">Why</th>
              <th scope="col">Asked for</th>
            </tr>
          </thead>
          <tbody>
            <For each={fixes().items}>
              {(fix) => (
                <tr>
                  <th scope="row">
                    <A href={hrefOf({ name: "fix", repositoryId: fix.repositoryId, recipeId: fix.recipeId })}>{fix.recipeId}</A>
                  </th>
                  <td>
                    <FixStateTag state={fix.state} />
                  </td>
                  <td>
                    <Show when={fix.pullRequest} fallback={<span class="muted">—</span>}>
                      {(pull) => (
                        <a href={pull().url} rel="noopener noreferrer">
                          #{pull().number}
                        </a>
                      )}
                    </Show>
                  </td>
                  <td class="wrap">{fix.reason ?? <span class="muted">—</span>}</td>
                  <td>
                    <span title={formatDateTime(fix.requestedAt)}>{relativeTime(fix.requestedAt)}</span>
                    <span class="muted"> · {fix.requestedBy}</span>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </TableFrame>
    </Show>
  );
}
