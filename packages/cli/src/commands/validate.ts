import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CatalogIssue } from "@lanterna-rubra/core";
import { referencedTemplates } from "@lanterna-rubra/declarative";
import { parse as parseYaml } from "yaml";
import { EXIT, type Io, painter, SCHEMA_VERSION, UsageError } from "../io.ts";
import { CONFIG_FILE, loadWorkspace, requireControlRepo } from "../workspace.ts";

export interface ValidationIssue {
  severity: "error" | "warning";
  code: CatalogIssue["code"] | "invalid_config" | "missing_template" | "dependencies_not_installed";
  message: string;
  file?: string;
  recipeId?: string;
}

async function validateConfig(root: string): Promise<ValidationIssue[]> {
  const issue = (message: string): ValidationIssue[] => [
    { severity: "error", code: "invalid_config", file: CONFIG_FILE, message: `${CONFIG_FILE}: ${message}` },
  ];
  let data: unknown;
  try {
    data = parseYaml(await Bun.file(join(root, CONFIG_FILE)).text());
  } catch (error) {
    return issue(`not valid YAML: ${(error as Error).message.split("\n")[0]}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return issue("must be a mapping with apiVersion and kind");
  const config = data as Record<string, unknown>;
  if (config.apiVersion !== "lanterna-rubra/v1")
    return issue(`apiVersion must be "lanterna-rubra/v1", got ${JSON.stringify(config.apiVersion)}`);
  if (config.kind !== "Config") return issue(`kind must be "Config", got ${JSON.stringify(config.kind)}`);
  return [];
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
  const issues: ValidationIssue[] = [...(await validateConfig(root)), ...workspace.catalog.issues];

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
  const standard = workspace.catalog.entries.length - local.length;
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
            file: entry.file ?? null,
            digest: entry.digest,
            dependsOn: entry.recipe.dependsOn,
            inputs: entry.recipe.inputs,
            hasFix: entry.recipe.fix !== undefined,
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
    const counted = `${local.length} recipe${local.length === 1 ? "" : "s"} in ${root}, ${standard} from the standard catalog`;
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
