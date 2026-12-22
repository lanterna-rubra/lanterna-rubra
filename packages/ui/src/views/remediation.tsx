/** Remediation: what the installation may write, what stops it, what the next run would open — and campaigns. */
import { createMemo, createSignal, For, refresh, Show } from "solid-js";

import { A, Async, Empty, Notice, PageHeader, Section, Stat, TableFrame } from "../components/basics.tsx";
import { createAction, useTitle } from "../components/hooks.ts";
import { describeSelector, formatDateTime, formatDay, plural, relativeTime } from "../lib/format.ts";
import { hrefOf } from "../lib/routes.ts";
import type { Campaign, CampaignState, FixState, RemediationStatus } from "../lib/types.ts";
import { api, can, installationChanged } from "../state.ts";
import { STATES } from "./fixes.tsx";

const CAMPAIGN_STATES: Record<CampaignState, { label: string; tone: "going" | "good" | "quiet" }> = {
  active: { label: "Active", tone: "going" },
  paused: { label: "Paused", tone: "quiet" },
  completed: { label: "Completed", tone: "good" },
  cancelled: { label: "Cancelled", tone: "quiet" },
};

export function CampaignStateTag(props: { state: CampaignState }) {
  return <span class={["tag", `fix-${CAMPAIGN_STATES[props.state].tone}`]}>{CAMPAIGN_STATES[props.state].label}</span>;
}

/** Whether a connection of the installation can be written to. The page says it once where it cannot. */
export const writable = (status: RemediationStatus): boolean => status.connections.some((connection) => connection.mode === "read-write");

/** What an installation that only reads is told, once, where the controls would be. */
export function NeedsWriteAccess() {
  return (
    <Notice kind="info">
      <strong>Fixes need write access.</strong> No connection of this installation is read-write, so no pull request is opened and there is
      nothing to control here. A connection becomes read-write when the control repo declares it (<code>mode: read-write</code>) and the
      provider grants the permissions.
    </Notice>
  );
}

/** Campaigns as rows: what each rolls out, how fast, and how far it has come. */
export function CampaignsTable(props: { campaigns: Campaign[]; label: string; recipe?: boolean }) {
  return (
    <TableFrame label={props.label}>
      <table class="table">
        <thead>
          <tr>
            <th scope="col">Campaign</th>
            <th scope="col">State</th>
            <th scope="col" class="numeric">
              Per run
            </th>
            <th scope="col" class="numeric">
              Opened
            </th>
            <th scope="col" class="numeric">
              Merged
            </th>
            <th scope="col" class="numeric">
              Declined
            </th>
            <th scope="col" class="numeric">
              Open now
            </th>
          </tr>
        </thead>
        <tbody>
          <For each={props.campaigns}>
            {(campaign) => (
              <tr>
                <th scope="row" class="wrap">
                  <A href={hrefOf({ name: "campaign", id: campaign.id })}>{campaign.name ?? `Campaign ${campaign.id}`}</A>
                  <span class="row-note">
                    <Show when={props.recipe !== false}>{campaign.recipeId} · </Show>
                    {describeSelector(campaign.selector)}
                  </span>
                </th>
                <td>
                  <CampaignStateTag state={campaign.state} />
                </td>
                <td class="numeric">{campaign.rate}</td>
                <td class="numeric">{campaign.counts.opened}</td>
                <td class="numeric">{campaign.counts.merged}</td>
                <td class="numeric">{campaign.counts.declined}</td>
                <td class="numeric">{campaign.counts.open}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </TableFrame>
  );
}

const WHY_NOT: Record<string, string> = {
  manual: "the policy leaves the fix to a person",
  disabled: "the policy turns the fix off",
  readOnly: "the connection is read-only",
  underWay: "a fix is under way or its pull request is open",
  cooldown: "a pull request was declined not long ago",
  suspended: "auto mode is suspended for the recipe",
  unchanged: "the fix did not hold there, and nothing has changed since",
  withoutEffect: "a merged pull request did not make the recipe pass",
};

const HELD: Array<[keyof RemediationStatus["next"]["held"], string]> = [
  ["run", "the limit per run"],
  ["recipe", "the limit per recipe per run"],
  ["repository", "the limit of open pull requests per repository"],
  ["campaignRate", "the rate of a campaign"],
  ["stopped", "a recipe whose fix was rejected too often in this run"],
];

export function RemediationPage() {
  useTitle(() => "Remediation");
  const status = createMemo(() => api.call("remediation"));
  const campaigns = createMemo(async () => (can("fixes:read") ? (await api.call("campaigns")).items : []));
  const [asking, setAsking] = createSignal(false);
  const [reason, setReason] = createSignal("");
  const again = async () => {
    setAsking(false);
    setReason("");
    installationChanged();
    await refresh(status);
  };
  const pause = createAction(async () => {
    await api.call("pauseRemediation", { body: reason().trim() === "" ? {} : { reason: reason().trim() } });
    await again();
  });
  const resume = createAction(async () => {
    await api.call("resumeRemediation");
    await again();
  });
  const [resuming, setResuming] = createSignal<string | null>(null);
  const [failure, setFailure] = createSignal<string | null>(null);
  const resumeRecipe = async (id: string) => {
    setResuming(id);
    setFailure(null);
    try {
      await api.call("resumeRecipe", { params: { id }, body: {} });
      await refresh(status);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "That did not work. Try again.");
    } finally {
      setResuming(null);
    }
  };
  const controls = () => can("remediation:control") && writable(status());
  const held = () => HELD.filter(([name]) => status().next.held[name] > 0);
  const notOpened = () => Object.entries(status().next.not).filter(([, count]) => count > 0);
  const states = () => (Object.entries(status().fixes) as Array<[FixState, number]>).filter(([, count]) => count > 0);

  return (
    <Async>
      <PageHeader
        title="Remediation"
        lead="What the installation may write to repositories, what stops it, and what the next run would open by itself. Every write is a pull request for people to review; nothing is merged here."
        actions={
          <Show when={controls()}>
            <Show
              when={status().pausedByOperator}
              fallback={
                <Show when={!asking()}>
                  <button type="button" class="button button-danger" onClick={() => setAsking(true)}>
                    Pause everything
                  </button>
                </Show>
              }
            >
              <button type="button" class="button button-primary" disabled={resume.busy()} onClick={() => void resume.run()}>
                {resume.busy() ? "Resuming…" : "Resume"}
              </button>
            </Show>
          </Show>
        }
      />
      <Show when={pause.error() ?? resume.error() ?? failure()}>{(message) => <Notice kind="error">{message()}</Notice>}</Show>
      <Show when={asking() && controls()}>
        <form
          class="form confirm"
          onSubmit={(event) => {
            event.preventDefault();
            void pause.run();
          }}
        >
          <p>
            <strong>Pause everything?</strong> No pull request will be opened, updated or closed by the engine, for any recipe, any policy
            and any campaign, until somebody resumes it. Pull requests that are open stay open.
          </p>
          <label>
            Why (kept in the audit log)
            <input type="text" name="reason" maxlength="500" value={reason()} onInput={(event) => setReason(event.currentTarget.value)} />
          </label>
          <div class="actions">
            <button type="submit" class="button button-danger" disabled={pause.busy()}>
              {pause.busy() ? "Pausing…" : "Pause it now"}
            </button>
            <button type="button" class="button button-quiet" onClick={() => setAsking(false)}>
              Keep it running
            </button>
          </div>
        </form>
      </Show>

      <Show when={!writable(status())}>
        <NeedsWriteAccess />
      </Show>
      <Show when={status().pausedByOperator}>
        {(by) => (
          <Notice kind="warning">
            <strong>Paused by {by().by}</strong> {relativeTime(by().at)}
            {by().reason ? `: ${by().reason}` : "."} Nothing is opened, updated or closed until it is resumed.
          </Notice>
        )}
      </Show>
      <Show when={status().pausedByConfiguration}>
        <Notice kind="warning">
          <strong>Paused by the control repo.</strong> <code>lanterna-rubra.yml</code> says <code>remediation.paused: true</code>. It is
          resumed there, not here.
        </Notice>
      </Show>
      <Show when={status().dryRun}>
        <Notice kind="info">
          <strong>Dry-run mode.</strong> <code>lanterna-rubra.yml</code> says <code>remediation.dryRun: true</code>: fixes are generated and
          checked, and nothing is delivered.
        </Notice>
      </Show>

      <Section title="Connections" note="The mode in effect is the lesser of what the control repo declares and what the provider grants.">
        <TableFrame label="Connections and what may be written to them">
          <table class="table">
            <thead>
              <tr>
                <th scope="col">Connection</th>
                <th scope="col">Declared</th>
                <th scope="col">In effect</th>
                <th scope="col">Why</th>
                <th scope="col">Workflow files</th>
                <th scope="col">Asked the provider</th>
              </tr>
            </thead>
            <tbody>
              <For each={status().connections}>
                {(connection) => (
                  <tr>
                    <th scope="row">{connection.id}</th>
                    <td>{connection.declared}</td>
                    <td>
                      <span class={["tag", connection.mode === "read-write" ? "fix-good" : "fix-quiet"]}>{connection.mode}</span>
                    </td>
                    <td class="wrap">
                      {connection.reason ?? <span class="muted">—</span>}
                      <Show when={connection.missing.length > 0}>
                        <span class="row-note">Missing: {connection.missing.join(", ")}</span>
                      </Show>
                    </td>
                    {/* Workflow files are set apart at GitHub alone: elsewhere a pipeline's file is a file. */}
                    <td>
                      {connection.provider !== "github"
                        ? "Changed as any other file"
                        : connection.workflows
                          ? "May be changed"
                          : "Never changed"}
                    </td>
                    <td>{connection.checkedAt === null ? <span class="muted">Not yet</span> : relativeTime(connection.checkedAt)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </TableFrame>
      </Section>

      <Section
        title="Limits, and what the next run would open"
        note="Set in lanterna-rubra.yml. Counted by the same code the run uses, as things stand now."
      >
        <div class="stats">
          <Stat
            label="Would be opened by itself"
            value={status().next.wouldOpen.toLocaleString("en")}
            note={`of ${plural(status().next.candidates, "failure")} a policy or a campaign would fix`}
          />
          <Stat label="New pull requests per run" value={status().limits.maxNewPerRun.toLocaleString("en")} note="at most" />
          <Stat label="Per recipe, per run" value={status().limits.maxNewPerRecipePerRun.toLocaleString("en")} note="at most" />
          <Stat label="Open per repository" value={status().limits.maxOpenPerRepository.toLocaleString("en")} note="at most" />
          <Stat label="Wait after a decline" value={plural(status().limits.declineCooldownDays, "day")} />
          <Stat
            label="Auto mode is suspended above"
            value={`${Math.round(status().limits.declineThreshold * 100)}%`}
            note={`declined, of at least ${status().limits.declineMinSample} decided in 30 days`}
          />
        </div>
        <Show when={held().length > 0}>
          <p>
            Held back for later runs:{" "}
            {held()
              .map(([name, why]) => `${status().next.held[name]} by ${why}`)
              .join("; ")}
            .
          </p>
        </Show>
        <Show when={notOpened().length > 0}>
          <p class="muted">
            Failures with a fix that are not opened by themselves:{" "}
            {notOpened()
              .map(([why, count]) => `${count} because ${WHY_NOT[why] ?? why}`)
              .join("; ")}
            .
          </p>
        </Show>
        <Show when={status().next.first.length > 0}>
          <TableFrame label="The first pull requests the next run would open">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Recipe</th>
                  <th scope="col">Asked for by</th>
                </tr>
              </thead>
              <tbody>
                <For each={status().next.first}>
                  {(item) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "fix", repositoryId: item.repositoryId, recipeId: item.recipeId })}>{item.repository}</A>
                      </th>
                      <td>{item.recipeId}</td>
                      <td>
                        <Show when={item.campaignId} fallback="A policy">
                          {(id) => <A href={hrefOf({ name: "campaign", id: id() })}>Campaign {id()}</A>}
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
        title="Recipes whose auto mode is suspended"
        note="A recipe whose pull requests are declined too often stops being opened by itself, until its fix changes or somebody resumes it. A person can still ask for its fix."
      >
        <Show when={status().suspended.length > 0} fallback={<p class="muted">None.</p>}>
          <TableFrame label="Recipes whose auto mode is suspended">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Recipe</th>
                  <th scope="col">Since</th>
                  <th scope="col">Why</th>
                  <th scope="col">
                    <span class="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={status().suspended}>
                  {(item) => (
                    <tr>
                      <th scope="row">
                        <A href={hrefOf({ name: "recipe", id: item.recipeId })}>{item.recipeId}</A>
                      </th>
                      <td>
                        <span title={formatDateTime(item.at)}>{relativeTime(item.at)}</span>
                        <span class="row-note">by {item.by === "breaker" ? "the engine" : item.by}</span>
                      </td>
                      <td class="wrap">
                        {item.reason ??
                          (item.decided !== undefined ? `${item.declined} of ${item.decided} pull requests were declined.` : "—")}
                      </td>
                      <td class="actions">
                        <Show when={can("remediation:control")}>
                          <button
                            type="button"
                            class="button button-small"
                            disabled={resuming() === item.recipeId}
                            onClick={() => void resumeRecipe(item.recipeId)}
                          >
                            Resume<span class="visually-hidden"> auto mode of {item.recipeId}</span>
                          </button>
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

      <Show when={can("fixes:read")}>
        <Section
          title="Campaigns"
          note="A campaign rolls one recipe's fix out to many repositories, a number of pull requests per run. One is started on the recipe's page."
        >
          <Show when={campaigns().length > 0} fallback={<p class="muted">No campaign has been started.</p>}>
            <CampaignsTable campaigns={campaigns()} label="Campaigns" />
          </Show>
        </Section>

        <Section title="Fixes, by state">
          <Show when={states().length > 0} fallback={<p class="muted">No fix has been asked for yet.</p>}>
            <ul class="tags tags-list">
              <For each={states()}>
                {([state, count]) => (
                  <li>
                    <A href={`/fixes?state=${state}`}>
                      {STATES[state]?.label ?? state}: {count.toLocaleString("en")}
                    </A>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Section>
      </Show>
    </Async>
  );
}

export function CampaignPage(props: { id: number }) {
  const campaign = createMemo(() => api.call("campaign", { params: { id: props.id } }));
  const title = () => campaign().name ?? `Campaign ${props.id}`;
  useTitle(title);
  const [asking, setAsking] = createSignal(false);
  const change = (operation: "pauseCampaign" | "resumeCampaign" | "cancelCampaign") =>
    createAction(async () => {
      await api.call(operation, { params: { id: props.id }, body: {} });
      setAsking(false);
      await refresh(campaign);
    });
  const pause = change("pauseCampaign");
  const resume = change("resumeCampaign");
  const cancel = change("cancelCampaign");
  const live = () => campaign().state === "active" || campaign().state === "paused";
  const busy = () => pause.busy() || resume.busy() || cancel.busy();

  return (
    <Async on={props.id}>
      <PageHeader
        title={title()}
        back={{ href: "/remediation", label: "Remediation" }}
        lead={
          <>
            Rolls the fix of <A href={hrefOf({ name: "recipe", id: campaign().recipeId })}>{campaign().recipeId}</A> out to{" "}
            {describeSelector(campaign().selector).replace(/^./, (first) => first.toLowerCase())}, {plural(campaign().rate, "pull request")}{" "}
            per run at most.
          </>
        }
        actions={
          <Show when={can("campaigns:manage") && live()}>
            <Show when={campaign().state === "active"}>
              <button type="button" class="button" disabled={busy()} onClick={() => void pause.run()}>
                {pause.busy() ? "Pausing…" : "Pause"}
              </button>
            </Show>
            <Show when={campaign().state === "paused"}>
              <button type="button" class="button button-primary" disabled={busy()} onClick={() => void resume.run()}>
                {resume.busy() ? "Resuming…" : "Resume"}
              </button>
            </Show>
            <Show
              when={asking()}
              fallback={
                <button type="button" class="button button-quiet" disabled={busy()} onClick={() => setAsking(true)}>
                  Cancel the campaign
                </button>
              }
            >
              <button type="button" class="button button-danger" disabled={busy()} onClick={() => void cancel.run()}>
                Cancel it now
              </button>
              <button type="button" class="button button-quiet" onClick={() => setAsking(false)}>
                Keep it
              </button>
            </Show>
          </Show>
        }
      />
      <Show when={pause.error() ?? resume.error() ?? cancel.error()}>{(message) => <Notice kind="error">{message()}</Notice>}</Show>
      <Show when={asking()}>
        <p class="muted" role="status">
          A cancelled campaign opens nothing more and cannot be resumed. The pull requests it opened stay open.
        </p>
      </Show>

      <p>
        <CampaignStateTag state={campaign().state} /> Started by {campaign().createdBy} on {formatDay(campaign().createdAt)}.
        <Show when={campaign().changedBy}>
          {" "}
          {CAMPAIGN_STATES[campaign().state].label} by {campaign().changedBy} {relativeTime(campaign().changedAt)}
          {campaign().reason ? `: ${campaign().reason}` : "."}
        </Show>
      </p>

      <div class="stats">
        <Stat label="Repositories it covers" value={campaign().covered.toLocaleString("en")} note="where the recipe is applied" />
        <Stat label="Fail the recipe now" value={campaign().failing.toLocaleString("en")} />
        <Stat label="Still to get a pull request" value={campaign().remaining.toLocaleString("en")} />
        <Stat label="Pull requests opened" value={campaign().counts.opened.toLocaleString("en")} />
        <Stat label="Merged" value={campaign().counts.merged.toLocaleString("en")} />
        <Stat label="Declined" value={campaign().counts.declined.toLocaleString("en")} />
        <Stat label="Open now" value={campaign().counts.open.toLocaleString("en")} />
      </div>
      <Show when={campaign().counts.rejected + campaign().counts.dryRun + campaign().counts.underWay > 0}>
        <p class="muted">
          {[
            campaign().counts.underWay > 0 ? `${plural(campaign().counts.underWay, "fix", "fixes")} under way` : "",
            campaign().counts.rejected > 0
              ? `${plural(campaign().counts.rejected, "fix", "fixes")} did not hold and delivered nothing`
              : "",
            campaign().counts.dryRun > 0 ? `${plural(campaign().counts.dryRun, "fix", "fixes")} stopped at the change (dry run)` : "",
          ]
            .filter((part) => part !== "")
            .join("; ")}
          .
        </p>
      </Show>

      <Section title="Day by day" note="What happened to its pull requests on each day something did.">
        <Show
          when={campaign().days.length > 0}
          fallback={<Empty title="Nothing has happened yet">It opens its first pull requests in the next run.</Empty>}
        >
          <TableFrame label="The campaign, day by day">
            <table class="table">
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col" class="numeric">
                    Opened
                  </th>
                  <th scope="col" class="numeric">
                    Merged
                  </th>
                  <th scope="col" class="numeric">
                    Declined
                  </th>
                  <th scope="col" class="numeric">
                    Did not hold
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={campaign().days}>
                  {(day) => (
                    <tr>
                      <th scope="row">{formatDay(day.day)}</th>
                      <td class="numeric">{day.opened}</td>
                      <td class="numeric">{day.merged}</td>
                      <td class="numeric">{day.declined}</td>
                      <td class="numeric">{day.rejected}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </TableFrame>
        </Show>
      </Section>
    </Async>
  );
}
