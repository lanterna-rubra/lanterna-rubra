/** The way in: through a provider the installation offers, or with an API token. */
import { createMemo, createSignal, For, Show } from "solid-js";

import { Async, Notice } from "../components/basics.tsx";
import { useTitle } from "../components/hooks.ts";
import { GitHubMark } from "../components/icons.tsx";
import { ApiError } from "../lib/api.ts";
import { returnPath } from "../lib/routes.ts";
import { api, loadSession, location, navigate, queryValue } from "../state.ts";

const ERRORS: Record<string, string> = {
  expired: "The sign-in took too long or was started elsewhere. Start again.",
  cancelled: "The sign-in was cancelled.",
  provider: "GitHub did not complete the sign-in. Try again; if it keeps happening, the server's log has the reason.",
  not_allowed:
    "This account may not sign in here. It is neither a member of a connected organization nor named in the installation's list of users.",
};

export function SignIn() {
  useTitle(() => "Sign in");
  const methods = createMemo(() => api.call("signInMethods"));
  /** Where to land afterwards: the page that was asked for. */
  const target = () =>
    location().pathname === "/sign-in" ? returnPath(queryValue("returnTo")) : returnPath(`${location().pathname}${location().search}`);
  const [token, setToken] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy() || token().trim() === "") return;
    setBusy(true);
    setFailure(null);
    try {
      await api.call("signInWithToken", { body: { token: token().trim() } });
      const to = target();
      await loadSession();
      navigate(to, { replace: true });
    } catch (error) {
      setFailure(
        error instanceof ApiError && error.status === 401
          ? "That is not a token this installation knows."
          : error instanceof ApiError
            ? error.message
            : "Signing in did not work.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="sign-in-page">
      <main id="main" class="sign-in">
        <span class="brand-mark brand-mark-large" aria-hidden="true" />
        <h1>Lanterna Rubra</h1>
        <p class="lead">Sign in to see how your repositories stand.</p>
        <Show when={ERRORS[queryValue("error")]}>{(message) => <Notice kind="error">{message()}</Notice>}</Show>
        <Async>
          <For each={methods().methods.filter((method) => method.kind === "redirect" && method.url)}>
            {(method) => (
              // Leaves the page: the provider's own sign-in, then back.
              <a class="button button-primary button-wide" href={`${method.url}?returnTo=${encodeURIComponent(target())}`}>
                <Show when={method.id === "github"}>
                  <GitHubMark />
                </Show>
                Sign in with {method.label}
              </a>
            )}
          </For>
          <Show when={methods().methods.some((method) => method.kind === "token")}>
            <details class="token-sign-in" open={!methods().methods.some((method) => method.kind === "redirect")}>
              <summary>Sign in with an API token</summary>
              <form onSubmit={(event) => void submit(event)}>
                <label>
                  API token
                  <input
                    type="password"
                    name="token"
                    autocomplete="off"
                    spellcheck={false}
                    value={token()}
                    onInput={(event) => setToken(event.currentTarget.value)}
                    aria-describedby="token-help"
                  />
                </label>
                <p id="token-help" class="muted">
                  One of the tokens configured for this installation. It is exchanged for a session and not kept in the browser.
                </p>
                <Show when={failure()}>
                  <Notice kind="error">{failure()}</Notice>
                </Show>
                <button
                  type="submit"
                  class={["button", "button-wide", { "button-primary": !methods().methods.some((method) => method.kind === "redirect") }]}
                  disabled={busy()}
                >
                  {busy() ? "Signing in…" : "Sign in"}
                </button>
              </form>
            </details>
          </Show>
        </Async>
      </main>
      <p class="sign-in-foot">Repository standards, by the recipes of your own control repo.</p>
    </div>
  );
}
