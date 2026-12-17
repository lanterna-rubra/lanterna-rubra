/** What the whole page shares: where it is, who is signed in, and the client they ask through. */
import { createMemo, createSignal } from "solid-js";

import { ApiError, createClient } from "./lib/api.ts";
import { matchRoute } from "./lib/routes.ts";
import type { SessionInfo } from "./lib/types.ts";

// --- Who --------------------------------------------------------------------------------------

/** `undefined`: not asked yet. `null`: nobody is signed in. */
const [session, setSession] = createSignal<SessionInfo | null | undefined>(undefined);
export { session };

export const api = createClient({ onUnauthorized: () => setSession(null) });

export async function loadSession(): Promise<void> {
  try {
    setSession(await api.call("session"));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) setSession(null);
    else throw error;
  }
}

export async function signOut(): Promise<void> {
  await api.call("signOut");
  setSession(null);
}

/** Whether whoever is signed in may do something. The server decides again when it is asked. */
export const can = (permission: string): boolean => session()?.permissions.includes(permission) ?? false;

// --- What changed -----------------------------------------------------------------------------

/**
 * Something a page did changed what the frame says about the installation — remediation was
 * paused, or resumed. The strip above every page reads this, and asks again at once.
 */
const [installationChanges, setInstallationChanges] = createSignal(0);
export { installationChanges };
export const installationChanged = (): void => {
  setInstallationChanges((count) => count + 1);
};

// --- Where ------------------------------------------------------------------------------------

const read = () => ({ pathname: window.location.pathname, search: window.location.search });
const [location, setLocation] = createSignal(read());
export { location };

window.addEventListener("popstate", () => setLocation(read()));

/** The path alone. A change of the query — a filter — is the same page, and nothing that follows the path stirs. */
export const pathname = createMemo(() => location().pathname);
export const route = createMemo(() => matchRoute(pathname()));

/** Go to another page of the UI. */
export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (options.replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  setLocation(read());
  if (!options.replace) window.scrollTo(0, 0);
}

/** One value of the address's query, or `""`. A page's filters live there, so that a view can be linked to. */
export const queryValue = (name: string): string => new URLSearchParams(location().search).get(name) ?? "";

/** Change the query in place: a filter is not a new page in the history. */
export function setQuery(changes: Record<string, string | undefined>): void {
  const search = new URLSearchParams(window.location.search);
  for (const [name, value] of Object.entries(changes)) {
    if (value === undefined || value === "") search.delete(name);
    else search.set(name, value);
  }
  const text = search.toString();
  navigate(`${window.location.pathname}${text === "" ? "" : `?${text}`}`, { replace: true });
}
