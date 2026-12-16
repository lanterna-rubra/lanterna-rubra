import { existsSync } from "node:fs";
import { join } from "node:path";

import { EXIT, type Io, painter, UsageError } from "../io.ts";
import { policyFile } from "../scaffold.ts";
import { loadWorkspace, requireControlRepo } from "../workspace.ts";
import { writeFiles } from "./init.ts";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface PolicyNewFlags {
  recipe?: string[];
  priority?: string;
  enforcement?: string;
  "control-repo"?: string;
}

/**
 * Write a policy to start from. Without `--recipe` it takes the recipes no policy mentions yet,
 * which is where a new recipe begins its life: advisory, visible, not yet counted.
 */
export async function policyNewCommand(flags: PolicyNewFlags, positionals: string[], io: Io): Promise<number> {
  const name = positionals[0];
  if (name === undefined || positionals.length !== 1)
    throw new UsageError("lr policy new needs exactly one name, for example: lr policy new tier1-services");
  if (!NAME.test(name)) throw new UsageError(`Invalid policy name ${JSON.stringify(name)}: use lowercase letters, digits and dashes`);
  const enforcement = flags.enforcement ?? "advisory";
  if (enforcement !== "advisory" && enforcement !== "enforced")
    throw new UsageError(`--enforcement must be advisory or enforced, got ${JSON.stringify(enforcement)}`);

  const root = requireControlRepo(io.cwd, flags["control-repo"]);
  const file = `policies/${name}.yml`;
  if (existsSync(join(root, file))) throw new UsageError(`${file} already exists`);
  const { catalog, governance } = await loadWorkspace(root);
  if (governance.policies.some((policy) => policy.name === name)) throw new UsageError(`A policy named "${name}" already exists`);

  const known = new Set(catalog.recipes.map((recipe) => recipe.id));
  let recipes = flags.recipe ?? [];
  for (const id of recipes) {
    if (!known.has(id)) throw new UsageError(`Unknown recipe "${id}". Known recipes: ${[...known].sort().join(", ") || "(none)"}`);
  }
  if (recipes.length === 0) {
    const mentioned = new Set(governance.policies.flatMap((policy) => policy.recipes.map((entry) => entry.id)));
    recipes = [...known].filter((id) => !mentioned.has(id)).sort();
    if (recipes.length === 0) {
      throw new UsageError("Every recipe is already mentioned by a policy. Name the recipes this one is about with --recipe <id>.");
    }
  }

  let priority: number;
  if (flags.priority !== undefined) {
    priority = Number(flags.priority);
    if (!Number.isInteger(priority) || priority < 0)
      throw new UsageError(`--priority must be a whole number, 0 or more, got ${JSON.stringify(flags.priority)}`);
  } else {
    // Above everything there is, so that what it says is what happens.
    priority = governance.policies.length === 0 ? 0 : Math.max(...governance.policies.map((policy) => policy.priority)) + 10;
  }

  await writeFiles(root, { [file]: policyFile({ name, priority, entries: recipes.map((id) => ({ id, enforcement })) }) });
  const c = painter(io.color);
  io.out(
    `${c.green("Created policy")} ${c.bold(name)} (priority ${priority}, ${recipes.length} recipe${recipes.length === 1 ? "" : "s"}, ${enforcement})`,
  );
  io.out(c.dim(`  ${file}`));
  io.out("");
  io.out("It applies to every repository as written. Narrow it with a selector, then:");
  io.out("  lr validate");
  return EXIT.ok;
}
