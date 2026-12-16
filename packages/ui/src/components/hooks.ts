import { createEffect, createSignal, onSettled, refresh, type Refreshable } from "solid-js";

import { ApiError } from "../lib/api.ts";

/** The browser tab's title, following a page. */
export function useTitle(title: () => string): void {
  createEffect(title, (text) => {
    document.title = text === "" ? "Lanterna Rubra" : `${text} · Lanterna Rubra`;
  });
}

/** Ask the server again every so often, while the page is open and visible. */
export function usePolling(source: Refreshable<() => unknown>, everyMs: number, when: () => boolean = () => true): void {
  onSettled(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && when()) void refresh(source).catch(() => undefined);
    }, everyMs);
    return () => clearInterval(timer);
  });
}

export interface Action<T> {
  busy: () => boolean;
  /** What the last attempt ended with. */
  done: () => T | undefined;
  error: () => string | null;
  run: () => Promise<void>;
}

/** Something a button does on the server: one at a time, with its outcome kept for the page to show. */
export function createAction<T>(work: () => Promise<T>): Action<T> {
  const [busy, setBusy] = createSignal(false);
  const [done, setDone] = createSignal<T | undefined>(undefined);
  const [error, setError] = createSignal<string | null>(null);
  return {
    busy,
    done,
    error,
    async run() {
      if (busy()) return;
      setBusy(true);
      setError(null);
      try {
        const result = await work();
        setDone(() => result);
      } catch (failure) {
        setError(failure instanceof ApiError ? failure.message : "That did not work. Try again.");
      } finally {
        setBusy(false);
      }
    },
  };
}
