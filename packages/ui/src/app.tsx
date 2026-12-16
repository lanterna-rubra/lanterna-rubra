/** The frame of every page: who is signed in, the navigation, the state of the installation, and the page itself. */
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";

import { A, Async, Empty, Failure } from "./components/basics.tsx";
import { usePolling, useTitle } from "./components/hooks.ts";
import { formatDateTime, relativeTime } from "./lib/format.ts";
import { hrefOf, returnPath, sectionOf } from "./lib/routes.ts";
import { api, can, loadSession, navigate, pathname, queryValue, route, session, signOut } from "./state.ts";
import { Exemptions } from "./views/exemptions.tsx";
import { Findings } from "./views/findings.tsx";
import { Overview } from "./views/overview.tsx";
import { RecipePage, Recipes } from "./views/recipes.tsx";
import { Repositories, RepositoryPage } from "./views/repositories.tsx";
import { RunPage, Runs } from "./views/runs.tsx";
import { SignIn } from "./views/signin.tsx";

const [bootError, setBootError] = createSignal<unknown>(null);
const boot = () => {
  setBootError(null);
  loadSession().catch((error) => setBootError(() => error));
};
boot();

const NAVIGATION = [
  { section: "overview", href: "/", label: "Overview" },
  { section: "repositories", href: "/repositories", label: "Repositories" },
  { section: "recipes", href: "/recipes", label: "Recipes" },
  { section: "findings", href: "/findings", label: "Findings" },
  { section: "exemptions", href: "/exemptions", label: "Exemptions" },
  { section: "runs", href: "/runs", label: "Runs" },
] as const;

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
        <main id="main" class="sign-in">
          <h1>Lanterna Rubra</h1>
          <Failure error={bootError()} onRetry={boot} />
        </main>
      </Match>
      <Match when={session() === undefined}>
        <p class="loading" role="status">
          Loading…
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
  const leave = async () => {
    await signOut().catch(() => undefined);
    navigate("/", { replace: true });
  };
  return (
    <>
      <a class="skip-link" href="#main">
        Skip to the content
      </a>
      <header class="top">
        <A href="/" class="brand">
          <span class="brand-mark" aria-hidden="true" /> Lanterna Rubra
        </A>
        <nav aria-label="Main">
          <ul>
            <For each={NAVIGATION}>
              {(item) => (
                <li>
                  <A href={item.href} current={sectionOf(page()) === item.section}>
                    {item.label}
                  </A>
                </li>
              )}
            </For>
          </ul>
        </nav>
        <div class="who">
          <span
            class="who-name"
            title={session()?.subject.kind === "token" ? "Signed in with an API token" : `Signed in through ${session()?.provider}`}
          >
            {session()?.subject.name ?? session()?.subject.login}
          </span>
          <Show when={session()?.session}>
            <button type="button" class="button button-quiet" onClick={() => void leave()}>
              Sign out
            </button>
          </Show>
        </div>
      </header>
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
            <Match when={page().name === "runs"}>
              <Runs />
            </Match>
            <Match when={runId()}>{(id) => <RunPage id={id()} />}</Match>
          </Switch>
        </Async>
      </main>
      <footer class="bottom">
        <p class="muted">Lanterna Rubra — repository hygiene, by the recipes of your own control repo.</p>
      </footer>
    </>
  );
}

/** What the installation is doing, where every page can see it: a run under way, a run that failed, nothing yet. */
function Standing() {
  const status = createMemo(async () => {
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
