import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { type FixResult, generateFix, type ResolvedChanges } from "@lanterna-rubra/core";
import { createTwoFilesPatch } from "diff";

import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";
import { isRemoteReference } from "../remote.ts";
import { prepareTarget, requireKnownRecipes, type TargetFlags } from "./run.ts";

export interface FixFlags extends TargetFlags {
  recipe?: string[];
  "dry-run"?: boolean;
  apply?: boolean;
  force?: boolean;
  format?: string;
}

type Action = "create" | "modify" | "delete";

async function describeChanges(changes: ResolvedChanges, read: (path: string) => Promise<string | null>) {
  const out: Array<{ path: string; action: Action; before: string | null; after: string | null }> = [];
  for (const [path, after] of changes) {
    const before = await read(path);
    out.push({ path, action: after === null ? "delete" : before === null ? "create" : "modify", before, after });
  }
  return out;
}

function unifiedDiff(change: { path: string; before: string | null; after: string | null }): string {
  return createTwoFilesPatch(
    change.before === null ? "/dev/null" : `a/${change.path}`,
    change.after === null ? "/dev/null" : `b/${change.path}`,
    change.before ?? "",
    change.after ?? "",
    undefined,
    undefined,
    { context: 3 },
  ).replace(/^=+\n/, "");
}

/** Paths among `paths` that have uncommitted changes. Empty when the directory is not a Git work tree. */
function dirtyPaths(repoPath: string, paths: string[]): string[] {
  if (!Bun.which("git") || paths.length === 0) return [];
  const status = Bun.spawnSync(["git", "-C", repoPath, "status", "--porcelain", "-z", "--", ...paths], { stderr: "ignore" });
  if (status.exitCode !== 0) return [];
  return status.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
}

export async function fixCommand(flags: FixFlags, io: Io): Promise<number> {
  const format = flags.format ?? "human";
  if (format !== "human" && format !== "json") throw new UsageError(`--format must be human or json, got ${JSON.stringify(format)}`);
  if (flags.recipe?.length !== 1) throw new UsageError("lr fix needs exactly one --recipe <id>");
  if (flags.apply && flags["dry-run"]) throw new UsageError("Use either --dry-run or --apply, not both");
  const recipeId = flags.recipe[0] as string;
  const apply = flags.apply === true;

  if (apply && isRemoteReference(flags.repo)) {
    throw new UsageError(
      "--apply needs a local checkout: lr never writes to a remote repository. Use --dry-run to see the fix; clone the repository to apply it.",
    );
  }
  const { repoPath, workspace, options, dispose } = await prepareTarget(flags, io);
  try {
    return await fixPrepared(flags, io, { repoPath, workspace, options, recipeId, apply, format });
  } finally {
    await dispose();
  }
}

type Prepared = Pick<Awaited<ReturnType<typeof prepareTarget>>, "repoPath" | "workspace" | "options"> & {
  recipeId: string;
  apply: boolean;
  format: string;
};

async function fixPrepared(flags: FixFlags, io: Io, { repoPath, workspace, options, recipeId, apply, format }: Prepared): Promise<number> {
  requireKnownRecipes(workspace, [recipeId]);
  const result: FixResult = await generateFix({ ...options, recipeId });
  const c = painter(io.color);

  const emitJson = (extra: Record<string, unknown>) =>
    io.out(JSON.stringify({ schemaVersion: SCHEMA_VERSION, command: "fix", recipeId, status: result.status, ...extra }, null, 2));

  if (result.status !== "fixed") {
    const explanation =
      result.status === "not_failing"
        ? `Nothing to fix: "${recipeId}" reports ${result.outcome.status}${result.outcome.error ? ` (${result.outcome.error.message})` : ""}.`
        : result.status === "no_fix"
          ? `"${recipeId}" fails (${result.outcome.message}) but the recipe does not implement a fix.`
          : result.status === "skipped"
            ? `"${recipeId}" cannot be evaluated here: it needs ${result.skipped.missingInputs?.join(", ") ?? result.skipped.dependency}. Supply it with --context${result.skipped.missingInputs?.includes("external") ? " or --allow-network" : ""}.`
            : result.reason;
    if (format === "json") emitJson({ applied: false, reason: explanation, changes: [] });
    else if (result.status === "rejected") io.err(`${c.magenta("fix rejected")}  ${explanation}`);
    else io.out(explanation);
    return result.status === "rejected" || result.status === "skipped" ? EXIT.errors : EXIT.ok;
  }

  const changes = await describeChanges(result.changes, async (path) =>
    (await options.content.has(path)) ? options.content.read(path) : null,
  );
  const diff = changes.map(unifiedDiff).join("");

  if (apply && !flags.force) {
    const dirty = dirtyPaths(
      repoPath,
      changes.map((change) => change.path),
    );
    if (dirty.length > 0) {
      throw new UsageError(
        `Refusing to apply: ${dirty.join(", ")} ${dirty.length === 1 ? "has" : "have"} uncommitted changes. Commit or stash them first, or pass --force.`,
      );
    }
  }
  if (apply) {
    for (const change of changes) {
      const target = join(repoPath, change.path);
      if (change.after === null) {
        await rm(target, { force: true });
      } else {
        await mkdir(dirname(target), { recursive: true });
        await Bun.write(target, change.after);
      }
    }
  }

  if (format === "json") {
    emitJson({
      applied: apply,
      title: result.title,
      body: result.body,
      changes: changes.map(({ path, action, after }) => ({ path, action, content: after })),
      diff,
    });
  } else {
    io.out(c.bold(result.title));
    io.out("");
    io.out(result.body);
    io.out("");
    for (const line of diff.trimEnd().split("\n")) {
      io.out(
        line.startsWith("+") && !line.startsWith("+++")
          ? c.green(line)
          : line.startsWith("-") && !line.startsWith("---")
            ? c.red(line)
            : line,
      );
    }
    io.out("");
    const files = changes.map((change) => `${change.action} ${change.path}`).join(", ");
    io.out(
      apply
        ? c.green(`Applied to ${repoPath}: ${files}`)
        : c.dim(
            `Dry run — nothing was written (${files}). The fix was verified: with it applied, "${recipeId}" passes. Use --apply to write it.`,
          ),
    );
  }
  return EXIT.ok;
}
