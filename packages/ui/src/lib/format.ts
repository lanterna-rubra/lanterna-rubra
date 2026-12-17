/** How values are written for people. English, and the same on every machine: no locale of the browser's is consulted for wording. */
import type { Annotation, Exemption, Finding, Selector, Status } from "./types.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const plural = (count: number, one: string, many = `${one}s`): string => `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/** A score out of 100, with one decimal only when it has one. */
export function formatScore(score: number | null | undefined): string {
  if (score === null || score === undefined) return "—";
  const rounded = Math.round(score * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** A share between 0 and 1, as a percentage. */
export function formatShare(share: number | null | undefined): string {
  if (share === null || share === undefined) return "—";
  const percent = share * 100;
  return `${percent >= 99.95 || percent < 0.05 || Number.isInteger(Math.round(percent * 10) / 10) ? Math.round(percent) : percent.toFixed(1)}%`;
}

/** A calendar day, `2027-01-15`, as `15 Jan 2027`. */
export function formatDay(day: string | null | undefined): string {
  const match = day ? /^(\d{4})-(\d{2})-(\d{2})/.exec(day) : null;
  if (!match) return "—";
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]} ${match[1]}`;
}

/** A moment, in the reader's own time zone: `15 Jan 2027, 03:10`. */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const two = (part: number) => String(part).padStart(2, "0");
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}, ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** How long ago, in the largest unit that fits: `3 hours ago`, `in 2 days`. */
export function relativeTime(value: string | null | undefined, now: Date = new Date()): string {
  if (!value) return "—";
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return "—";
  const seconds = Math.round((now.getTime() - then) / 1000);
  const size = Math.abs(seconds);
  if (size < 45) return "just now";
  const units: Array<[number, string]> = [
    [60, "minute"],
    [3600, "hour"],
    [86_400, "day"],
    [30 * 86_400, "month"],
    [365 * 86_400, "year"],
  ];
  let text = "";
  for (let index = units.length - 1; index >= 0; index--) {
    const [length, name] = units[index] as [number, string];
    if (size >= length || index === 0) {
      text = plural(Math.max(1, Math.round(size / length)), name);
      break;
    }
  }
  return seconds >= 0 ? `${text} ago` : `in ${text}`;
}

/** A length of time: `850 ms`, `12 s`, `3 min 20 s`, `2 h 5 min`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** A long wait in a few words: `40 min`, `7 hours`, `3 days`. */
export function formatWait(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 2 * 86_400) return plural(Math.round(seconds / 3600), "hour");
  return plural(Math.round(seconds / 86_400), "day");
}

/** Whole days between a moment and now. */
export const daysSince = (value: string, now: Date = new Date()): number =>
  Math.max(0, Math.floor((now.getTime() - new Date(value).getTime()) / 86_400_000));

export const STATUS_LABELS: Record<Status, string> = {
  pass: "Passing",
  fail: "Failing",
  not_applicable: "Not applicable",
  blocked: "Blocked",
  exempt: "Exempt",
  error: "Error",
};

export const statusLabel = (status: string): string => STATUS_LABELS[status as Status] ?? status;

const CLOSE_REASONS: Record<NonNullable<Finding["closeReason"]>, string> = {
  fixed: "Fixed",
  exempted: "Exempted",
  not_applicable: "No longer applicable",
  not_applied: "No policy applies it any more",
  out_of_scope: "Repository left the scope",
};
export const closeReasonLabel = (reason: Finding["closeReason"]): string => (reason ? CLOSE_REASONS[reason] : "Open");

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const severityRank = (severity: string): number => {
  const rank = (SEVERITIES as readonly string[]).indexOf(severity);
  return rank === -1 ? SEVERITIES.length : rank;
};

export const capitalize = (text: string): string => (text === "" ? text : `${text[0]?.toUpperCase()}${text.slice(1)}`);

/** Which repositories an exemption or a policy is about, in words. */
export function describeSelector(repos: string[] | Selector): string {
  if (Array.isArray(repos)) return repos.join(", ");
  const parts = Object.entries(repos.attributes ?? {}).map(
    ([name, value]) => `${name} is ${Array.isArray(value) ? value.join(" or ") : value}`,
  );
  const text = parts.length === 0 ? "Every repository" : `Repositories where ${parts.join(" and ")}`;
  const excluded = (repos.exclude ?? []).map((item) => item.repo);
  return excluded.length === 0 ? text : `${text}, except ${excluded.join(", ")}`;
}

/** What an exemption's end means today. */
export function exemptionEnd(exemption: Pick<Exemption, "state" | "expires" | "daysLeft" | "permanent">): string {
  if (exemption.permanent || exemption.expires === null) return "No end date";
  if (exemption.state === "expired") return `Ended ${formatDay(exemption.expires)}`;
  if (exemption.state === "removed") return `Was to end ${formatDay(exemption.expires)}`;
  const left = exemption.daysLeft;
  if (left === null) return `Ends ${formatDay(exemption.expires)}`;
  return `Ends ${formatDay(exemption.expires)} (${left === 0 ? "today" : `in ${plural(left, "day")}`})`;
}

const ANNOTATIONS: Record<string, string> = {
  recipe_added: "Recipe added",
  recipe_removed: "Recipe removed",
  recipe_changed: "Recipe changed",
  policy_added: "Policy added",
  policy_removed: "Policy removed",
  policy_changed: "Policy changed",
  policies_introduced: "Policies introduced",
  policies_removed: "Policies removed",
  scoring_changed: "Scoring changed",
  exemption_begun: "Exemption began",
  exemption_extended: "Exemption extended",
  exemption_ended: "Exemption ended",
  exemption_expired: "Exemption expired",
};

/** What changed in the control repo, as one line. */
export function annotationLabel(annotation: Pick<Annotation, "kind" | "subject">): string {
  const kind = ANNOTATIONS[annotation.kind] ?? capitalize(annotation.kind.replaceAll("_", " "));
  return annotation.subject === "" ? kind : `${kind}: ${annotation.subject}`;
}

/** The middle of a list of numbers. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/** How long a run's stage took, from its record. */
export function stageDuration(stage: { startedAt: string; finishedAt?: string }, now: Date = new Date()): number {
  return (stage.finishedAt ? new Date(stage.finishedAt).getTime() : now.getTime()) - new Date(stage.startedAt).getTime();
}

const PERMISSIONS: Record<string, string> = {
  "status:read": "See what the installation is doing",
  "inventory:read": "See connections and repositories",
  "catalog:read": "See recipes, policies and exemptions",
  "results:read": "See results, findings and their history",
  "scores:read": "See scores and trends",
  "runs:read": "See runs",
  "scan:trigger": "Start runs and rescans",
  "audit:read": "See the audit log",
  "tokens:manage": "Make and revoke API tokens",
  "fixes:read": "See proposed fixes and their diffs",
  "fix:propose": "Ask for a fix: a pull request, or only the change",
  "remediation:control": "Pause and resume everything that writes to repositories, and resume a suspended recipe",
  "campaigns:manage": "Begin, pause, resume and cancel campaigns",
  "preview:run": "Try a recipe from a branch across the estate, recording nothing",
};

/** What a permission lets its holder do, in words; one this page does not know is named as it is. */
export const permissionLabel = (permission: string): string => PERMISSIONS[permission] ?? permission;
