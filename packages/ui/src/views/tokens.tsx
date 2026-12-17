/** API tokens: what scripts and other tools sign their requests with. Made here, shown once, revoked here. */
import { createMemo, createSignal, For, refresh, Show } from "solid-js";

import { Async, Empty, Notice, PageHeader, Section, TableFrame } from "../components/basics.tsx";
import { useTitle } from "../components/hooks.ts";
import { ApiError } from "../lib/api.ts";
import { formatDay, permissionLabel, relativeTime } from "../lib/format.ts";
import type { ApiToken, CreatedApiToken } from "../lib/types.ts";
import { api, session } from "../state.ts";

const LIFETIMES = [
  { days: 7, label: "A week" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "A year" },
];
const STATES: Record<ApiToken["state"], string> = { active: "Active", expired: "Ran out", revoked: "Revoked" };

export function Tokens() {
  useTitle(() => "API tokens");
  const tokens = createMemo(() => api.call("tokens"));
  /** What can be given: what the person has, except the making of tokens itself. */
  const grantable = () => (session()?.permissions ?? []).filter((permission) => permission !== "tokens:manage");

  const [name, setName] = createSignal("");
  const [days, setDays] = createSignal(30);
  const [chosen, setChosen] = createSignal<string[]>(grantable().filter((permission) => permission.endsWith(":read")));
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [made, setMade] = createSignal<CreatedApiToken | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [asking, setAsking] = createSignal<number | null>(null);

  const toggle = (permission: string, on: boolean) =>
    setChosen((current) => (on ? [...new Set([...current, permission])] : current.filter((other) => other !== permission)));
  const said = (error: unknown, otherwise: string) => (error instanceof ApiError ? error.message : otherwise);

  const make = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy() || name().trim() === "" || chosen().length === 0) return;
    setBusy(true);
    setFailure(null);
    try {
      const created = await api.call("createToken", { body: { name: name().trim(), permissions: chosen(), expiresInDays: days() } });
      setMade(() => created);
      setCopied(false);
      setName("");
      await refresh(tokens);
    } catch (error) {
      setFailure(said(error, "The token could not be made. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made()?.token ?? "");
      setCopied(true);
    } catch {
      // A browser that will not let a page write to the clipboard: the token is on the page to be selected.
      setCopied(false);
    }
  };
  const revoke = async (id: number) => {
    setFailure(null);
    try {
      await api.call("revokeToken", { params: { id } });
      if (made()?.id === id) setMade(null);
      await refresh(tokens);
    } catch (error) {
      setFailure(said(error, "The token could not be revoked. Try again."));
    } finally {
      setAsking(null);
    }
  };

  return (
    <>
      <PageHeader
        title="API tokens"
        lead="A token is what a script or another tool signs its requests with. It can do what it was given here and nothing else, until it runs out or is revoked. Tokens set in the server's own configuration are not listed."
      />

      <Show when={made()}>
        {(token) => (
          <Notice kind="success">
            <p>
              <strong>The token “{token().name}” was made.</strong> Copy it now: this is the only time it is shown.
            </p>
            <p class="secret">
              <code>{token().token}</code>
            </p>
            <button type="button" class="button" onClick={() => void copy()}>
              {copied() ? "Copied" : "Copy the token"}
            </button>
          </Notice>
        )}
      </Show>
      <Show when={failure()}>
        <Notice kind="error">{failure()}</Notice>
      </Show>

      <Section title="Make a token">
        <form class="form" onSubmit={(event) => void make(event)}>
          <div class="form-row">
            <label>
              What it is for
              <input
                type="text"
                name="name"
                maxlength="100"
                autocomplete="off"
                value={name()}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label>
              Works for
              <select name="lifetime" value={String(days())} onChange={(event) => setDays(Number(event.currentTarget.value))}>
                <For each={LIFETIMES}>{(lifetime) => <option value={String(lifetime.days)}>{lifetime.label}</option>}</For>
              </select>
            </label>
          </div>
          <fieldset>
            <legend>What it may do</legend>
            <For each={grantable()}>
              {(permission) => (
                <label class="check">
                  <input
                    type="checkbox"
                    name="permission"
                    value={permission}
                    checked={chosen().includes(permission)}
                    onChange={(event) => toggle(permission, event.currentTarget.checked)}
                  />
                  <span>
                    {permissionLabel(permission)} <code>{permission}</code>
                  </span>
                </label>
              )}
            </For>
          </fieldset>
          <div>
            <button type="submit" class="button button-primary" disabled={busy() || name().trim() === "" || chosen().length === 0}>
              {busy() ? "Making…" : "Make the token"}
            </button>
          </div>
        </form>
      </Section>

      <Section title="Tokens" note="Every token made here, newest first. One that ran out or was revoked stays as a record.">
        <Async>
          <Show
            when={tokens().items.length > 0}
            fallback={<Empty title="No token has been made here">Tokens appear here as they are made.</Empty>}
          >
            <TableFrame label="API tokens">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Token</th>
                    <th scope="col">May</th>
                    <th scope="col">State</th>
                    <th scope="col">Last used</th>
                    <th scope="col">
                      <span class="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={tokens().items}>
                    {(token) => (
                      <tr>
                        <th scope="row" class="wrap">
                          {token.name}
                          <span class="row-note">
                            Ends in <code>{token.hint}</code> · made by {token.createdBy} on {formatDay(token.createdAt)}
                          </span>
                        </th>
                        <td class="wrap">
                          <span class="tags">
                            <For each={token.permissions}>{(permission) => <code>{permission}</code>}</For>
                          </span>
                        </td>
                        <td>
                          <span class={["tag", `token-${token.state}`]}>{STATES[token.state]}</span>
                          <span class="row-note">
                            {token.state === "revoked"
                              ? `${formatDay(token.revokedAt)} by ${token.revokedBy}`
                              : token.state === "expired"
                                ? formatDay(token.expiresAt)
                                : `until ${formatDay(token.expiresAt)}`}
                          </span>
                        </td>
                        <td>{token.lastUsedAt === null ? <span class="muted">Never</span> : relativeTime(token.lastUsedAt)}</td>
                        <td class="actions">
                          <Show when={token.state === "active"}>
                            <Show
                              when={asking() === token.id}
                              fallback={
                                <button type="button" class="button button-small" onClick={() => setAsking(token.id)}>
                                  Revoke<span class="visually-hidden"> {token.name}</span>
                                </button>
                              }
                            >
                              <button type="button" class="button button-small button-danger" onClick={() => void revoke(token.id)}>
                                Revoke it now
                              </button>
                              <button type="button" class="button button-small button-quiet" onClick={() => setAsking(null)}>
                                Keep it
                              </button>
                            </Show>
                          </Show>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </TableFrame>
          </Show>
        </Async>
      </Section>
    </>
  );
}
