import { existsSync } from "node:fs";
import { join } from "node:path";

import type { CatalogIssue } from "@lanterna-rubra/core";
import { ConfigurationError, type GovernanceCode, parseConfiguration, referencedTemplates } from "@lanterna-rubra/declarative";

import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";
import { CONFIG_FILE, loadWorkspace, requireControlRepo } from "../workspace.ts";

export interface ValidationIssue {
  severity: "error" | "warning";
  code: CatalogIssue["code"] | GovernanceCode | "invalid_config" | "missing_template" | "dependencies_not_installed" | "recipe_not_applied";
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

/** Template names a code recipe renders, as far as they are written as literals. */
function templatesInSource(source: string): string[] {
  return [...source.matchAll(/templates\s*\.\s*render\(\s*(["'`])([^"'`$]+)\1/g)].map((match) => match[2] as string);
}

export async function validateCommand(flags: { "control-repo"?: string; format?: string }, io: Io): Promise<number> {
  const format = flags.format ?? "human";
  if (format !== "human" && format !== "json") throw new UsageError(`--format must be human or json, got ${JSON.stringify(format)}`);

  const root = requireControlRepo(io.cwd, flags["control-repo"]);
  const workspace = await loadWorkspace(root);
  const issues: ValidationIssue[] = [...(await validateConfig(root)), ...workspace.catalog.issues, ...workspace.governance.issues];

  // A code recipe that cannot resolve the SDK usually means nobody ran the install.
  const unresolved = issues.some(
    (issue) => issue.code === "load_failed" && /Could not resolve|Cannot find (module|package)/i.test(issue.message),
  );
  if (unresolved && !existsSync(join(root, "node_modules", "@lanterna-rubra", "sdk"))) {
    issues.push({
      severity: "error",
      code: "dependencies_not_installed",
      message: `The recipe SDK is not installed in ${root}. Run \`bun install\` there, then validate again.`,
    });
  }

  for (const entry of workspace.catalog.entries) {
    if (entry.origin !== "local" || entry.file === undefined) continue;
    const source = await Bun.file(join(root, entry.file)).text();
    const names = entry.kind === "yaml" ? referencedTemplates(source, entry.file) : templatesInSource(source);
    for (const name of new Set(names)) {
      if ((await workspace.templates.get(name)) !== undefined) continue;
      issues.push({
        severity: "error",
        code: "missing_template",
        recipeId: entry.recipe.id,
        file: entry.file,
        message: `${entry.file}: the fix renders template "${name}", which is not in templates/`,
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
    const counted = `${local.length} recipe${local.length === 1 ? "" : "s"} in ${root}, ${standard} from the standard catalog${packaged}; ${governed}`;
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
