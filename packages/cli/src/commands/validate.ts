import { existsSync } from "node:fs";
import { join } from "node:path";

import { type CatalogIssue, PACKAGE_NAME, SDK_PACKAGE, sdkIncludes, statedSdk } from "@lanterna-rubra/core";
import { ConfigurationError, type GovernanceCode, parseConfiguration, referencedTemplates } from "@lanterna-rubra/declarative";
import { standardTemplates } from "@lanterna-rubra/standard-catalog";

import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";
import { SDK_RANGE } from "../scaffold.ts";
import { VERSION } from "../version.ts";
import { CONFIG_FILE, loadWorkspace, requireRoot, sdkInstalled } from "../workspace.ts";

export interface ValidationIssue {
  severity: "error" | "warning";
  code:
    | CatalogIssue["code"]
    | GovernanceCode
    | "invalid_config"
    | "invalid_package"
    | "missing_template"
    | "dependencies_not_installed"
    | "recipe_not_applied";
  message: string;
  file?: string;
  recipeId?: string;
}

async function validateConfig(root: string): Promise<ValidationIssue[]> {
  try {
    parseConfiguration(await Bun.file(join(root, CONFIG_FILE)).text(), CONFIG_FILE);
    return [];
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    return error.issues.map((item) => ({
      severity: "error",
      code: "invalid_config",
      file: CONFIG_FILE,
      message: `${CONFIG_FILE}${item.path ? ` ${item.path}` : ""}: ${item.message}`,
    }));
  }
}

/**
 * What a package of recipes must be for a control repo to name it and get its recipes: a name
 * and a version to be installed under, recipes, and a published form that contains them.
 */
async function validatePackage(root: string, recipes: number): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = [];
  const problem = (severity: ValidationIssue["severity"], message: string): void => {
    issues.push({ severity, code: "invalid_package", file: "package.json", message: `package.json: ${message}` });
  };
  const manifest = (await Bun.file(join(root, "package.json")).json()) as Record<string, unknown>;
  if (typeof manifest.name !== "string" || !PACKAGE_NAME.test(manifest.name)) {
    problem("error", `"name" must be the name the package is published under, for example "@your-scope/recipes-node"`);
  }
  if (typeof manifest.version !== "string" || manifest.version === "") problem("error", `"version" is missing`);
  if (recipes === 0) problem("error", "the package has no recipes under recipes/, and a control repo that names it would be refused");
  // `files` decides what is published. A package whose recipes stay behind installs as an empty one.
  if (Array.isArray(manifest.files)) {
    const listed = manifest.files.filter((item): item is string => typeof item === "string").map((item) => item.replace(/^\.\//, ""));
    const covers = (directory: string) =>
      listed.some((item) => item === directory || item.startsWith(`${directory}/`) || item === "*" || item === "**");
    if (!covers("recipes")) problem("error", `"files" leaves out recipes/, so the published package would have no recipes`);
    if (existsSync(join(root, "templates")) && !covers("templates")) {
      problem("error", `"files" leaves out templates/, so the fixes of the published package would find no templates`);
    }
  }
  // The versions of the recipe SDK the package works with: an installation holds it to them
  // before it loads a recipe, and one that says nothing is taken on trust.
  const sdk = statedSdk(manifest);
  if (sdk === undefined) {
    problem(
      "warning",
      `"peerDependencies" does not name ${SDK_PACKAGE}: say which versions of the recipe SDK the package works with, for example "${SDK_RANGE}". An installation checks that before it loads the recipes`,
    );
  } else if (!sdkIncludes(sdk, VERSION)) {
    problem(
      "warning",
      `the package says it works with ${SDK_PACKAGE} ${sdk}, which leaves out this lr (${VERSION}): an installation at this version would refuse it`,
    );
  }
  // A template of the product's name: the build of whoever names the package fails on it.
  for await (const path of new Bun.Glob("**/*").scan({ cwd: join(root, "templates"), onlyFiles: true })) {
    const name = path.replaceAll("\\", "/");
    if (!(name in standardTemplates)) continue;
    issues.push({
      severity: "error",
      code: "duplicate_template",
      file: `templates/${name}`,
      message: `templates/${name}: "${name}" is a template of the standard catalog, and a package may not replace it. Give it a name of its own.`,
    });
  }
  for (const directory of ["policies", "exemptions"]) {
    if (existsSync(join(root, directory))) {
      issues.push({
        severity: "warning",
        code: "invalid_package",
        file: directory,
        message: `${directory}/: a package of recipes has no ${directory}; they are read from a control repo only`,
      });
    }
  }
  return issues;
}

/** Template names a code recipe renders, as far as they are written as literals. */
function templatesInSource(source: string): string[] {
  return [...source.matchAll(/templates\s*\.\s*render\(\s*(["'`])([^"'`$]+)\1/g)].map((match) => match[2] as string);
}

export async function validateCommand(flags: { "control-repo"?: string; format?: string }, io: Io): Promise<number> {
  const format = flags.format ?? "human";
  if (format !== "human" && format !== "json") throw new UsageError(`--format must be human or json, got ${JSON.stringify(format)}`);

  const found = requireRoot(io.cwd, flags["control-repo"]);
  const { root } = found;
  const workspace = await loadWorkspace(root);
  const own = workspace.catalog.entries.filter((entry) => entry.origin === "local").length;
  const issues: ValidationIssue[] = [
    ...(found.kind === "package" ? await validatePackage(root, own) : await validateConfig(root)),
    // A control repo's recipe may replace a standard one. A package's may not: the build of
    // whoever names the package fails on it, so here it is an error and not a remark.
    ...workspace.catalog.issues.map((issue) =>
      found.kind === "package" && issue.code === "shadows_standard"
        ? {
            ...issue,
            severity: "error" as const,
            message: `Recipe id "${issue.recipeId}" in ${issue.file} is the id of a standard recipe, and a package may not replace one. Give it an id of its own.`,
          }
        : issue,
    ),
    ...workspace.governance.issues,
  ];

  // A code recipe that cannot resolve the SDK usually means nobody ran the install.
  const unresolved = issues.some(
    (issue) => issue.code === "load_failed" && /Could not resolve|Cannot find (module|package)/i.test(issue.message),
  );
  if (unresolved && !sdkInstalled(root)) {
    issues.push({
      severity: "error",
      code: "dependencies_not_installed",
      message: `The recipe SDK is not installed in ${root}. Run \`bun install\` there, then validate again.`,
    });
  }

  // Every template a fix renders must be there to render: the control repo's own recipes, and
  // those of the packages it names — whose templates are the package's, the control repo's, or
  // the product's. A recipe of a package is read as it will run: bundled.
  for (const entry of workspace.catalog.entries) {
    if (entry.origin === "standard" || entry.file === undefined) continue;
    const source = entry.origin === "local" ? await Bun.file(join(root, entry.file)).text() : (entry.source ?? "");
    const names = entry.kind === "yaml" ? referencedTemplates(source, entry.file) : templatesInSource(source);
    for (const name of new Set(names)) {
      if ((await workspace.templates.get(name)) !== undefined) continue;
      issues.push({
        severity: "error",
        code: "missing_template",
        recipeId: entry.recipe.id,
        file: entry.file,
        message:
          entry.origin === "local"
            ? `${entry.file}: the fix renders template "${name}", which is not in templates/`
            : `${entry.file}: the fix renders template "${name}", which is in neither the templates/ of the package ${entry.package?.name} nor those of this control repo`,
      });
    }
  }

  const local = workspace.catalog.entries.filter((entry) => entry.origin === "local");

  // A recipe of the organization's own that no policy mentions is never evaluated: usually an oversight.
  if (workspace.governance.hasPolicies) {
    const mentioned = new Set(workspace.governance.policies.flatMap((policy) => policy.recipes.map((entry) => entry.id)));
    const needed = new Set(workspace.catalog.recipes.filter((recipe) => mentioned.has(recipe.id)).flatMap((recipe) => recipe.dependsOn));
    for (const entry of local) {
      if (mentioned.has(entry.recipe.id) || needed.has(entry.recipe.id)) continue;
      issues.push({
        severity: "warning",
        code: "recipe_not_applied",
        recipeId: entry.recipe.id,
        file: entry.file,
        message: `${entry.file ?? entry.recipe.id}: no policy mentions recipe "${entry.recipe.id}", so it is not evaluated anywhere (lr policy new <name> --recipe ${entry.recipe.id})`,
      });
    }
  }
  const standard = workspace.catalog.entries.filter((entry) => entry.origin === "standard").length;
  const fromPackages = workspace.catalog.entries.filter((entry) => entry.origin === "package");
  const packageNames = [...new Set(fromPackages.map((entry) => `${entry.package?.name}@${entry.package?.version}`))].sort();
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");

  if (format === "json") {
    io.out(
      JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          command: "validate",
          kind: found.kind === "package" ? "package" : "control-repo",
          controlRepo: root,
          valid: errors.length === 0,
          recipes: workspace.catalog.entries.map((entry) => ({
            id: entry.recipe.id,
            version: entry.recipe.version,
            kind: entry.kind,
            origin: entry.origin,
            package: entry.package ?? null,
            file: entry.file ?? null,
            digest: entry.digest,
            dependsOn: entry.recipe.dependsOn,
            inputs: entry.recipe.inputs,
            hasFix: entry.recipe.fix !== undefined,
          })),
          policies: workspace.governance.policies.map((policy) => ({
            name: policy.name,
            priority: policy.priority,
            file: policy.file ?? null,
            selector: policy.selector,
            recipes: policy.recipes.map((entry) => ({
              id: entry.id,
              enforcement: entry.enforcement,
              params: entry.params ?? null,
              weight: entry.weight ?? null,
              fixMode: entry.fixMode ?? "manual",
            })),
          })),
          implicitPolicy: !workspace.governance.hasPolicies,
          exemptions: workspace.governance.exemptions.map((exemption) => ({
            id: exemption.id,
            recipe: exemption.recipe,
            repos: exemption.repos,
            reason: exemption.reason,
            ticket: exemption.ticket ?? null,
            expires: exemption.expires ?? null,
            permanent: exemption.permanent,
            file: exemption.file ?? null,
          })),
          issues,
        },
        null,
        2,
      ),
    );
  } else {
    const c = painter(io.color);
    // A cycle is one problem, though every recipe in it carries the issue.
    const distinct = (list: ValidationIssue[]) => [...new Set(list.map((issue) => issue.message))];
    const indent = (message: string) => message.replaceAll("\n", "\n         ");
    for (const message of distinct(errors)) io.err(`${c.red("error")}    ${indent(message)}`);
    for (const message of distinct(warnings)) io.err(`${c.yellow("warning")}  ${indent(message)}`);
    if (issues.length > 0) io.err("");
    const plural = (count: number, noun: string, many = `${noun}s`) => `${count} ${count === 1 ? noun : many}`;
    const { policies, exemptions, hasPolicies } = workspace.governance;
    const governed = hasPolicies
      ? `${plural(policies.length, "policy", "policies")}${exemptions.length > 0 ? `, ${plural(exemptions.length, "exemption")}` : ""}`
      : `no policies (every recipe is enforced everywhere)${exemptions.length > 0 ? `, ${plural(exemptions.length, "exemption")}` : ""}`;
    const packaged =
      fromPackages.length === 0
        ? ""
        : `, ${fromPackages.length} from ${packageNames.length === 1 ? "the package" : "packages"} ${packageNames.join(", ")}`;
    const counted =
      found.kind === "package"
        ? `${local.length} recipe${local.length === 1 ? "" : "s"} in the package ${found.package?.name ?? root}${found.package?.version ? `@${found.package.version}` : ""}`
        : `${local.length} recipe${local.length === 1 ? "" : "s"} in ${root}, ${standard} from the standard catalog${packaged}; ${governed}`;
    if (errors.length === 0) {
      io.out(
        `${c.green("Valid.")} ${counted}${warnings.length > 0 ? `, ${warnings.length} warning${warnings.length === 1 ? "" : "s"}` : ""}.`,
      );
    } else {
      const count = new Set(errors.map((issue) => issue.message)).size;
      io.out(`${c.red(`${count} problem${count === 1 ? "" : "s"}`)} — ${counted}.`);
    }
  }
  return errors.length === 0 ? EXIT.ok : EXIT.failures;
}
