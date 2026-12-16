/** Lists that are read a page at a time, with the API's cursors. No view asks for everything. */
import { createMemo, createSignal, Show } from "solid-js";

import { ApiError } from "../lib/api.ts";
import { plural } from "../lib/format.ts";
import type { Page } from "../lib/types.ts";

export interface Paged<T> {
  /** Everything read so far. Not ready until the first page has arrived. */
  items: () => T[];
  hasMore: () => boolean;
  loadingMore: () => boolean;
  failure: () => string | null;
  loadMore: () => Promise<void>;
}

/**
 * A list of `fetchPage(query, cursor)`. When the query changes the list starts over; "Load
 * more" appends the next page of the same query.
 */
export function createPaged<Q, T>(query: () => Q, fetchPage: (query: Q, cursor?: string) => Promise<Page<T>>): Paged<T> {
  const key = createMemo(() => JSON.stringify(query()));
  const first = createMemo(() => fetchPage(query()));
  const [more, setMore] = createSignal<{ key: string; items: T[]; next: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  const added = () => {
    const extra = more();
    return extra && extra.key === key() ? extra : null;
  };
  const next = () => {
    const extra = added();
    return extra ? extra.next : first().nextCursor;
  };
  return {
    items: createMemo(() => [...first().items, ...(added()?.items ?? [])]),
    hasMore: () => next() !== null,
    loadingMore,
    failure,
    async loadMore() {
      const cursor = next();
      const forKey = key();
      const asked = query();
      if (cursor === null || loadingMore()) return;
      setLoadingMore(true);
      setFailure(null);
      try {
        const page = await fetchPage(asked, cursor);
        setMore((previous) => ({
          key: forKey,
          items: [...(previous && previous.key === forKey ? previous.items : []), ...page.items],
          next: page.nextCursor,
        }));
      } catch (error) {
        setFailure(error instanceof ApiError ? error.message : "The next page could not be loaded.");
      } finally {
        setLoadingMore(false);
      }
    },
  };
}

/** Under a paged list: how much is shown, and the way to more. */
export function MoreButton(props: { list: Paged<unknown>; noun: string; nouns?: string }) {
  return (
    <div class="more">
      <p class="muted" role="status">
        {plural(props.list.items().length, props.noun, props.nouns)} shown{props.list.hasMore() ? "" : " — that is all there is"}.
      </p>
      <Show when={props.list.failure()}>
        <p class="notice notice-error" role="alert">
          {props.list.failure()}
        </p>
      </Show>
      <Show when={props.list.hasMore()}>
        <button type="button" class="button" disabled={props.list.loadingMore()} onClick={() => void props.list.loadMore()}>
          {props.list.loadingMore() ? "Loading…" : "Load more"}
        </button>
      </Show>
    </div>
  );
}
