import { existsSync } from "node:fs";
import { join } from "node:path";

import { EXIT, type Io, painter, UsageError } from "../io.ts";
import { CHANGELOG_TEMPLATE, recipeFiles } from "../scaffold.ts";
import { loadWorkspace, requireControlRepo } from "../workspace.ts";
import { writeFiles } from "./init.ts";

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export async function recipeNewCommand(flags: { yaml?: boolean; "control-repo"?: string }, positionals: string[], io: Io): Promise<number> {
  const id = positionals[0];
  if (id === undefined || positionals.length !== 1)
    throw new UsageError("lr recipe new needs exactly one recipe id, for example: lr recipe new codeowners-exists");
  if (!ID.test(id))
    throw new UsageError(
      `Invalid recipe id ${JSON.stringify(id)}: use kebab-case (lowercase letters, digits and dashes), for example "readme-exists"`,
    );

  const root = requireControlRepo(io.cwd, flags["control-repo"]);
  const { catalog } = await loadWorkspace(root);
  const existing = catalog.entries.find((entry) => entry.recipe.id === id);
  if (existing) {
    throw new UsageError(
      existing.origin === "standard"
        ? `"${id}" is already a recipe in the standard catalog. Choose another id — or, to replace the standard recipe on purpose, create recipes/${id}/ by hand.`
        : `Recipe "${id}" already exists (${existing.file})`,
    );
  }
  for (const taken of [`recipes/${id}`, `recipes/${id}.yml`, `recipes/${id}.yaml`, `recipes/${id}.ts`]) {
    if (existsSync(join(root, taken))) throw new UsageError(`${taken} already exists`);
  }

  const kind = flags.yaml ? "yaml" : "code";
  const files = recipeFiles({ id }, kind);
  // The scaffold's fix renders this template; create it only if the organization has none.
  if (!existsSync(join(root, "templates/changelog.md.hbs"))) files["templates/changelog.md.hbs"] = CHANGELOG_TEMPLATE;
  await writeFiles(root, files);

  const c = painter(io.color);
  io.out(`${c.green("Created recipe")} ${c.bold(id)} (${kind === "yaml" ? "declarative" : "TypeScript"})`);
  for (const path of Object.keys(files).sort()) io.out(c.dim(`  ${path}`));
  io.out("");
  io.out(`It works as generated — it checks for a CHANGELOG.md. Replace the rule with your own, then:`);
  io.out(`  lr test ${id}`);
  return EXIT.ok;
}
