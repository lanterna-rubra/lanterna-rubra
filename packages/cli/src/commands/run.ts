import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import {
  DirectoryContent,
  evaluateRepository,
  type Exemption,
  exemptionsFor,
  formatScore,
  type GovernedResult,
  governOutcomes,
  IMPLICIT_POLICY,
  implicitPolicy,
  readLocalRepoInfo,
  readSecrets,
  type RecipeOutcome,
  type RepoInfo,
  type RepositoryReport,
  type RepositoryScore,
  type Resolution,
  resolvedParams,
  resolvePolicies,
  secretVariable,
  type Status,
} from "@lanterna-rubra/core";

import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";
import { fetchRemoteTarget, isRemoteReference } from "../remote.ts";
import { findRoot, loadWorkspace, parseAttributes, readContextFile, readParamsFile, requireRoot, type Workspace } from "../workspace.ts";

export interface TargetFlags {
  /** Evaluate the whole catalog, enforced, whatever the policies say. */
  "all-recipes"?: boolean;
  repo?: string;
  "control-repo"?: string;
  params?: string;
  context?: string;
  attr?: string[];
  "allow-network"?: boolean;
}

export interface RunFlags extends TargetFlags {
  recipe?: string[];
  format?: string;
}

/** What the control repo's policies and exemptions say about the repository being evaluated. */
export interface Applied {
  resolution: Resolution;
  exemptions: Map<string, Exemption>;
}

/** Policies and exemptions for one repository. With `everything`, the whole catalog, enforced, as if there were no policies. */
export function applyPolicies(workspace: Workspace, repo: RepoInfo, everything = false): Applied {
  const policies = everything ? [implicitPolicy(workspace.catalog.recipes.map((recipe) => recipe.id))] : workspace.policies;
  return {
    resolution: resolvePolicies(policies, repo, workspace.catalog.recipes),
    exemptions: exemptionsFor(workspace.governance.exemptions, repo, workspace.today),
  };
}

/**
 * Everything `run` and `fix` share: the catalog and the repository to evaluate — a directory, or
 * a repository at GitHub fetched for the occasion. Call `dispose` when done.
 */
export async function prepareTarget(flags: TargetFlags, io: Io) {
  const remote = isRemoteReference(flags.repo);
  const repoPath = remote ? (flags.repo as string) : resolve(io.cwd, flags.repo ?? ".");
  if (!remote && (!existsSync(repoPath) || !statSync(repoPath).isDirectory())) throw new UsageError(`--repo: not a directory: ${repoPath}`);

  // A control repo or a package of recipes: the recipes come from one of them, and from nowhere else.
  const root = flags["control-repo"] !== undefined ? requireRoot(io.cwd, flags["control-repo"]).root : findRoot(io.cwd)?.root;
  if (root === undefined) {
    throw new UsageError(
      "No recipes to evaluate with: run lr inside a control repo or a package of recipes, or name one with --control-repo. " +
        "`lr init` creates a control repo.",
    );
  }
  const workspace = await loadWorkspace(root);
  const context = flags.context !== undefined ? await readContextFile(resolve(io.cwd, flags.context)) : {};
  const overrides = flags.params !== undefined ? await readParamsFile(resolve(io.cwd, flags.params)) : {};
  const attributes = { ...context.attributes, ...parseAttributes(flags.attr ?? []) };
  // Secrets for recipes come from this environment, as a worker reads them from its own.
  const held = readSecrets(io.env);
  if (held.problems.length > 0) throw new UsageError(held.problems.join("\n"));
  const shared = {
    recipes: workspace.catalog.recipes,
    templates: workspace.templates,
    allowNetwork: flags["allow-network"] ?? false,
    secrets: held.secrets,
  };
  // Parameters come from the policy that applies the recipe; `--params` is for trying others.
  const govern = (repo: RepoInfo) => {
    const applied = applyPolicies(workspace, repo, flags["all-recipes"] ?? false);
    return { applied, params: { ...resolvedParams(applied.resolution), ...overrides } };
  };

  if (remote) {
    // Content, settings and directory come from the provider; `--context` still wins where given.
    const target = await fetchRemoteTarget(repoPath, attributes, io);
    const { applied, params } = govern(target.repo);
    const options = {
      ...shared,
      params,
      content: target.content,
      repo: target.repo,
      settings: context.settings ?? target.settings,
      org: context.org ?? target.org,
    };
    return { repoPath: target.display, remote: true, workspace, options, applied, dispose: target.dispose };
  }
  const repo = readLocalRepoInfo(repoPath, attributes);
  const { applied, params } = govern(repo);
  const options = {
    ...shared,
    params,
    content: new DirectoryContent(repoPath),
    repo,
    settings: context.settings,
    org: context.org,
  };
  return { repoPath, remote: false, workspace, options, applied, dispose: async () => {} };
}

/** The secrets a recipe was not evaluated for, and the variables that would supply them. */
export function describeMissingSecrets(names: readonly string[]): string {
  return `the secret${names.length === 1 ? "" : "s"} ${names.join(", ")} (set ${names.map(secretVariable).join(", ")})`;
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

/** Results by the status that counts. A recipe that is exempt is counted as exempt, whatever it found. */
export function summarize(report: RepositoryReport, governed?: ReadonlyMap<string, GovernedResult>) {
  const summary = { pass: 0, fail: 0, error: 0, blocked: 0, not_applicable: 0, exempt: 0, skipped: report.skipped.length };
  for (const outcome of report.outcomes) {
    const status = governed?.get(outcome.recipeId)?.status ?? outcome.status;
    if (status in summary) summary[status as keyof typeof summary]++;
  }
  return summary;
}

/** The stable, documented shape of one result in `--format json`. */
export function resultJson(outcome: RecipeOutcome, governed?: GovernedResult) {
  return {
    recipeId: outcome.recipeId,
    version: outcome.version,
    title: outcome.title,
    severity: outcome.severity,
    category: outcome.category ?? null,
    docsUrl: outcome.docsUrl ?? null,
    status: governed?.status ?? outcome.status,
    rawStatus: outcome.status,
    enforcement: governed?.enforcement ?? null,
    weight: governed?.weight ?? null,
    policy: governed?.policy ?? null,
    exemption: governed?.exemption ?? null,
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

export function scoreJson(score: RepositoryScore) {
  return {
    score: score.score,
    grade: score.grade,
    capped: score.capped,
    passedWeight: score.passedWeight,
    failedWeight: score.failedWeight,
    criticalFailures: score.criticalFailures,
    enforced: score.enforced,
    advisory: score.advisory,
  };
}

export async function runCommand(flags: RunFlags, io: Io): Promise<number> {
  const format = flags.format ?? "human";
  if (format !== "human" && format !== "json") throw new UsageError(`--format must be human or json, got ${JSON.stringify(format)}`);

  const { repoPath, remote, workspace, options, applied, dispose } = await prepareTarget(flags, io);
  const requested = new Set(flags.recipe ?? []);
  let report: RepositoryReport;
  try {
    if (requested.size > 0) requireKnownRecipes(workspace, [...requested]);
    // Without `--recipe`: what the policies apply to this repository, and what that depends on.
    const select = requested.size > 0 ? [...requested] : [...applied.resolution.applied.keys()];
    report = await evaluateRepository({ ...options, select });
  } finally {
    await dispose();
  }

  const catalogErrors = workspace.catalog.issues.filter((issue) => issue.severity === "error");
  const policyErrors = workspace.governance.issues.filter((issue) => issue.severity === "error");
  const { results, score } = governOutcomes(report.outcomes, applied.resolution, applied.exemptions, workspace.scoring);
  const governed = new Map(results.map((result) => [result.recipeId, result]));
  const summary = summarize(report, governed);
  const outcomes = [...report.outcomes].sort((a, b) => a.recipeId.localeCompare(b.recipeId));
  const skipped = [...report.skipped].sort((a, b) => a.recipeId.localeCompare(b.recipeId));
  const implicit = applied.resolution.matched.length === 1 && applied.resolution.matched[0] === IMPLICIT_POLICY;
  // A score over a hand-picked part of what applies would mislead.
  const scored = requested.size === 0;

  if (format === "json") {
    io.out(
      JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          command: "run",
          repository: { path: repoPath, ...report.repo },
          controlRepo: workspace.root ?? null,
          catalogIssues: workspace.catalog.issues,
          policyIssues: workspace.governance.issues,
          policies: implicit ? [] : applied.resolution.matched,
          results: outcomes.map((outcome) => resultJson(outcome, governed.get(outcome.recipeId))),
          skipped,
          summary,
          score: scored ? scoreJson(score) : null,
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
        `${workspace.catalog.recipes.length} recipes${workspace.root ? ` — ${workspace.kind === "package" ? "package of recipes" : "control repo"} ${workspace.root}` : ""}`,
      ),
    );
    if (!implicit) {
      const names = applied.resolution.matched;
      io.out(c.dim(names.length > 0 ? `policies: ${names.join(", ")}` : "policies: none of them matches this repository"));
    }
    io.out("");

    for (const message of new Set(catalogErrors.map((issue) => issue.message))) io.err(`${c.magenta("catalog error")}  ${message}`);
    for (const message of new Set(policyErrors.map((issue) => issue.message))) io.err(`${c.magenta("policy error")}   ${message}`);
    if (catalogErrors.length + policyErrors.length > 0) io.err("");

    const width = Math.max(0, ...outcomes.map((outcome) => outcome.recipeId.length));
    for (const status of ORDER) {
      for (const outcome of outcomes) {
        const result = governed.get(outcome.recipeId) as GovernedResult;
        if (result.status !== status) continue;
        const tag =
          result.enforcement === "advisory" ? "  (advisory)" : result.enforcement === null && !implicit ? "  (no policy applies it)" : "";
        io.out(`  ${tint[status](LABEL[status].padEnd(8))} ${outcome.recipeId.padEnd(width)}  ${c.dim(`${outcome.title}${tag}`)}`);
        if (result.exemption) {
          const until = result.exemption.permanent ? "permanently" : `until ${result.exemption.expires}`;
          const ticket = result.exemption.ticket ? ` (${result.exemption.ticket})` : "";
          io.out(`           exempt ${until}${ticket}: ${result.exemption.reason}`);
          io.out(
            c.dim(
              outcome.status === "pass"
                ? "           it passes now — the exemption can be removed"
                : `           still failing: ${outcome.message ?? ""}`,
            ),
          );
          continue;
        }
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
      io.out(
        c.dim(
          skipped.every((entry) => entry.reason === "secret_unavailable")
            ? "  Skipped — needs a secret that is not set here:"
            : remote
              ? "  Skipped — needs data the token could not read:"
              : "  Skipped — needs data a local checkout does not have:",
        ),
      );
      for (const entry of skipped) {
        const why =
          entry.reason === "input_unavailable"
            ? `needs ${entry.missingInputs?.join(", ")}${entry.missingInputs?.includes("external") ? " (--allow-network)" : " (--context <file>)"}`
            : entry.reason === "secret_unavailable"
              ? `needs ${describeMissingSecrets(entry.missingSecrets ?? [])}`
              : `depends on ${entry.dependency}, which was skipped`;
        io.out(c.dim(`  ${"skipped".padEnd(8)} ${entry.recipeId.padEnd(width)}  ${why}`));
      }
    }

    io.out("");
    io.out(
      `${summary.pass} passed, ${summary.fail} failed, ${summary.error} errored, ${summary.blocked} blocked, ${summary.not_applicable} not applicable, ${summary.skipped} skipped${summary.exempt > 0 ? `, ${summary.exempt} exempt` : ""}`,
    );
    if (scored) {
      if (score.score === null) io.out(c.dim("Score: none — no enforced recipe has passed or failed here."));
      else {
        const cap = score.capped ? c.dim(" (held there by a failing critical recipe)") : "";
        io.out(`Score: ${c.bold(formatScore(score.score))} — grade ${c.bold(score.grade as string)}${cap}`);
      }
    }
  }

  if (summary.error > 0 || catalogErrors.length > 0 || policyErrors.length > 0) return EXIT.errors;
  // An advisory failure is shown and does not count; neither does an exempted one.
  const counts = (result: GovernedResult) =>
    result.status === "fail" && (result.enforcement === "enforced" || (result.enforcement === null && requested.has(result.recipeId)));
  return results.some(counts) ? EXIT.failures : EXIT.ok;
}
