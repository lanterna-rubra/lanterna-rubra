import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isSeq, parseDocument } from "yaml";

import { EXIT, type Io, painter, UsageError } from "../io.ts";
import { CHANGELOG_TEMPLATE, DEFAULT_TEMPLATE, packageTemplate, recipeFiles } from "../scaffold.ts";
import { loadWorkspace, requireRoot } from "../workspace.ts";
import { writeFiles } from "./init.ts";

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

const BASELINE = "policies/baseline.yml";

/**
 * Add a recipe to the baseline policy `lr init` wrote, as advisory: evaluated and shown, and
 * outside the score until someone decides it should count. Comments and layout of the file are
 * kept. Returns false — and changes nothing — when the file is not there or not what is expected.
 */
function addToBaseline(root: string, id: string): boolean {
  const file = join(root, BASELINE);
  if (!existsSync(file)) return false;
  const document = parseDocument(readFileSync(file, "utf8"));
  const recipes = document.getIn(["spec", "recipes"], true);
  if (document.errors.length > 0 || document.get("kind") !== "Policy" || !isSeq(recipes)) return false;
  recipes.add(document.createNode({ id, enforcement: "advisory" }));
  writeFileSync(file, document.toString({ lineWidth: 0 }));
  return true;
}

export async function recipeNewCommand(flags: { yaml?: boolean; "control-repo"?: string }, positionals: string[], io: Io): Promise<number> {
  const id = positionals[0];
  if (id === undefined || positionals.length !== 1)
    throw new UsageError("lr recipe new needs exactly one recipe id, for example: lr recipe new codeowners-exists");
  if (!ID.test(id))
    throw new UsageError(
      `Invalid recipe id ${JSON.stringify(id)}: use kebab-case (lowercase letters, digits and dashes), for example "readme-exists"`,
    );

  const { root, kind: where, package: own } = requireRoot(io.cwd, flags["control-repo"]);
  const { catalog, governance } = await loadWorkspace(root);
  const existing = catalog.entries.find((entry) => entry.recipe.id === id);
  if (existing) {
    throw new UsageError(
      existing.origin === "standard"
        ? `"${id}" is already a recipe in the standard catalog. Choose another id — or, to replace the standard recipe on purpose, create recipes/${id}/ by hand.`
        : existing.origin === "package"
          ? `"${id}" is already a recipe of the package ${existing.package?.name}. Choose another id — or, to replace the package's recipe on purpose, create recipes/${id}/ by hand.`
          : `Recipe "${id}" already exists (${existing.file})`,
    );
  }
  for (const taken of [`recipes/${id}`, `recipes/${id}.yml`, `recipes/${id}.yaml`, `recipes/${id}.ts`]) {
    if (existsSync(join(root, taken))) throw new UsageError(`${taken} already exists`);
  }

  const kind = flags.yaml ? "yaml" : "code";
  // In a package of recipes the template carries the package's subject: template names are
  // shared by every package a control repo names.
  const template = where === "package" ? packageTemplate(own?.name) : DEFAULT_TEMPLATE;
  const files = recipeFiles({ id, template }, kind);
  // The scaffold's fix renders this template; create it only if there is none.
  if (!existsSync(join(root, "templates", template))) files[`templates/${template}`] = CHANGELOG_TEMPLATE;
  await writeFiles(root, files);

  const c = painter(io.color);
  io.out(`${c.green("Created recipe")} ${c.bold(id)} (${kind === "yaml" ? "declarative" : "TypeScript"})`);
  for (const path of Object.keys(files).sort()) io.out(c.dim(`  ${path}`));
  io.out("");
  io.out(`It works as generated — it checks for a CHANGELOG.md. Replace the rule with your own, then:`);
  io.out(`  lr test ${id}`);
  io.out("");
  if (where === "package") {
    io.out("It is part of the package from its next version. Whoever names the package decides, in a policy, where it applies.");
  } else if (!governance.hasPolicies) {
    io.out("This control repo has no policies, so the recipe is enforced on every repository.");
  } else if (addToBaseline(root, id)) {
    io.out(`Added to ${BASELINE} as advisory: evaluated and shown, outside the score.`);
    io.out("When it should count, change its enforcement to enforced.");
  } else {
    io.out("No policy applies it yet. When it is ready to be seen:");
    io.out(`  lr policy new <name> --recipe ${id}`);
  }
  return EXIT.ok;
}
