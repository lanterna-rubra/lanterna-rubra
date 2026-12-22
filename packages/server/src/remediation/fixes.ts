/**
 * What the server's roles agree on about fixes: when a pair can have one, what a change set may
 * not touch, and what the pull request that carries it says.
 */
import { type ChangeSetLimits, matchGlob, redactText } from "@lanterna-rubra/core";
import type { Configuration } from "@lanterna-rubra/declarative";
import type { FixAttemptRow, StoredChange } from "@lanterna-rubra/store";

import type { PlanCatalog, ResolvedPlan } from "../catalog/plan.ts";

const MB = 1024 * 1024;

/** A word for why a fix cannot be had, for a program; the sentence beside it is for a person. */
export type FixRefusal =
  | "read_only"
  | "unknown_recipe"
  | "not_applied"
  | "no_fix"
  | "fix_disabled"
  | "not_failing"
  | "exempt"
  | "fix_in_progress"
  | "declined"
  | "paused"
  | "repository_limit"
  | "no_content";

/** Why a recipe cannot be fixed in a repository as the catalog stands, or undefined when it can. */
export function whyNotFixable(
  plan: PlanCatalog,
  resolved: ResolvedPlan,
  recipeId: string,
): { code: FixRefusal; reason: string } | undefined {
  const recipe = plan.byId.get(recipeId);
  if (!recipe) return { code: "unknown_recipe", reason: `The catalog has no recipe "${recipeId}".` };
  const applied = resolved.resolution.applied.get(recipeId);
  if (!applied) return { code: "not_applied", reason: `No policy applies "${recipeId}" to this repository.` };
  if (!recipe.manifest.hasFix) return { code: "no_fix", reason: `The recipe "${recipeId}" has no fix.` };
  if (applied.fixMode === "disabled")
    return { code: "fix_disabled", reason: `The policy "${applied.policy}" disables the fix of "${recipeId}" here.` };
  return undefined;
}

/**
 * What a fix is generated from, apart from the repository's content: the recipe and its
 * parameters here. When it differs from what an open pull request was generated from, the fix
 * would be another one now.
 */
export function fixBasis(plan: PlanCatalog, resolved: ResolvedPlan, recipeId: string): string {
  return resolved.bases.get(recipeId) ?? plan.bases.get(recipeId) ?? plan.byId.get(recipeId)?.digest ?? "";
}

/**
 * The paths a provider lets a fix change only with a permission of its own — workflow files, at
 * GitHub — and whether the connection has it.
 */
export interface GuardedPaths {
  paths: readonly string[];
  allowed: boolean;
}

/** Whether a path is one the provider guards. */
export const isGuarded = (path: string, guarded: readonly string[]): boolean => guarded.some((prefix) => path.startsWith(prefix));

/** What a change set may not be, as the control repo says and as the connection allows. */
export function changeSetLimits(remediation: Configuration["remediation"], guarded: GuardedPaths): ChangeSetLimits {
  return {
    maxFiles: remediation.maxFiles,
    maxBytes: Math.floor(remediation.maxChangeSetMb * MB),
    forbidden(path) {
      // GitHub refuses a workflow file without a permission of its own, and does not say why.
      // So the engine says it, by name, before anything is sent.
      if (!guarded.allowed && isGuarded(path, guarded.paths))
        return "a fix may not change workflow files here (the connection's allowWorkflows, and the provider's permission for it)";
      const pattern = remediation.forbiddenPaths.find((glob) => matchGlob(glob, [path]).length > 0);
      return pattern === undefined ? undefined : `remediation.forbiddenPaths forbids it ("${pattern}")`;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The pull request
// ---------------------------------------------------------------------------------------------

export const BRANCH_PREFIX = "lanterna-rubra/";

/**
 * The branch of a recipe's fix: the same in every repository, so that it is found again. The
 * dot of a package's recipe is written as two dashes, which no id has: git refuses a name
 * that ends in `.lock`, and one branch cannot be both `docs` and `docs/…`.
 */
export function branchFor(recipeId: string): string {
  return `${BRANCH_PREFIX}${recipeId.replaceAll(".", "--").replace(/[^A-Za-z0-9_/-]/g, "-")}`;
}

const TRAILER = "lanterna-rubra-change-set";

/** The commit message: the title, and the hash of the change set, by which the commit is recognised. */
export function commitMessage(title: string, recipeId: string, hash: string): string {
  return `${title}\n\nRecipe: ${recipeId}\n${TRAILER}: ${hash}`;
}

/** The change-set hash a commit of ours carries, or undefined for any other commit. */
export function commitHash(message: string): string | undefined {
  return new RegExp(`^${TRAILER}: (sha256:[0-9a-f]{64})\\s*$`, "m").exec(message)?.[1];
}

export interface Footer {
  recipe: string;
  version: string;
  changeSet: string;
  attempt: number;
}

const FOOTER = /<!-- lanterna-rubra: (\{[^\n]*\}) -->/;

/** What the footer of a pull request of ours says, or undefined when the body has none. */
export function readFooter(body: string): Footer | undefined {
  const found = FOOTER.exec(body);
  if (!found) return undefined;
  try {
    const value = JSON.parse(found[1] as string) as Partial<Footer>;
    if (typeof value.recipe !== "string" || typeof value.changeSet !== "string") return undefined;
    return { recipe: value.recipe, version: String(value.version ?? ""), changeSet: value.changeSet, attempt: Number(value.attempt ?? 0) };
  } catch {
    return undefined;
  }
}

/**
 * Text that a recipe or a repository supplied, made safe to stand in a pull request: nothing in
 * it mentions a person or a team, closes an issue, begins a comment or ends ours, or is HTML.
 */
export function inert(text: string): string {
  return (
    redactText(text)
      // A comment ends at `-->` and, to a browser, at `--!>` as well.
      .replace(/<!--|--!?>/g, (mark) => (mark === "<!--" ? "<\\!--" : `${mark.slice(0, -1)}\\>`))
      .replace(/[<>]/g, (mark) => (mark === "<" ? "&lt;" : "&gt;"))
      .replace(/@(?=[A-Za-z0-9])/g, "@​")
      .replace(/#(?=\d)/g, "#​")
      .replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s+)(?=\S*#|https?:)/gi, "$1​$2")
  );
}

/** As one line of code: no backticks, no line breaks. */
const code = (text: string) => `\`${inert(text).replace(/[`\r\n]+/g, " ")}\``;
const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

const MAX_BODY = 60_000;
const MAX_EVIDENCE = 20;

export interface PullRequestText {
  title: string;
  body: string;
  /** What the provider's body had no room for: posted as a comment with the pull request. */
  rest?: string;
}

/** The title and body of a fix's pull request (SPEC §8.6). */
export function pullRequestText(input: {
  attempt: Pick<
    FixAttemptRow,
    "id" | "recipe_id" | "recipe_version" | "title" | "body" | "finding_message" | "finding_evidence" | "change_set_hash"
  >;
  files: readonly Pick<StoredChange, "path" | "action">[];
  recipe: { title: string; description?: string; docsUrl?: string };
  remediation: Pick<Configuration["remediation"], "titlePrefix" | "exemptionHelp">;
  /** The longest body the provider takes. What does not fit is returned as `rest`, for a comment. */
  maxBody?: number;
}): PullRequestText {
  const { attempt, recipe, remediation } = input;
  const prefix = remediation.titlePrefix.trim();
  const title = cut(`${prefix === "" ? "" : `${prefix} `}${inert(attempt.title ?? recipe.title).replace(/\s+/g, " ")}`, 240);

  const parts: string[] = [];
  parts.push(`## What is wrong\n\n${inert(cut(attempt.finding_message ?? recipe.title, 2000))}`);
  const evidence = attempt.finding_evidence ?? [];
  if (evidence.length > 0) {
    const lines = evidence.slice(0, MAX_EVIDENCE).map((item) => {
      const where = item.path === undefined ? "" : `${code(item.line === undefined ? item.path : `${item.path}:${item.line}`)} — `;
      return `- ${where}${inert(cut(item.detail, 500)).replace(/\s*\n\s*/g, " ")}`;
    });
    if (evidence.length > MAX_EVIDENCE) lines.push(`- … and ${evidence.length - MAX_EVIDENCE} more.`);
    parts.push(lines.join("\n"));
  }
  const why = [
    recipe.description ? inert(cut(recipe.description, 4000)) : "",
    recipe.docsUrl ? `More: ${inert(recipe.docsUrl)}` : "",
  ].filter((text) => text !== "");
  parts.push(
    `## Why\n\nThis repository is checked against the standard ${code(attempt.recipe_id)} — ${inert(recipe.title)}.${why.length > 0 ? `\n\n${why.join("\n\n")}` : ""}`,
  );
  const verbs = { create: "Adds", modify: "Changes", delete: "Removes" } as const;
  const shown = input.files.slice(0, 50).map((file) => `- ${verbs[file.action]} ${code(file.path)}`);
  if (input.files.length > 50) shown.push(`- … and ${input.files.length - 50} more files.`);
  parts.push(`## What this pull request changes\n\n${inert(cut(attempt.body ?? "", 8000))}\n\n${shown.join("\n")}`);
  parts.push(
    `## If this change is not wanted\n\nClose the pull request: it will not be opened again for a while.${
      remediation.exemptionHelp.trim() === "" ? "" : `\n\n${remediation.exemptionHelp.trim()}`
    }`,
  );
  const footer: Footer = {
    recipe: attempt.recipe_id,
    version: attempt.recipe_version ?? "",
    changeSet: attempt.change_set_hash ?? "",
    attempt: attempt.id,
  };
  const end = `---\nOpened by Lanterna Rubra. With this change applied, the check passes.\n\n<!-- lanterna-rubra: ${JSON.stringify(footer)} -->`;
  const body = parts.join("\n\n");
  // The footer is what the pull request is recognised by: whatever is cut, it is not the footer.
  const limit = Math.min(MAX_BODY, input.maxBody ?? MAX_BODY);
  if (limit >= MAX_BODY) {
    const room = MAX_BODY - end.length - 40;
    return { title, body: `${body.length > room ? `${body.slice(0, room)}\n\n… (shortened)` : body}\n\n${end}` };
  }
  // A provider with a short body: whole sections as long as they fit, in their order, and the
  // rest in a comment, so that nothing is cut in the middle of a sentence and nothing is lost.
  const more = "The rest is in the first comment.";
  const room = limit - end.length - more.length - 8;
  if (body.length <= room + more.length + 2) return { title, body: `${body}\n\n${end}` };
  const kept: string[] = [];
  let used = 0;
  for (const part of parts) {
    if (used + part.length + 2 > room) break;
    kept.push(part);
    used += part.length + 2;
  }
  // The first section alone may be too long: then as much of it as fits, and all of it again in the comment.
  const whole = kept.length;
  if (whole === 0) kept.push(`${(parts[0] as string).slice(0, Math.max(0, room - 20))}\n\n… (shortened)`);
  const rest = parts.slice(whole).join("\n\n");
  return {
    title,
    body: `${kept.join("\n\n")}\n\n${more}\n\n${end}`,
    ...(rest === "" ? {} : { rest: cut(rest, MAX_BODY) }),
  };
}
