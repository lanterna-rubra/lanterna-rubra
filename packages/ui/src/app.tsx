/** The frame of every page: who is signed in, the navigation, the state of the installation, and the page itself. */
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";

import { A, Async, Empty, Failure } from "./components/basics.tsx";
import { usePolling, useTitle } from "./components/hooks.ts";
import { Icon, type IconName } from "./components/icons.tsx";
import { formatDateTime, relativeTime } from "./lib/format.ts";
import { hrefOf, returnPath, sectionOf } from "./lib/routes.ts";
import { api, can, installationChanges, loadSession, navigate, pathname, queryValue, route, session, signOut } from "./state.ts";
import { setTheme, type Theme, theme } from "./theme.ts";
import { Exemptions } from "./views/exemptions.tsx";
import { Findings } from "./views/findings.tsx";
import { Fixes, FixPage } from "./views/fixes.tsx";
import { Overview } from "./views/overview.tsx";
import { RecipePage, Recipes } from "./views/recipes.tsx";
import { CampaignPage, RemediationPage } from "./views/remediation.tsx";
import { Repositories, RepositoryPage } from "./views/repositories.tsx";
import { RunPage, Runs } from "./views/runs.tsx";
import { SignIn } from "./views/signin.tsx";
import { Tokens } from "./views/tokens.tsx";

const [bootError, setBootError] = createSignal<unknown>(null);
const boot = () => {
  setBootError(null);
  loadSession().catch((error) => setBootError(() => error));
};
boot();

const NAVIGATION: { section: IconName; href: string; label: string; needs?: string }[] = [
  { section: "overview", href: "/", label: "Overview" },
  { section: "repositories", href: "/repositories", label: "Repositories" },
  { section: "recipes", href: "/recipes", label: "Recipes" },
  { section: "findings", href: "/findings", label: "Findings" },
  { section: "exemptions", href: "/exemptions", label: "Exemptions" },
  { section: "fixes", href: "/fixes", label: "Fixes", needs: "fixes:read" },
  { section: "remediation", href: "/remediation", label: "Remediation", needs: "status:read" },
  { section: "runs", href: "/runs", label: "Runs" },
  { section: "tokens", href: "/tokens", label: "API tokens", needs: "tokens:manage" },
];

const THEMES: { value: Theme; label: string; icon: IconName }[] = [
  { value: "system", label: "Follow the system's appearance", icon: "system" },
  { value: "light", label: "Light appearance", icon: "sun" },
  { value: "dark", label: "Dark appearance", icon: "moon" },
];

export function App() {
  // Someone who is signed in has no business on the sign-in page: on to where they were going.
  createEffect(
    () => session() !== null && session() !== undefined && route().name === "sign-in",
    (arrived) => {
      if (arrived) navigate(returnPath(queryValue("returnTo")), { replace: true });
    },
  );
  return (
    <Switch>
      <Match when={bootError()}>
        <div class="sign-in-page">
          <main id="main" class="sign-in">
            <span class="brand-mark brand-mark-large" aria-hidden="true" />
            <h1>Lanterna Rubra</h1>
            <Failure error={bootError()} onRetry={boot} />
          </main>
        </div>
      </Match>
      <Match when={session() === undefined}>
        <p class="loading loading-page" role="status">
          <span class="visually-hidden">Loading…</span>
        </p>
      </Match>
      <Match when={session() === null}>
        <SignIn />
      </Match>
      <Match when={session()}>
        <Shell />
      </Match>
    </Switch>
  );
}

function Shell() {
  let main: HTMLElement | undefined;
  // A new page starts at its top, with the keyboard and the screen reader at its content.
  createEffect(
    () => pathname(),
    () => {
      main?.focus({ preventScroll: true });
    },
    { defer: true },
  );
  const page = createMemo(() => route());
  const repositoryId = () => {
    const current = page();
    return current.name === "repository" ? current.id : undefined;
  };
  const fix = () => {
    const current = page();
    return current.name === "fix" ? current : undefined;
  };
  const recipeId = () => {
    const current = page();
    return current.name === "recipe" ? current.id : undefined;
  };
  const runId = () => {
    const current = page();
    return current.name === "run" ? current.id : undefined;
  };
  const group = () => {
    const current = page();
    return current.name === "group" ? current : undefined;
  };
  const campaignId = () => {
    const current = page();
    return current.name === "campaign" && can("fixes:read") ? current.id : undefined;
  };
  const name = () => session()?.subject.name ?? session()?.subject.login ?? "";
  const initials = () => {
    const parts = name()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
    return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")).toUpperCase();
  };
  const leave = async () => {
    await signOut().catch(() => undefined);
    navigate("/", { replace: true });
  };
  return (
    <>
      <a class="skip-link" href="#main">
        Skip to the content
      </a>
      <div class="shell">
        <header class="side">
          <A href="/" class="brand">
            <span class="brand-mark" aria-hidden="true" /> <span class="brand-name">Lanterna Rubra</span>
          </A>
          <nav aria-label="Main">
            <ul>
              <For each={NAVIGATION.filter((item) => item.needs === undefined || can(item.needs))}>
                {(item) => (
                  <li>
                    <A href={item.href} current={sectionOf(page()) === item.section}>
                      <Icon name={item.section} />
                      <span>{item.label}</span>
                    </A>
                  </li>
                )}
              </For>
            </ul>
          </nav>
          <div class="side-foot">
            <div class="theme" role="group" aria-label="Appearance">
              <For each={THEMES}>
                {(item) => (
                  <button
                    type="button"
                    class="theme-choice"
                    aria-pressed={theme() === item.value ? "true" : "false"}
                    aria-label={item.label}
                    title={item.label}
                    onClick={() => setTheme(item.value)}
                  >
                    <Icon name={item.icon} size={16} />
                  </button>
                )}
              </For>
            </div>
            <div class="who">
              <span class="avatar" aria-hidden="true">
                {initials()}
              </span>
              <span
                class="who-name"
                title={session()?.subject.kind === "token" ? "Signed in with an API token" : `Signed in through ${session()?.provider}`}
              >
                {name()}
              </span>
              <Show when={session()?.session}>
                <button type="button" class="icon-button" aria-label="Sign out" title="Sign out" onClick={() => void leave()}>
                  <Icon name="signOut" />
                </button>
              </Show>
            </div>
          </div>
        </header>
        <div class="content">
          <Show when={can("status:read")}>
            <Standing />
          </Show>
          <main id="main" tabindex="-1" ref={(element) => (main = element)}>
            <Async on={pathname()}>
              <Switch fallback={<NotFound />}>
                <Match when={page().name === "overview"}>
                  <Overview dimension="all" value="all" />
                </Match>
                <Match when={group()}>{(current) => <Overview dimension={current().dimension} value={current().value} />}</Match>
                <Match when={page().name === "repositories"}>
                  <Repositories />
                </Match>
                <Match when={repositoryId()}>{(id) => <RepositoryPage id={id()} />}</Match>
                <Match when={fix()}>{(current) => <FixPage repositoryId={current().repositoryId} recipeId={current().recipeId} />}</Match>
                <Match when={page().name === "recipes"}>
                  <Recipes />
                </Match>
                <Match when={recipeId()}>{(id) => <RecipePage id={id()} />}</Match>
                <Match when={page().name === "findings"}>
                  <Findings />
                </Match>
                <Match when={page().name === "exemptions"}>
                  <Exemptions />
                </Match>
                <Match when={page().name === "fixes" && can("fixes:read")}>
                  <Fixes />
                </Match>
                <Match when={page().name === "remediation" && can("status:read")}>
                  <RemediationPage />
                </Match>
                <Match when={campaignId()}>{(id) => <CampaignPage id={id()} />}</Match>
                <Match when={page().name === "runs"}>
                  <Runs />
                </Match>
                <Match when={runId()}>{(id) => <RunPage id={id()} />}</Match>
                <Match when={page().name === "tokens" && can("tokens:manage")}>
                  <Tokens />
                </Match>
              </Switch>
            </Async>
          </main>
          <footer class="bottom">
            <p class="muted">Lanterna Rubra — repository standards, by the recipes of your own control repo.</p>
          </footer>
        </div>
      </div>
    </>
  );
}

/** What the installation is doing, where every page can see it: a run under way, a run that failed, nothing yet. */
function Standing() {
  const status = createMemo(async () => {
    installationChanges();
    try {
      return await api.call("status");
    } catch {
      // The page under it says what it must; this strip only adds to it.
      return null;
    }
  });
  usePolling(status, 15_000);
  const suspended = () => {
    const value = status()?.lastFinishedRun?.health.suspendedRecipes;
    return Array.isArray(value) ? value.map(String) : [];
  };
  return (
    <Async>
      <Show when={status()}>
        {(now) => (
          <div class="standing">
            <Show when={now().currentRun}>
              {(run) => (
                <p class="notice notice-info" role="status">
                  <Show
                    when={run().status === "running"}
                    fallback={
                      <>
                        <strong>A run is waiting to start</strong>, asked for {relativeTime(run().createdAt)}.
                      </>
                    }
                  >
                    <strong>A run is in progress</strong>
                    {run().stage ? ` — ${run().stage}` : ""}, started {relativeTime(run().startedAt ?? run().createdAt)}.
                  </Show>{" "}
                  Figures change when it completes. <A href={hrefOf({ name: "run", id: run().id })}>Follow it</A>
                </p>
              )}
            </Show>
            <Show when={now().lastFinishedRun?.status === "failed" ? now().lastFinishedRun : undefined}>
              {(run) => (
                <p class="notice notice-warning" role="status">
                  <strong>The last run failed</strong> ({formatDateTime(run().finishedAt)}). What is shown is from the last run that
                  completed. <A href={hrefOf({ name: "run", id: run().id })}>See why</A>
                </p>
              )}
            </Show>
            <Show when={now().currentRun === null && now().lastFinishedRun === null}>
              <p class="notice notice-info" role="status">
                <strong>Nothing has been evaluated yet.</strong> The first run starts by the schedule
                {can("scan:trigger") ? (
                  <>
                    , or from the <A href="/runs">Runs</A> page
                  </>
                ) : (
                  ""
                )}
                .
              </p>
            </Show>
            <Show when={now().remediation?.paused}>
              <p class="notice notice-warning" role="status">
                <strong>Remediation is paused.</strong> No pull request is opened, updated or closed by the engine until it is resumed.{" "}
                <A href="/remediation">See why</A>
              </p>
            </Show>
            <Show when={now().remediation?.dryRun && !now().remediation?.paused}>
              <p class="notice notice-info" role="status">
                <strong>Remediation is in dry-run mode.</strong> Fixes are generated and checked, and nothing is delivered.{" "}
                <A href="/remediation">See the settings</A>
              </p>
            </Show>
            <Show when={suspended().length > 0}>
              <p class="notice notice-warning" role="status">
                <strong>
                  {suspended().length === 1 ? "A recipe was suspended" : `${suspended().length} recipes were suspended`} in the last run
                </strong>{" "}
                after failing with errors too often: {suspended().join(", ")}.
              </p>
            </Show>
          </div>
        )}
      </Show>
    </Async>
  );
}

function NotFound() {
  useTitle(() => "Not found");
  return (
    <Empty title="There is no such page">
      <A href="/">Go to the overview</A>
    </Empty>
  );
}
