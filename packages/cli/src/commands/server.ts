import { formatScore } from "@lanterna-rubra/core";

import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";

export interface ServerFlags {
  server?: string;
  format?: string;
  full?: boolean;
  wait?: boolean;
  status?: string[];
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

/** A problem reported by the server, or in reaching it. Printed as it is; exit code 2. */
class ServerError extends Error {}

/**
 * A client for the server's API. The address comes from `--server` or `LR_SERVER_URL`; the token
 * only from `LR_API_TOKEN`, so that it never appears in a command line or a shell history.
 */
function client(flags: ServerFlags, io: Io) {
  const base = (flags.server ?? io.env.LR_SERVER_URL)?.replace(/\/+$/, "");
  if (!base) throw new UsageError("Which server? Pass --server <url> or set LR_SERVER_URL.");
  if (!/^https?:\/\//.test(base)) throw new UsageError(`--server: ${base} is not an http(s) URL`);
  const token = io.env.LR_API_TOKEN;
  if (!token) throw new UsageError("Set LR_API_TOKEN to a token the server accepts.");
  return async <T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> => {
    let response: Response;
    try {
      response = await fetch(`${base}/api/v1${path}`, {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch (error) {
      throw new ServerError(`The server at ${base} could not be reached: ${(error as Error).message}`);
    }
    const body = (await response.json().catch(() => ({}))) as T & ApiErrorBody;
    if (!response.ok) throw new ServerError(`The server answered ${response.status}: ${body.error?.message ?? response.statusText}`);
    return body;
  };
}

function formatOf(flags: ServerFlags): "human" | "json" {
  const format = flags.format ?? "human";
  if (format !== "human" && format !== "json") throw new UsageError(`--format must be human or json, got ${JSON.stringify(format)}`);
  return format;
}

interface Run {
  id: number;
  kind: string;
  status: string;
  trigger: string;
  stage: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  health: {
    repositories?: { inScope: number; planned: number; evaluated: number; failed: number; carriedForward: number };
    pairs?: { total: number; stale: number; carriedForward: number };
    evaluations?: Record<string, number>;
    suspendedRecipes?: string[];
    inconsistencies?: Array<{ recipeId: string; count: number }>;
  };
}

function describeRun(run: Run): string[] {
  const lines = [
    `run ${run.id}  ${run.kind}, ${run.status}${run.stage && run.status !== "completed" ? ` (stage: ${run.stage})` : ""}, started by ${run.trigger}${run.finishedAt ? `, finished ${run.finishedAt}` : ""}`,
  ];
  if (run.error) lines.push(...run.error.split("\n").map((line) => `  ${line}`));
  const repositories = run.health.repositories;
  if (repositories) {
    lines.push(
      `  repositories: ${repositories.evaluated} evaluated, ${repositories.carriedForward} unchanged, ${repositories.failed} failed (of ${repositories.inScope} in scope)`,
    );
  }
  if (run.health.pairs) lines.push(`  results: ${run.health.pairs.stale} evaluated, ${run.health.pairs.carriedForward} carried forward`);
  if (run.health.suspendedRecipes?.length) lines.push(`  suspended recipes: ${run.health.suspendedRecipes.join(", ")}`);
  if (run.health.inconsistencies?.length)
    lines.push(`  cache inconsistencies: ${run.health.inconsistencies.map((item) => `${item.recipeId} (${item.count})`).join(", ")}`);
  return lines;
}

async function runAndReport(call: ReturnType<typeof client>, created: Run, flags: ServerFlags, io: Io): Promise<number> {
  let run = created;
  if (flags.wait) {
    while (run.status === "pending" || run.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      run = await call<Run>(`/runs/${run.id}`);
    }
  }
  if (formatOf(flags) === "json") io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server run", run }, null, 2));
  else for (const line of describeRun(run)) io.out(line);
  return run.status === "failed" ? EXIT.errors : EXIT.ok;
}

async function guarded(io: Io, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    if (!(error instanceof ServerError)) throw error;
    io.err(`lr: ${error.message}`);
    return EXIT.errors;
  }
}

export function serverStatusCommand(flags: ServerFlags, io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    const status = await client(
      flags,
      io,
    )<{
      version: string;
      activeCatalogVersionId: number | null;
      scheduler: { leader: string | null };
      workers: Array<{ id: string; activeJobs: number; concurrency: number; isolation: string }>;
      queue: { queued: number; active: number };
      repositories: { total: number; inScope: number; excluded: Record<string, number> };
      currentRun: Run | null;
      lastFinishedRun: Run | null;
    }>("/status");
    if (format === "json") {
      io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server status", ...status }, null, 2));
      return EXIT.ok;
    }
    const c = painter(io.color);
    io.out(`${c.bold("Lanterna Rubra")} ${status.version}`);
    io.out(`  catalog version: ${status.activeCatalogVersionId ?? "none yet"}`);
    io.out(`  scheduler: ${status.scheduler.leader ?? c.yellow("no scheduler is leading")}`);
    io.out(
      `  workers: ${status.workers.length === 0 ? c.yellow("none") : status.workers.map((worker) => `${worker.id} (${worker.activeJobs}/${worker.concurrency}, ${worker.isolation})`).join(", ")}`,
    );
    const excluded = Object.entries(status.repositories.excluded).map(([reason, count]) => `${count} ${reason}`);
    io.out(
      `  repositories: ${status.repositories.inScope} in scope of ${status.repositories.total}${excluded.length > 0 ? ` (${excluded.join(", ")})` : ""}`,
    );
    io.out(`  queue: ${status.queue.queued} waiting, ${status.queue.active} in progress`);
    io.out("");
    if (status.currentRun) for (const line of describeRun(status.currentRun)) io.out(line);
    else io.out(c.dim("No run in progress."));
    if (status.lastFinishedRun) {
      io.out("");
      io.out(c.dim("Last finished:"));
      for (const line of describeRun(status.lastFinishedRun)) io.out(line);
    }
    return EXIT.ok;
  });
}

export function serverRunCommand(flags: ServerFlags, io: Io): Promise<number> {
  return guarded(io, async () => {
    formatOf(flags);
    const call = client(flags, io);
    return runAndReport(call, await call<Run>("/runs", { method: "POST", body: { kind: flags.full ? "full" : "incremental" } }), flags, io);
  });
}

interface Repository {
  id: number;
  fullName: string;
  inScope: boolean;
  excludedReason: string | null;
  /** Absent from a server older than policies; null where nothing has been scored. */
  score?: { score: number | null; grade: string | null; capped: boolean; policies: string[] } | null;
}

async function findRepository(call: ReturnType<typeof client>, name: string): Promise<Repository> {
  const page = await call<{ items: Repository[] }>(`/repositories?limit=500&q=${encodeURIComponent(name)}`);
  const wanted = name.toLowerCase();
  const exact = page.items.filter((item) => item.fullName.toLowerCase() === wanted || item.fullName.toLowerCase().endsWith(`/${wanted}`));
  if (exact.length === 1) return exact[0] as Repository;
  if (exact.length > 1)
    throw new ServerError(`"${name}" matches several repositories: ${exact.map((item) => item.fullName).join(", ")}. Give the full name.`);
  throw new ServerError(`No repository named "${name}" is in the inventory.`);
}

export function serverRescanCommand(flags: ServerFlags, positionals: string[], io: Io): Promise<number> {
  return guarded(io, async () => {
    formatOf(flags);
    if (positionals.length !== 1) throw new UsageError("lr server rescan needs one repository: <owner>/<name>");
    const call = client(flags, io);
    const repository = await findRepository(call, positionals[0] as string);
    return runAndReport(call, await call<Run>(`/repositories/${repository.id}/rescan`, { method: "POST" }), flags, io);
  });
}

interface Result {
  recipeId: string;
  status: string;
  rawStatus?: string;
  /** Absent from a server older than policies, where every recipe counted. */
  enforcement?: "advisory" | "enforced" | null;
  exemptionId?: string | null;
  since: string;
  message: string | null;
  error: { kind: string; message: string } | null;
  evidence: Array<{ path?: string; line?: number; detail: string }>;
}

const ORDER = ["fail", "error", "blocked", "pass", "not_applicable", "exempt"];
const LABEL: Record<string, string> = {
  pass: "pass",
  fail: "FAIL",
  error: "ERROR",
  blocked: "blocked",
  not_applicable: "n/a",
  exempt: "exempt",
};

export function serverResultsCommand(flags: ServerFlags, positionals: string[], io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    if (positionals.length !== 1) throw new UsageError("lr server results needs one repository: <owner>/<name>");
    const call = client(flags, io);
    const repository = await findRepository(call, positionals[0] as string);
    const filter = (flags.status ?? []).map((status) => `&status=${encodeURIComponent(status)}`).join("");
    const results: Result[] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: { items: Result[]; nextCursor: string | null } = await call(
        `/repositories/${repository.id}/results?limit=500${filter}${cursor ? `&cursor=${cursor}` : ""}`,
      );
      results.push(...page.items);
      cursor = page.nextCursor;
    }
    if (format === "json") {
      io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server results", repository, results }, null, 2));
    } else {
      const c = painter(io.color);
      const tint: Record<string, (text: string) => string> = {
        pass: c.green,
        fail: c.red,
        error: c.magenta,
        blocked: c.yellow,
        not_applicable: c.gray,
        exempt: c.gray,
      };
      io.out(`${c.bold(repository.fullName)}${repository.inScope ? "" : c.yellow(`  (not evaluated: ${repository.excludedReason})`)}`);
      if (repository.score && repository.score.policies.length > 0) io.out(c.dim(`policies: ${repository.score.policies.join(", ")}`));
      io.out("");
      const width = Math.max(0, ...results.map((result) => result.recipeId.length));
      for (const status of ORDER) {
        for (const result of results.filter((candidate) => candidate.status === status)) {
          // As `lr run` marks them: what does not count in the score says so.
          const applied =
            result.enforcement === "advisory"
              ? c.dim("  (advisory)")
              : result.enforcement === null
                ? c.dim("  (no policy applies it)")
                : "";
          io.out(
            `  ${(tint[status] ?? c.gray)((LABEL[status] ?? status).padEnd(8))} ${result.recipeId.padEnd(width)}  ${c.dim(`since ${result.since.slice(0, 10)}`)}${applied}`,
          );
          if (status === "exempt") {
            io.out(
              c.dim(
                `           exemption ${result.exemptionId ?? "?"}; the recipe itself ${result.rawStatus === "pass" ? "passes now" : "still fails"}`,
              ),
            );
          }
          const detail = result.error?.message ?? result.message;
          if (detail && status !== "pass") io.out(`           ${detail}`);
          if (status === "fail") {
            for (const item of result.evidence.slice(0, 10))
              io.out(
                c.dim(
                  `           ${[item.path, item.line].filter((part) => part !== undefined).join(":")}${item.path ? "  " : ""}${item.detail}`,
                ),
              );
          }
        }
      }
      const count = (status: string) => results.filter((result) => result.status === status).length;
      io.out("");
      io.out(
        `${count("pass")} passed, ${count("fail")} failed, ${count("error")} errored, ${count("blocked")} blocked, ${count("not_applicable")} not applicable${count("exempt") > 0 ? `, ${count("exempt")} exempt` : ""}`,
      );
      const score = repository.score;
      if (score && (flags.status ?? []).length === 0) {
        if (score.score === null) io.out(c.dim("Score: none — no enforced recipe has passed or failed here."));
        else {
          const cap = score.capped ? c.dim(" (held there by a failing critical recipe)") : "";
          io.out(`Score: ${c.bold(formatScore(score.score))} — grade ${c.bold(score.grade ?? "?")}${cap}`);
        }
      }
    }
    if (results.some((result) => result.status === "error")) return EXIT.errors;
    // As `lr run`: an advisory failure is shown and does not fail the command.
    return results.some((result) => result.status === "fail" && result.enforcement !== "advisory" && result.enforcement !== null)
      ? EXIT.failures
      : EXIT.ok;
  });
}

// ---------------------------------------------------------------------------------------------
// Fixes
// ---------------------------------------------------------------------------------------------

export interface FixFlags extends ServerFlags {
  preview?: boolean;
  override?: boolean;
  diff?: boolean;
  state?: string[];
  recipe?: string;
  repository?: string;
  reason?: string;
}

export interface CampaignFlags extends ServerFlags {
  recipe?: string;
  rate?: string;
  name?: string;
  attribute?: string[];
  exclude?: string[];
  reason?: string;
  "dry-run"?: boolean;
}

interface Fix {
  id: number;
  repository: string;
  recipeId: string;
  state: string;
  reason: string | null;
  requestedBy: string;
  previewOnly: boolean;
  title: string | null;
  stats: { files: number; created: number; modified: number; deleted: number } | null;
  branch: string | null;
  pullRequest: { number: number; url: string } | null;
  takenOver: boolean;
  effect: "fixed" | "none" | null;
  diffAvailable: boolean;
  requestedAt: string;
  files?: Array<{ path: string; action: string }>;
  events?: Array<{ at: string; from: string | null; to: string; cause: string }>;
}

/** The states in which a fix is still on its way to a pull request. */
const ON_ITS_WAY = ["requested", "generating", "verified", "delivering"];
const FIX_LABEL: Record<string, string> = {
  requested: "requested",
  generating: "generating",
  verified: "verified",
  delivering: "delivering",
  open: "open",
  merged: "merged",
  declined: "declined",
  obsolete: "closed",
  rejected: "REJECTED",
  not_needed: "not needed",
  failed: "FAILED",
  abandoned: "abandoned",
  dry_run: "change only",
};

function describeFix(fix: Fix, c: ReturnType<typeof painter>): string[] {
  const tint = ["rejected", "failed"].includes(fix.state)
    ? c.red
    : ["open", "merged"].includes(fix.state)
      ? c.green
      : ON_ITS_WAY.includes(fix.state)
        ? c.yellow
        : c.gray;
  const lines = [`fix ${fix.id}  ${c.bold(fix.recipeId)} on ${c.bold(fix.repository)}: ${tint(FIX_LABEL[fix.state] ?? fix.state)}`];
  if (fix.title) lines.push(`  ${fix.title}`);
  if (fix.pullRequest)
    lines.push(`  pull request: ${fix.pullRequest.url}${fix.takenOver ? c.yellow("  (a person has pushed to it: left alone)") : ""}`);
  if (fix.reason) lines.push(`  ${fix.reason}`);
  if (fix.effect)
    lines.push(`  ${fix.effect === "fixed" ? "The recipe passes since it was merged." : "It was merged and the recipe still fails."}`);
  if (fix.stats) {
    const parts = [
      fix.stats.created > 0 ? `${fix.stats.created} added` : "",
      fix.stats.modified > 0 ? `${fix.stats.modified} changed` : "",
      fix.stats.deleted > 0 ? `${fix.stats.deleted} deleted` : "",
    ].filter(Boolean);
    lines.push(c.dim(`  files: ${parts.join(", ")}${fix.files ? ` — ${fix.files.map((file) => file.path).join(", ")}` : ""}`));
  }
  lines.push(c.dim(`  asked for by ${fix.requestedBy} at ${fix.requestedAt}`));
  return lines;
}

async function printDiff(call: ReturnType<typeof client>, fix: Fix, io: Io): Promise<void> {
  const diff = await call<{ available: boolean; diff: string }>(`/fixes/${fix.id}/diff`);
  if (!diff.available) io.out("The change is no longer stored: only its hash is kept after a while.");
  else io.out(diff.diff.replace(/\n$/, ""));
}

/** `lr server fix <owner>/<name> <recipe-id>`: ask for a fix, or only for its change. */
export function serverFixCommand(flags: FixFlags, positionals: string[], io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    if (positionals.length !== 2) throw new UsageError("lr server fix needs a repository and a recipe: <owner>/<name> <recipe-id>");
    const call = client(flags, io);
    const repository = await findRepository(call, positionals[0] as string);
    const recipe = positionals[1] as string;
    const asked = await call<Fix>(`/repositories/${repository.id}/recipes/${encodeURIComponent(recipe)}/fix`, {
      method: "POST",
      body: { preview: flags.preview === true, override: flags.override === true },
    });
    let fix = asked;
    // Only the change: there is nothing to show before it was made.
    if (flags.wait || flags.preview) {
      while (ON_ITS_WAY.includes(fix.state)) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        fix = await call<Fix>(`/fixes/${fix.id}`);
      }
    }
    if (format === "json") {
      const diff = flags.preview && fix.diffAvailable ? await call<{ diff: string }>(`/fixes/${fix.id}/diff`) : undefined;
      io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server fix", fix, ...(diff ? { diff: diff.diff } : {}) }, null, 2));
    } else {
      for (const line of describeFix(fix, painter(io.color))) io.out(line);
      if ((flags.preview || flags.diff) && fix.diffAvailable) {
        io.out("");
        await printDiff(call, fix, io);
      }
      if (ON_ITS_WAY.includes(fix.state)) io.out(`\nIt is on its way. See how it went with: lr server fixes --id ${fix.id}`);
    }
    return ["rejected", "failed"].includes(fix.state) ? EXIT.errors : EXIT.ok;
  });
}

/** `lr server fixes`: the fixes a server knows of, or one of them. */
export function serverFixesCommand(flags: FixFlags & { id?: string }, io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    const call = client(flags, io);
    const c = painter(io.color);
    if (flags.id !== undefined) {
      if (!/^\d+$/.test(flags.id)) throw new UsageError(`--id must be a number, got ${JSON.stringify(flags.id)}`);
      const fix = await call<Fix>(`/fixes/${flags.id}`);
      if (format === "json") {
        const diff = flags.diff ? await call<{ diff: string }>(`/fixes/${fix.id}/diff`) : undefined;
        io.out(
          JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server fixes", fix, ...(diff ? { diff: diff.diff } : {}) }, null, 2),
        );
        return EXIT.ok;
      }
      for (const line of describeFix(fix, c)) io.out(line);
      if (fix.events && fix.events.length > 0) {
        io.out("");
        for (const event of fix.events) io.out(c.dim(`  ${event.at}  ${event.from ?? "—"} → ${event.to}  ${event.cause}`));
      }
      if (flags.diff) {
        io.out("");
        await printDiff(call, fix, io);
      }
      return EXIT.ok;
    }
    let filter = (flags.state ?? []).map((state) => `&state=${encodeURIComponent(state)}`).join("");
    if (flags.recipe) filter += `&recipe=${encodeURIComponent(flags.recipe)}`;
    if (flags.repository) filter += `&repositoryId=${(await findRepository(call, flags.repository)).id}`;
    const fixes: Fix[] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: { items: Fix[]; nextCursor: string | null } = await call(`/fixes?limit=500${filter}${cursor ? `&cursor=${cursor}` : ""}`);
      fixes.push(...page.items);
      cursor = page.nextCursor;
    }
    if (format === "json") {
      io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server fixes", fixes }, null, 2));
      return EXIT.ok;
    }
    if (fixes.length === 0) {
      io.out(c.dim("No fixes."));
      return EXIT.ok;
    }
    const width = Math.max(...fixes.map((fix) => `${fix.repository} ${fix.recipeId}`.length));
    for (const fix of fixes) {
      const where = fix.pullRequest ? fix.pullRequest.url : (fix.reason ?? "");
      io.out(
        `${String(fix.id).padStart(5)}  ${(FIX_LABEL[fix.state] ?? fix.state).padEnd(11)} ${`${fix.repository} ${fix.recipeId}`.padEnd(width)}  ${c.dim(where)}`,
      );
    }
    return EXIT.ok;
  });
}

interface RemediationStatus {
  remediator: { leader: string | null };
  paused: boolean;
  pausedByConfiguration: boolean;
  pausedByOperator: { by: string; at: string; reason: string | null } | null;
  dryRun: boolean;
  connections: Array<{ id: string; declared: string; mode: string; reason: string | null; missing: string[]; workflows: boolean }>;
  limits: { maxOpenPerRepository: number; maxNewPerRun: number; maxNewPerRecipePerRun: number };
  fixes: Record<string, number>;
  suspended: Array<{ recipeId: string; by: string; at: string; reason: string | null }>;
  next: {
    candidates: number;
    wouldOpen: number;
    held: Record<string, number>;
    not?: Record<string, number>;
    first: Array<{ repository: string; recipeId: string; origin: string; campaignId?: number }>;
  };
  campaigns: { active: number; paused: number };
}

const HELD: Record<string, string> = {
  run: "the limit of a run",
  recipe: "the limit of one recipe in a run",
  repository: "the limit of open pull requests in a repository",
  campaignRate: "the rate of their campaign",
  stopped: "a recipe whose fix was refused too often",
};

/** `lr server remediation [status|pause|resume]`: what may be written, and the switch that stops it. */
export function serverRemediationCommand(flags: FixFlags, positionals: string[], io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    const action = positionals[0] ?? "status";
    if (positionals.length > 1 || !["status", "pause", "resume"].includes(action))
      throw new UsageError("lr server remediation takes one of: status, pause, resume");
    if (flags.recipe !== undefined && action !== "resume") throw new UsageError("--recipe goes with resume");
    if (flags.reason !== undefined && action !== "pause" && flags.recipe === undefined)
      throw new UsageError("--reason goes with pause, or with resume --recipe");
    const call = client(flags, io);
    const c = painter(io.color);
    let changed: { paused: boolean; changed: boolean } | undefined;
    let resumed: { recipeId: string; changed: boolean } | undefined;
    if (flags.recipe !== undefined) {
      // One recipe that the breaker suspended, not the switch for everything.
      resumed = await call(`/remediation/recipes/${encodeURIComponent(flags.recipe)}/resume`, {
        method: "POST",
        body: flags.reason ? { reason: flags.reason } : {},
      });
    } else if (action !== "status") {
      changed = await call(`/remediation/${action}`, {
        method: "POST",
        ...(action === "pause" && flags.reason ? { body: { reason: flags.reason } } : {}),
      });
    }
    const status = await call<RemediationStatus>("/remediation");
    if (format === "json") {
      io.out(
        JSON.stringify(
          {
            schemaVersion: SCHEMA_VERSION,
            command: "server remediation",
            ...(changed ? { changed: changed.changed } : {}),
            ...(resumed ? { changed: resumed.changed } : {}),
            ...status,
          },
          null,
          2,
        ),
      );
      return EXIT.ok;
    }
    if (resumed) {
      io.out(
        resumed.changed
          ? `Resumed: ${resumed.recipeId} opens pull requests by itself again.`
          : `${resumed.recipeId} was not suspended: nothing changed.`,
      );
      io.out("");
    }
    if (changed) {
      if (action === "pause") io.out(changed.changed ? "Paused: nothing is written from now on." : "It was paused already.");
      else if (changed.paused)
        io.out(c.yellow("Still paused: the control repo pauses it (remediation.paused), and only the control repo can undo that."));
      else io.out(changed.changed ? "Resumed." : "It was not paused by an operator.");
      io.out("");
    }
    if (status.paused) {
      const who = status.pausedByOperator
        ? `by ${status.pausedByOperator.by} at ${status.pausedByOperator.at}${status.pausedByOperator.reason ? ` — ${status.pausedByOperator.reason}` : ""}`
        : "";
      io.out(
        c.yellow(
          `Writing is PAUSED${status.pausedByConfiguration ? " by the control repo (remediation.paused)" : ""}${who ? ` ${who}` : ""}.`,
        ),
      );
    } else
      io.out(
        `Writing is ${c.green("not paused")}${status.dryRun ? c.yellow(" — and remediation.dryRun is on: nothing is delivered") : ""}.`,
      );
    io.out(`  remediator: ${status.remediator.leader ?? c.yellow("none is running: nothing can be written")}`);
    for (const connection of status.connections) {
      io.out(
        `  connection ${connection.id}: ${connection.mode === "read-write" ? c.green("read-write") : "read-only"}${connection.mode === "read-write" && connection.workflows ? ", workflow files too" : ""}`,
      );
      if (connection.mode !== "read-write" && connection.reason) io.out(c.dim(`    ${connection.reason}`));
      if (connection.missing.length > 0) io.out(c.dim(`    missing: ${connection.missing.join(", ")}`));
    }
    const counts = Object.entries(status.fixes).map(([state, count]) => `${count} ${FIX_LABEL[state] ?? state}`);
    io.out(`  fixes: ${counts.length > 0 ? counts.join(", ") : "none"}`);
    for (const item of status.suspended)
      io.out(
        c.yellow(
          `  auto is SUSPENDED for ${item.recipeId} (by ${item.by} at ${item.at})${item.reason ? `: ${item.reason}` : ""}\n    resume it with: lr server remediation resume --recipe ${item.recipeId}`,
        ),
      );
    if (status.campaigns.active + status.campaigns.paused > 0)
      io.out(`  campaigns: ${status.campaigns.active} active, ${status.campaigns.paused} paused`);
    const { next } = status;
    if (next.candidates > 0) {
      const held = Object.entries(next.held)
        .filter(([, count]) => count > 0)
        .map(([why, count]) => `${count} by ${HELD[why] ?? why}`);
      io.out(
        `  the next nightly run would open ${next.wouldOpen} of ${next.candidates} pull requests it could${held.length > 0 ? ` — held back: ${held.join(", ")}` : ""}`,
      );
      for (const item of next.first.slice(0, 10))
        io.out(c.dim(`    ${item.repository}  ${item.recipeId}  (${item.origin === "campaign" ? `campaign ${item.campaignId}` : "auto"})`));
      if (next.wouldOpen > 10) io.out(c.dim(`    … and ${next.wouldOpen - 10} more`));
    }
    // What `auto` in a policy, or a campaign, is waiting to do: said before anybody turns writing on.
    const waiting = next.not?.readOnly ?? 0;
    if (waiting > 0)
      io.out(
        c.yellow(
          `  ${waiting} pull request${waiting === 1 ? "" : "s"} would be opened by ${waiting === 1 ? "itself" : "themselves"} — for auto in a policy, or a campaign — were the connection read-write`,
        ),
      );
    return EXIT.ok;
  });
}

// ---------------------------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------------------------

interface Campaign {
  id: number;
  recipeId: string;
  name: string | null;
  selector: { attributes?: Record<string, unknown>; exclude?: Array<{ repo: string }> };
  rate: number;
  state: string;
  createdBy: string;
  createdAt: string;
  changedBy: string | null;
  changedAt: string | null;
  reason: string | null;
  counts: {
    opened: number;
    merged: number;
    declined: number;
    open: number;
    rejected: number;
    other: number;
    underWay: number;
    dryRun: number;
  };
  covered?: number;
  failing?: number;
  remaining?: number;
  days?: Array<{ day: string; opened: number; merged: number; declined: number; rejected: number }>;
  runId?: number | null;
}

/** A selector from `--attribute name=value` and `--exclude <repository>`: the one policies have. */
function selectorOf(flags: CampaignFlags): Campaign["selector"] {
  const attributes: Record<string, string | string[]> = {};
  for (const item of flags.attribute ?? []) {
    const separator = item.indexOf("=");
    if (separator <= 0) throw new UsageError(`--attribute is written name=value, got ${JSON.stringify(item)}`);
    const name = item.slice(0, separator);
    const value = item.slice(separator + 1);
    const before = attributes[name];
    attributes[name] = before === undefined ? value : [...(Array.isArray(before) ? before : [before]), value];
  }
  return {
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    ...(flags.exclude?.length ? { exclude: flags.exclude.map((repo) => ({ repo })) } : {}),
  };
}

const selectorText = (selector: Campaign["selector"]): string => {
  const parts = [
    ...Object.entries(selector.attributes ?? {}).map(
      ([name, value]) => `${name}=${Array.isArray(value) ? value.join("+") : String(value)}`,
    ),
    ...(selector.exclude ?? []).map((item) => `not ${item.repo}`),
  ];
  return parts.length > 0 ? parts.join(", ") : "every repository the recipe applies to";
};

function describeCampaign(campaign: Campaign, c: ReturnType<typeof painter>): string[] {
  const tint = campaign.state === "active" ? c.green : campaign.state === "paused" ? c.yellow : c.gray;
  const counts = campaign.counts;
  const lines = [
    `campaign ${campaign.id}  ${c.bold(campaign.recipeId)}${campaign.name ? ` — ${campaign.name}` : ""}: ${tint(campaign.state)}, ${campaign.rate} a run`,
    `  for: ${selectorText(campaign.selector)}`,
    `  begun by ${campaign.createdBy} at ${campaign.createdAt}${campaign.changedBy ? `; ${campaign.state} by ${campaign.changedBy} at ${campaign.changedAt}${campaign.reason ? ` — ${campaign.reason}` : ""}` : ""}`,
  ];
  if (campaign.covered !== undefined)
    lines.push(
      `  covers ${campaign.covered} repositories, ${campaign.failing} failing now, ${campaign.remaining} still to get a pull request`,
    );
  lines.push(
    `  pull requests: ${counts.opened} opened — ${counts.merged} merged, ${counts.declined} declined, ${counts.open} open; ${counts.rejected} fixes rejected${counts.underWay > 0 ? `; ${counts.underWay} on their way` : ""}${counts.dryRun > 0 ? `; ${counts.dryRun} change only (dry run)` : ""}`,
  );
  for (const day of campaign.days ?? [])
    lines.push(c.dim(`    ${day.day}  opened ${day.opened}, merged ${day.merged}, declined ${day.declined}, rejected ${day.rejected}`));
  return lines;
}

/** `lr server campaign [list|show|start|pause|resume|cancel]`: a fix rolled out at a rate. */
export function serverCampaignCommand(flags: CampaignFlags, positionals: string[], io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    const action = positionals[0] ?? "list";
    const ACTIONS = ["list", "show", "start", "pause", "resume", "cancel"];
    if (!ACTIONS.includes(action)) throw new UsageError(`lr server campaign takes one of: ${ACTIONS.join(", ")}`);
    const call = client(flags, io);
    const c = painter(io.color);
    const json = (body: Record<string, unknown>) =>
      io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "server campaign", ...body }, null, 2));
    const starting = action === "start";
    for (const [flag, given] of [
      ["--rate", flags.rate],
      ["--name", flags.name],
      ["--attribute", flags.attribute?.length ? "x" : undefined],
      ["--exclude", flags.exclude?.length ? "x" : undefined],
      ["--dry-run", flags["dry-run"] ? "x" : undefined],
    ] as const)
      if (given !== undefined && !starting) throw new UsageError(`${flag} goes with start`);

    if (action === "list") {
      if (positionals.length > 1) throw new UsageError("lr server campaign list takes no argument");
      const page = await call<{ items: Campaign[] }>(`/campaigns${flags.recipe ? `?recipe=${encodeURIComponent(flags.recipe)}` : ""}`);
      if (format === "json") json({ campaigns: page.items });
      else if (page.items.length === 0) io.out(c.dim("No campaigns."));
      else
        for (const campaign of page.items) {
          const tint = campaign.state === "active" ? c.green : campaign.state === "paused" ? c.yellow : c.gray;
          io.out(
            `${String(campaign.id).padStart(4)}  ${tint(campaign.state.padEnd(9))}  ${campaign.recipeId}  ${campaign.rate} a run  opened ${campaign.counts.opened}, merged ${campaign.counts.merged}, declined ${campaign.counts.declined}, open ${campaign.counts.open}${campaign.name ? `  ${c.dim(campaign.name)}` : ""}`,
          );
        }
      return EXIT.ok;
    }

    if (starting) {
      if (positionals.length > 1) throw new UsageError("lr server campaign start takes its recipe from --recipe");
      if (!flags.recipe) throw new UsageError("Which recipe? Pass --recipe <id>.");
      const selector = selectorOf(flags);
      if (flags["dry-run"]) {
        const cover = await call<{ covered: number; failing: number; candidates: number }>("/campaigns/coverage", {
          method: "POST",
          body: { recipeId: flags.recipe, selector },
        });
        if (format === "json") json({ dryRun: true, recipeId: flags.recipe, selector, ...cover });
        else {
          io.out(`A campaign for ${c.bold(flags.recipe)} over ${selectorText(selector)} would cover ${cover.covered} repositories.`);
          io.out(`  ${cover.failing} fail the recipe now; a pull request could be opened for ${cover.candidates} of them.`);
          io.out(c.dim("Nothing was begun."));
        }
        return EXIT.ok;
      }
      const rate = Number(flags.rate);
      if (flags.rate === undefined || !Number.isInteger(rate) || rate < 1)
        throw new UsageError("How many new pull requests a run? Pass --rate <n>, a whole number of at least 1.");
      const begun = await call<Campaign>("/campaigns", {
        method: "POST",
        body: { recipeId: flags.recipe, selector, rate, ...(flags.name ? { name: flags.name } : {}) },
      });
      if (format === "json") json({ campaign: begun });
      else {
        for (const line of describeCampaign(begun, c)) io.out(line);
        io.out(`\nIt begins at once, as run ${begun.runId}. Follow it with: lr server campaign show ${begun.id}`);
      }
      return EXIT.ok;
    }

    const id = Number(positionals[1]);
    if (positionals.length !== 2 || !Number.isInteger(id) || id < 1) throw new UsageError(`lr server campaign ${action} <id>`);
    if (flags.recipe !== undefined) throw new UsageError("--recipe goes with list and start");
    if (flags.reason !== undefined && action === "show") throw new UsageError("--reason goes with pause, resume and cancel");
    const campaign =
      action === "show"
        ? await call<Campaign>(`/campaigns/${id}`)
        : await call<Campaign>(`/campaigns/${id}/${action}`, { method: "POST", body: flags.reason ? { reason: flags.reason } : {} });
    if (format === "json") json({ campaign });
    else {
      if (action === "pause") io.out("Paused: it opens nothing more until it is resumed.\n");
      if (action === "resume") io.out(`Resumed: it goes on at once, as run ${campaign.runId}.\n`);
      if (action === "cancel") io.out("Cancelled: it opens nothing more. The pull requests that are open stay open.\n");
      for (const line of describeCampaign(campaign, c)) io.out(line);
    }
    return EXIT.ok;
  });
}

// ---------------------------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------------------------

export interface PreviewFlags extends ServerFlags {
  recipe?: string;
  ref?: string;
  sample?: string;
  fixes?: string;
  attribute?: string[];
  exclude?: string[];
  "no-wait"?: boolean;
}

interface Preview {
  id: number;
  recipeId: string;
  ref: string;
  commit: string | null;
  status: "pending" | "running" | "completed" | "failed";
  error: string | null;
  runId: number | null;
  report: {
    recipe: { title: string; severity: string; version: string; hasFix: boolean; isNew: boolean; changed: boolean };
    repositories: { inScope: number; applied: number; evaluated: number; failed: number; sampled: boolean };
    byStatus: Record<string, number>;
    newlyFailing: number;
    newlyPassing: number;
    notEvaluatedBefore: number;
    fixes: { tried: number; verified: number } | null;
  } | null;
}

interface PreviewResult {
  repository: string;
  status: string;
  message: string | null;
  storedStatus: string | null;
  fixVerified: boolean | null;
  fixReason: string | null;
}

const wholeNumber = (flag: string, value: string | undefined, least: number): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < least) throw new UsageError(`${flag} takes a whole number of at least ${least}`);
  return parsed;
};

/** `lr preview`: try a recipe from a ref of the control repo across the estate. Nothing is recorded. */
export function previewCommand(flags: PreviewFlags, io: Io): Promise<number> {
  return guarded(io, async () => {
    const format = formatOf(flags);
    if (!flags.recipe) throw new UsageError("Which recipe? Pass --recipe <id>.");
    const sample = wholeNumber("--sample", flags.sample, 1);
    const fixes = wholeNumber("--fixes", flags.fixes, 0);
    const selector = selectorOf(flags);
    const call = client(flags, io);
    const c = painter(io.color);
    let preview = await call<Preview>("/previews", {
      method: "POST",
      body: {
        recipeId: flags.recipe,
        ...(flags.ref ? { ref: flags.ref } : {}),
        ...(sample === undefined ? {} : { sample }),
        ...(fixes === undefined ? {} : { fixes }),
        ...(Object.keys(selector).length > 0 ? { selector } : {}),
      },
    });
    if (!flags["no-wait"]) {
      while (preview.status === "pending" || preview.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        preview = await call<Preview>(`/previews/${preview.id}`);
      }
    }
    const list = async (change: string) =>
      preview.status === "completed"
        ? (await call<{ items: PreviewResult[] }>(`/previews/${preview.id}/results?change=${change}&limit=50`)).items
        : [];
    const newlyFailing = await list("newly_failing");
    const newlyPassing = await list("newly_passing");
    if (format === "json") {
      io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "preview", preview, newlyFailing, newlyPassing }, null, 2));
      return preview.status === "failed" ? EXIT.errors : EXIT.ok;
    }
    const where = `${preview.ref === "" ? "the control repo" : preview.ref}${preview.commit ? ` (${preview.commit.slice(0, 7)})` : ""}`;
    io.out(
      `preview ${preview.id}  ${c.bold(preview.recipeId)} at ${where}: ${preview.status === "failed" ? c.red("FAILED") : preview.status}`,
    );
    if (preview.status === "failed") {
      for (const line of (preview.error ?? "It failed.").split("\n")) io.out(`  ${line}`);
      return EXIT.errors;
    }
    const report = preview.report;
    if (!report) {
      io.out(`  It is on its way, as run ${preview.runId}. Its report: GET /api/v1/previews/${preview.id}`);
      return EXIT.ok;
    }
    const kind = report.recipe.isNew
      ? "new: the catalog does not have it yet"
      : report.recipe.changed
        ? "changed: the catalog has another version of it"
        : "as the catalog has it";
    io.out(`  ${report.recipe.title} — severity ${report.recipe.severity}, version ${report.recipe.version} — ${kind}`);
    const repositories = report.repositories;
    io.out(
      `  applied to ${repositories.applied} of ${repositories.inScope} repositories in scope; evaluated on ${repositories.evaluated}${repositories.sampled ? " (a sample)" : ""}${repositories.failed > 0 ? c.red(`; ${repositories.failed} could not be evaluated`) : ""}`,
    );
    const split = ["pass", "fail", "not_applicable", "error", "blocked"]
      .filter((status) => (report.byStatus[status] ?? 0) > 0)
      .map((status) => `${status.replace("_", " ")} ${report.byStatus[status]}`);
    io.out(`  ${split.length > 0 ? split.join(", ") : "no results"}`);
    io.out(
      `  would newly fail: ${report.newlyFailing === 0 ? "0" : c.red(String(report.newlyFailing))}   would newly pass: ${report.newlyPassing}`,
    );
    const width = Math.max(0, ...[...newlyFailing, ...newlyPassing].map((item) => item.repository.length));
    for (const item of newlyFailing) io.out(`    ${c.red("fail")}  ${item.repository.padEnd(width)}  ${item.message ?? ""}`.trimEnd());
    if (report.newlyFailing > newlyFailing.length) io.out(c.dim(`    … and ${report.newlyFailing - newlyFailing.length} more`));
    for (const item of newlyPassing) io.out(`    ${c.green("pass")}  ${item.repository.padEnd(width)}`.trimEnd());
    if (report.newlyPassing > newlyPassing.length) io.out(c.dim(`    … and ${report.newlyPassing - newlyPassing.length} more`));
    if (report.fixes) {
      io.out(`  fix: held on ${report.fixes.verified} of the ${report.fixes.tried} failures it was tried on`);
      if (report.fixes.verified < report.fixes.tried) {
        const failed = (await call<{ items: PreviewResult[] }>(`/previews/${preview.id}/results?status=fail&limit=500`)).items.filter(
          (item) => item.fixVerified === false,
        );
        for (const item of failed) io.out(`    ${c.red("no")}  ${item.repository}  ${item.fixReason ?? ""}`.trimEnd());
      }
    }
    io.out(c.dim("Nothing was recorded."));
    return EXIT.ok;
  });
}
