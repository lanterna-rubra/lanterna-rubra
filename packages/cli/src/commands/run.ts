import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import {
  DirectoryContent,
  evaluateRepository,
  readLocalRepoInfo,
  type RecipeOutcome,
  type RepositoryReport,
  type Status,
} from "@lanterna-rubra/core";

import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";
import { fetchRemoteTarget, isRemoteReference } from "../remote.ts";
import {
  findControlRepo,
  loadWorkspace,
  parseAttributes,
  readContextFile,
  readParamsFile,
  requireControlRepo,
  type Workspace,
} from "../workspace.ts";

export interface TargetFlags {
  repo?: string;
  "control-repo"?: string;
  "no-standard"?: boolean;
  params?: string;
  context?: string;
  attr?: string[];
  "allow-network"?: boolean;
}

export interface RunFlags extends TargetFlags {
  recipe?: string[];
  format?: string;
}

/**
 * Everything `run` and `fix` share: the catalog and the repository to evaluate — a directory, or
 * a repository at GitHub fetched for the occasion. Call `dispose` when done.
 */
export async function prepareTarget(flags: TargetFlags, io: Io) {
  const remote = isRemoteReference(flags.repo);
  const repoPath = remote ? (flags.repo as string) : resolve(io.cwd, flags.repo ?? ".");
  if (!remote && (!existsSync(repoPath) || !statSync(repoPath).isDirectory())) throw new UsageError(`--repo: not a directory: ${repoPath}`);

  const root = flags["control-repo"] !== undefined ? requireControlRepo(io.cwd, flags["control-repo"]) : findControlRepo(io.cwd);
  const workspace = await loadWorkspace(root, { standard: !flags["no-standard"] });
  const context = flags.context !== undefined ? await readContextFile(resolve(io.cwd, flags.context)) : {};
  const params = flags.params !== undefined ? await readParamsFile(resolve(io.cwd, flags.params)) : undefined;
  const attributes = { ...context.attributes, ...parseAttributes(flags.attr ?? []) };
  const shared = {
    recipes: workspace.catalog.recipes,
    params,
    templates: workspace.templates,
    allowNetwork: flags["allow-network"] ?? false,
  };

  if (remote) {
    // Content, settings and directory come from the provider; `--context` still wins where given.
    const target = await fetchRemoteTarget(repoPath, attributes, io);
    const options = {
      ...shared,
      content: target.content,
      repo: target.repo,
      settings: context.settings ?? target.settings,
      org: context.org ?? target.org,
    };
    return { repoPath: target.display, remote: true, workspace, options, dispose: target.dispose };
  }
  const options = {
    ...shared,
    content: new DirectoryContent(repoPath),
    repo: readLocalRepoInfo(repoPath, attributes),
    settings: context.settings,
    org: context.org,
  };
  return { repoPath, remote: false, workspace, options, dispose: async () => {} };
}

export function requireKnownRecipes(workspace: Workspace, ids: readonly string[]): void {
  const known = new Set(workspace.catalog.recipes.map((recipe) => recipe.id));
  for (const id of ids) {
    if (known.has(id)) continue;
    const broken = workspace.catalog.entries.some((entry) => entry.recipe.id === id);
    throw new UsageError(
      broken
        ? `Recipe "${id}" is in the catalog but cannot be evaluated; run \`lr validate\` to see why`
        : `Unknown recipe "${id}". Known recipes: ${[...known].sort().join(", ") || "(none)"}`,
    );
  }
}

const ORDER: Status[] = ["fail", "error", "blocked", "pass", "not_applicable", "exempt"];
const LABEL: Record<Status, string> = {
  pass: "pass",
  fail: "FAIL",
  error: "ERROR",
  blocked: "blocked",
  not_applicable: "n/a",
  exempt: "exempt",
};

export function summarize(report: RepositoryReport) {
  const summary = { pass: 0, fail: 0, error: 0, blocked: 0, not_applicable: 0, skipped: report.skipped.length };
  for (const outcome of report.outcomes) {
    if (outcome.status in summary) summary[outcome.status as keyof typeof summary]++;
  }
  return summary;
}

/** The stable, documented shape of one result in `--format json`. */
export function resultJson(outcome: RecipeOutcome) {
  return {
    recipeId: outcome.recipeId,
    version: outcome.version,
    title: outcome.title,
    severity: outcome.severity,
    category: outcome.category ?? null,
    docsUrl: outcome.docsUrl ?? null,
    status: outcome.status,
    message: outcome.message ?? null,
    evidence: outcome.evidence,
    evidenceTruncated: outcome.evidenceTruncated ?? false,
    blockedBy: outcome.blockedBy ?? [],
    error: outcome.error ?? null,
    fixAvailable: outcome.fixAvailable,
    logs: outcome.logs,
    durationMs: outcome.durationMs,
  };
}

export async function runCommand(flags: RunFlags, io: Io): Promise<number> {
  const format = flags.format ?? "human";
  if (format !== "human" && format !== "json") throw new UsageError(`--format must be human or json, got ${JSON.stringify(format)}`);

  const { repoPath, remote, workspace, options, dispose } = await prepareTarget(flags, io);
  let report: RepositoryReport;
  try {
    if (flags.recipe?.length) requireKnownRecipes(workspace, flags.recipe);
    report = await evaluateRepository({ ...options, select: flags.recipe?.length ? flags.recipe : undefined });
  } finally {
    await dispose();
  }

  const catalogErrors = workspace.catalog.issues.filter((issue) => issue.severity === "error");
  const summary = summarize(report);
  const outcomes = [...report.outcomes].sort((a, b) => a.recipeId.localeCompare(b.recipeId));
  const skipped = [...report.skipped].sort((a, b) => a.recipeId.localeCompare(b.recipeId));

  if (format === "json") {
    io.out(
      JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          command: "run",
          repository: { path: repoPath, ...report.repo },
          controlRepo: workspace.root ?? null,
          catalogIssues: workspace.catalog.issues,
          results: outcomes.map(resultJson),
          skipped,
          summary,
        },
        null,
        2,
      ),
    );
  } else {
    const c = painter(io.color);
    const tint: Record<Status, (text: string) => string> = {
      pass: c.green,
      fail: c.red,
      error: c.magenta,
      blocked: c.yellow,
      not_applicable: c.gray,
      exempt: c.gray,
    };
    const where = [report.repo.defaultBranch, report.repo.headSha?.slice(0, 7)].filter(Boolean).join(" @ ");
    io.out(`${c.bold(report.repo.name)}  ${c.dim(repoPath)}${where ? c.dim(`  (${where})`) : ""}`);
    io.out(
      c.dim(
        `${workspace.catalog.recipes.length} recipes${workspace.root ? ` — control repo ${workspace.root}` : " — standard catalog only"}`,
      ),
    );
    io.out("");

    for (const message of new Set(catalogErrors.map((issue) => issue.message))) io.err(`${c.magenta("catalog error")}  ${message}`);
    if (catalogErrors.length > 0) io.err("");

    const width = Math.max(0, ...outcomes.map((outcome) => outcome.recipeId.length));
    for (const status of ORDER) {
      for (const outcome of outcomes.filter((candidate) => candidate.status === status)) {
        io.out(`  ${tint[status](LABEL[status].padEnd(8))} ${outcome.recipeId.padEnd(width)}  ${c.dim(outcome.title)}`);
        const detail = outcome.error?.message ?? outcome.message;
        if (detail && status !== "pass") io.out(`           ${detail}`);
        if (status === "fail") {
          for (const item of outcome.evidence.slice(0, 10)) {
            const location = [item.path, item.line].filter((part) => part !== undefined).join(":");
            io.out(c.dim(`           ${location ? `${location}  ` : ""}${item.detail}`));
          }
          if (outcome.evidence.length > 10 || outcome.evidenceTruncated) {
            io.out(c.dim(`           … ${outcome.evidenceTruncated ? "more (truncated)" : `${outcome.evidence.length - 10} more`}`));
          }
          if (outcome.fixAvailable)
            io.out(c.cyan(`           fix available: lr fix --repo ${flags.repo ?? "."} --recipe ${outcome.recipeId}`));
        }
      }
    }

    if (skipped.length > 0) {
      io.out("");
      io.out(c.dim(remote ? "  Skipped — needs data the token could not read:" : "  Skipped — needs data a local checkout does not have:"));
      for (const entry of skipped) {
        const why =
          entry.reason === "input_unavailable"
            ? `needs ${entry.missingInputs?.join(", ")}${entry.missingInputs?.includes("external") ? " (--allow-network)" : " (--context <file>)"}`
            : `depends on ${entry.dependency}, which was skipped`;
        io.out(c.dim(`  ${"skipped".padEnd(8)} ${entry.recipeId.padEnd(width)}  ${why}`));
      }
    }

    io.out("");
    io.out(
      `${summary.pass} passed, ${summary.fail} failed, ${summary.error} errored, ${summary.blocked} blocked, ${summary.not_applicable} not applicable, ${summary.skipped} skipped`,
    );
  }

  if (summary.error > 0 || catalogErrors.length > 0) return EXIT.errors;
  return summary.fail > 0 ? EXIT.failures : EXIT.ok;
}
