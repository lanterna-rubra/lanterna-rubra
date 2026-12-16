/** The small pieces every page is made of. */
import type { JSX } from "@solidjs/web";
import { Errored, Loading, Show } from "solid-js";

import { ApiError } from "../lib/api.ts";
import { capitalize, formatScore, statusLabel } from "../lib/format.ts";
import type { Enforcement, Grade, Status } from "../lib/types.ts";
import { navigate } from "../state.ts";
import { Icon, type IconName } from "./icons.tsx";

/** A link to another page of the UI: an ordinary link that does not reload the page. */
export function A(props: { href: string; class?: string; current?: boolean; children: JSX.Element }) {
  const follow = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(props.href);
  };
  return (
    <a href={props.href} class={props.class} aria-current={props.current ? "page" : undefined} onClick={follow}>
      {props.children}
    </a>
  );
}

/** A request that failed, said plainly, with a way to try again. */
export function Failure(props: { error: unknown; onRetry?: () => void }) {
  const message = () => {
    const error = props.error;
    if (error instanceof ApiError) {
      if (error.status === 403) return `You do not have permission to see this. (${error.message})`;
      if (error.status === 404) return "This does not exist, or you may not see it.";
      return error.message;
    }
    return "Something went wrong while showing this.";
  };
  return (
    <div class="notice notice-error" role="alert">
      <p>
        <strong>Could not load.</strong> {message()}
      </p>
      <Show when={props.onRetry}>
        <button type="button" class="button" onClick={() => props.onRetry?.()}>
          Try again
        </button>
      </Show>
    </div>
  );
}

/** Content that waits for the server: a quiet line while it loads, and a face for a failure. */
export function Async(props: { children: JSX.Element; on?: unknown }) {
  return (
    <Errored fallback={(error, reset) => <Failure error={error()} onRetry={reset} />}>
      <Loading
        on={props.on}
        fallback={
          <p class="loading" role="status">
            <span class="visually-hidden">Loading…</span>
          </p>
        }
      >
        {props.children}
      </Loading>
    </Errored>
  );
}

/** A list with no rows, or a page with nothing to show yet. */
export function Empty(props: { title: string; children?: JSX.Element }) {
  return (
    <div class="empty">
      <span class="empty-mark" aria-hidden="true">
        <Icon name="inbox" size={22} />
      </span>
      <p class="empty-title">{props.title}</p>
      <Show when={props.children}>
        <p>{props.children}</p>
      </Show>
    </div>
  );
}

export function Notice(props: { kind?: "info" | "warning" | "error" | "success"; children: JSX.Element }) {
  return (
    <div class={["notice", `notice-${props.kind ?? "info"}`]} role={props.kind === "error" ? "alert" : "status"}>
      {props.children}
    </div>
  );
}

/** A grade: the letter is the content; the colour only repeats it. */
export function GradeBadge(props: { grade: Grade | string | null | undefined; capped?: boolean }) {
  return (
    <Show
      when={props.grade}
      fallback={
        <span class="grade grade-none" title="Not scored: no enforced recipe passed or failed here">
          <span aria-hidden="true">–</span>
          <span class="visually-hidden">Not scored</span>
        </span>
      }
    >
      <span class={["grade", `grade-${String(props.grade).toLowerCase()}`]}>
        <span class="visually-hidden">Grade </span>
        {props.grade}
        <Show when={props.capped}>
          <span class="grade-cap" title="Held at C: a critical recipe fails">
            <span aria-hidden="true">*</span>
            <span class="visually-hidden"> (held at C by a critical failure)</span>
          </span>
        </Show>
      </span>
    </Show>
  );
}

export function ScoreText(props: { score: number | null | undefined }) {
  return (
    <Show when={props.score !== null && props.score !== undefined} fallback={<span class="muted">Not scored</span>}>
      <span class="number">{formatScore(props.score)}</span>
    </Show>
  );
}

const STATUS_ICONS: Record<Status, IconName> = {
  pass: "check",
  fail: "cross",
  not_applicable: "minus",
  blocked: "pause",
  exempt: "shield",
  error: "bang",
};

/** A result's status: an icon and a word, never the colour alone. */
export function StatusBadge(props: { status: Status | string }) {
  return (
    <span class={["status", `status-${props.status}`]}>
      <span class="status-icon" aria-hidden="true">
        <Icon name={STATUS_ICONS[props.status as Status] ?? "minus"} size={12} weight={3} />
      </span>
      {statusLabel(props.status)}
    </span>
  );
}

export function SeverityBadge(props: { severity: string }) {
  return <span class={["severity", `severity-${props.severity}`]}>{capitalize(props.severity)}</span>;
}

export function EnforcementText(props: { enforcement: Enforcement | null }) {
  return (
    <Show when={props.enforcement} fallback={<span class="muted">Dependency only</span>}>
      {capitalize(props.enforcement as string)}
    </Show>
  );
}

/** A number with what it counts under it. */
export function Stat(props: { label: string; value: JSX.Element; note?: JSX.Element; href?: string }) {
  const body = () => (
    <>
      <span class="stat-value">{props.value}</span>
      <span class="stat-label">{props.label}</span>
      <Show when={props.note}>
        <span class="stat-note">{props.note}</span>
      </Show>
    </>
  );
  return (
    <Show when={props.href} fallback={<div class="stat">{body()}</div>}>
      <A href={props.href as string} class="stat stat-link">
        {body()}
      </A>
    </Show>
  );
}

/** A table that may be wider than a phone: it scrolls sideways inside its own frame, reachable by keyboard. */
export function TableFrame(props: { label: string; children: JSX.Element; busy?: boolean }) {
  return (
    <div class="table-frame" role="region" aria-label={props.label} tabindex="0" aria-busy={props.busy ? "true" : "false"}>
      {props.children}
    </div>
  );
}

export function PageHeader(props: {
  title: JSX.Element;
  lead?: JSX.Element;
  actions?: JSX.Element;
  back?: { href: string; label: string };
}) {
  return (
    <header class="page-header">
      <Show when={props.back}>
        {(back) => (
          <A href={back().href} class="back">
            <Icon name="back" size={16} />
            {back().label}
          </A>
        )}
      </Show>
      <div class="page-header-row">
        <h1 tabindex="-1">{props.title}</h1>
        <Show when={props.actions}>
          <div class="page-actions">{props.actions}</div>
        </Show>
      </div>
      <Show when={props.lead}>
        <p class="lead">{props.lead}</p>
      </Show>
    </header>
  );
}

export function Section(props: { title: string; children: JSX.Element; note?: JSX.Element }) {
  return (
    <section class="section">
      <h2>{props.title}</h2>
      <Show when={props.note}>
        <p class="section-note">{props.note}</p>
      </Show>
      {props.children}
    </section>
  );
}
