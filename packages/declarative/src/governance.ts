/**
 * The `Policy` and `Exemption` kinds of a control repo (SPEC §7.1, §7.3): their schemas, reading
 * them from `policies/` and `exemptions/`, and every check that can be made before a run.
 *
 * `lr validate` and the server's catalog build call the same functions, so what one accepts the
 * other accepts.
 */
import { join } from "node:path";

import {
  daysBetween,
  ENFORCEMENTS,
  type Exemption,
  exemptionIdentity,
  FIX_MODES,
  isCalendarDay,
  type Policy,
  type PolicyEntry,
  type Recipe,
  RECIPE_REFERENCE,
  type Selector,
} from "@lanterna-rubra/core";
import { isMap, isScalar, LineCounter, type Node, parseAllDocuments } from "yaml";
import { z } from "zod";

import { API_VERSION } from "./schema.ts";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A recipe as a policy or an exemption names it: one of the control repo's own by its id, a package's by its namespace as well. */
const RECIPE_ID = RECIPE_REFERENCE;
const scalar = z.union([z.string(), z.number(), z.boolean()]);

const selector = z
  .strictObject({
    attributes: z
      .record(z.string().min(1), z.union([scalar, z.array(scalar).min(1)]))
      .optional()
      .describe("Every attribute must match. A list means any of its values."),
    exclude: z
      .array(z.strictObject({ repo: z.string().min(1).describe("<provider>:<owner>/<name>; globs are allowed.") }))
      .optional()
      .describe("Repositories that are left out whatever their attributes."),
  })
  .describe("Which repositories this is about. Empty means all of them.");

const policyEntry = z.strictObject({
  id: z.string().regex(RECIPE_ID, "must be a recipe id").describe("The recipe."),
  enforcement: z
    .enum(ENFORCEMENTS)
    .describe("off: not evaluated. advisory: evaluated and shown, outside the score. enforced: counts in the score."),
  params: z.record(z.string(), z.unknown()).optional().describe("Parameters, validated against the recipe's own schema."),
  weight: z.number().positive().optional().describe("Replaces the weight that follows from the recipe's severity."),
  fix: z.strictObject({ mode: z.enum(FIX_MODES).describe("Recorded now; fixes arrive in a later version.") }).optional(),
});

export const policyDocument = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Policy"),
  metadata: z.strictObject({
    name: z.string().regex(NAME, "must be lowercase letters, digits and dashes").describe("Unique among the control repo's policies."),
    priority: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(0)
      .describe("Where two matching policies mention the same recipe, the one with the higher priority decides."),
    description: z.string().optional(),
  }),
  spec: z.strictObject({
    selector: selector.prefault({}),
    recipes: z.array(policyEntry).min(1),
  }),
});

export const exemptionDocument = z.strictObject({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Exemption"),
  metadata: z
    .strictObject({
      name: z
        .string()
        .regex(NAME, "must be lowercase letters, digits and dashes")
        .describe("Keeps the exemption's identity when its target changes."),
    })
    .optional(),
  spec: z.strictObject({
    recipe: z.string().regex(RECIPE_ID, "must be a recipe id"),
    repos: z
      .union([z.array(z.string().min(1)).min(1), selector])
      .describe("A list of <provider>:<owner>/<name> references (globs allowed), or a selector."),
    reason: z.string().trim().min(1, "say why the repository is excused").describe("Why. Shown wherever the exemption is."),
    ticket: z.string().optional(),
    expires: z
      .union([z.string(), z.date()])
      .optional()
      .describe("The last day the exemption applies, YYYY-MM-DD. Required unless permanent."),
    permanent: z.boolean().default(false).describe("No expiry. Reported separately."),
  }),
});

export type PolicyDocument = z.infer<typeof policyDocument>;
export type ExemptionDocument = z.infer<typeof exemptionDocument>;

export type GovernanceCode =
  | "invalid_policy"
  | "invalid_exemption"
  | "duplicate_policy"
  | "priority_tie"
  | "unknown_recipe"
  | "invalid_params"
  | "dependency_off"
  | "duplicate_exemption"
  | "exemption_too_long"
  | "exemption_expired"
  | "auto_without_fix";

export interface GovernanceIssue {
  severity: "error" | "warning";
  code: GovernanceCode;
  message: string;
  file?: string;
  recipeId?: string;
}

export interface Governance {
  policies: Policy[];
  exemptions: Exemption[];
  /** False when the control repo has no policy file at all: the implicit policy applies. */
  hasPolicies: boolean;
  issues: GovernanceIssue[];
}

type Path = Array<string | number>;

function formatPath(path: ReadonlyArray<PropertyKey>): string {
  return path.reduce<string>(
    (out, segment) => (typeof segment === "number" ? `${out}[${segment}]` : out === "" ? String(segment) : `${out}.${String(segment)}`),
    "",
  );
}

interface ParsedFile<T> {
  documents: Array<{ value: T; line: number }>;
  issues: string[];
}

/** Every document of a YAML file, validated against a schema. Problems come with file, line and path. */
function parseFile<S extends z.ZodType>(text: string, file: string, schema: S, kind: string): ParsedFile<z.infer<S>> {
  const lineCounter = new LineCounter();
  const out: ParsedFile<z.infer<S>> = { documents: [], issues: [] };
  for (const yaml of parseAllDocuments(text, { lineCounter })) {
    if (yaml.errors.length > 0) {
      for (const error of yaml.errors) {
        out.issues.push(`${file}${error.linePos ? `:${error.linePos[0].line}` : ""}: ${error.message.split("\n")[0]}`);
      }
      continue;
    }
    if (yaml.contents === null) continue;
    const lineAt = (path: Path, key?: string): number | undefined => {
      for (let length = path.length; length >= 0; length--) {
        const node = (length === 0 ? yaml.contents : yaml.getIn(path.slice(0, length), true)) as Node | null | undefined;
        if (!node?.range) continue;
        if (key !== undefined && length === path.length && isMap(node)) {
          const pair = node.items.find((item) => isScalar(item.key) && item.key.value === key);
          const keyRange = (pair?.key as Node | undefined)?.range;
          if (keyRange) return lineCounter.linePos(keyRange[0]).line;
        }
        return lineCounter.linePos(node.range[0]).line;
      }
      return undefined;
    };
    const say = (path: Path, message: string, key?: string) => {
      const line = lineAt(path, key);
      const where = formatPath(key === undefined ? path : [...path, key]);
      out.issues.push(`${file}${line !== undefined ? `:${line}` : ""}${where ? ` ${where}` : ""}: ${message}`);
    };
    const raw = yaml.toJS() as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      say([], `must be a mapping with kind: ${kind}`);
      continue;
    }
    if ((raw as { kind?: unknown }).kind !== kind) {
      say(["kind"], `expected kind: ${kind}, got ${JSON.stringify((raw as { kind?: unknown }).kind ?? null)}`);
      continue;
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const path = issue.path as Path;
        if (issue.code === "unrecognized_keys") {
          for (const key of (issue as z.core.$ZodIssueUnrecognizedKeys).keys) say(path, "unknown field", key);
        } else {
          say(path, issue.message.replace(/^Invalid (input|option): /, ""));
        }
      }
      continue;
    }
    out.documents.push({ value: parsed.data, line: lineAt([]) ?? 1 });
  }
  return out;
}

/** The policies of one file. */
export function parsePolicies(text: string, file = "<inline>"): { policies: Policy[]; issues: GovernanceIssue[] } {
  const parsed = parseFile(text, file, policyDocument, "Policy");
  const policies = parsed.documents.map(({ value }): Policy => {
    const policy: Policy = {
      name: value.metadata.name,
      priority: value.metadata.priority,
      selector: value.spec.selector as Selector,
      recipes: value.spec.recipes.map((entry): PolicyEntry => {
        const out: PolicyEntry = { id: entry.id, enforcement: entry.enforcement };
        if (entry.params !== undefined) out.params = entry.params;
        if (entry.weight !== undefined) out.weight = entry.weight;
        if (entry.fix !== undefined) out.fixMode = entry.fix.mode;
        return out;
      }),
      file,
    };
    if (value.metadata.description !== undefined) policy.description = value.metadata.description;
    return policy;
  });
  return { policies, issues: parsed.issues.map((message) => ({ severity: "error", code: "invalid_policy", file, message })) };
}

/** The exemptions of one file. */
export function parseExemptions(text: string, file = "<inline>"): { exemptions: Exemption[]; issues: GovernanceIssue[] } {
  const parsed = parseFile(text, file, exemptionDocument, "Exemption");
  const issues: GovernanceIssue[] = parsed.issues.map((message) => ({ severity: "error", code: "invalid_exemption", file, message }));
  const exemptions: Exemption[] = [];
  for (const { value, line } of parsed.documents) {
    const spec = value.spec;
    const problem = (message: string) =>
      void issues.push({
        severity: "error",
        code: "invalid_exemption",
        file,
        recipeId: spec.recipe,
        // Like the schema's own issues: file, the line the document starts at, the path, the problem.
        message: `${file}:${line} ${message}`,
      });
    const expires = spec.expires instanceof Date ? spec.expires.toISOString().slice(0, 10) : spec.expires;
    if (expires !== undefined && !isCalendarDay(expires)) {
      problem(`spec.expires: ${JSON.stringify(expires)} is not a date; write it as YYYY-MM-DD`);
      continue;
    }
    if (expires === undefined && !spec.permanent) {
      problem("spec.expires: required — an exemption ends on a date, unless it says permanent: true");
      continue;
    }
    if (expires !== undefined && spec.permanent) {
      problem("spec: give either expires or permanent: true, not both");
      continue;
    }
    if (!Array.isArray(spec.repos) && Object.keys(spec.repos.attributes ?? {}).length === 0) {
      problem("spec.repos: a selector needs at least one attribute — to switch a recipe off everywhere, use a policy");
      continue;
    }
    const repos = spec.repos as string[] | Selector;
    const exemption: Exemption = {
      id: value.metadata?.name ?? exemptionIdentity(spec.recipe, repos),
      recipe: spec.recipe,
      repos,
      reason: spec.reason,
      permanent: spec.permanent,
      file,
    };
    if (spec.ticket !== undefined) exemption.ticket = spec.ticket;
    if (expires !== undefined) exemption.expires = expires;
    exemptions.push(exemption);
  }
  return { exemptions, issues };
}

export interface GovernanceRules {
  /** The catalog the policies and exemptions are about. */
  recipes: readonly Recipe[];
  /** The longest an exemption may still have to run, in days. */
  maxExemptionDays: number;
  /** The day the check is made, `YYYY-MM-DD`. */
  today: string;
}

/** Everything that can be wrong between policies, exemptions and the catalog. Reports all of it. */
export function validateGovernance(
  policies: readonly Policy[],
  exemptions: readonly Exemption[],
  rules: GovernanceRules,
): GovernanceIssue[] {
  const issues: GovernanceIssue[] = [];
  const byId = new Map(rules.recipes.map((recipe) => [recipe.id, recipe]));
  const at = (item: { file?: string }) => (item.file !== undefined ? `${item.file}: ` : "");

  const names = new Map<string, Policy>();
  for (const policy of policies) {
    const earlier = names.get(policy.name);
    if (earlier) {
      issues.push({
        severity: "error",
        code: "duplicate_policy",
        file: policy.file,
        message: `${at(policy)}policy "${policy.name}" is also defined in ${earlier.file ?? "another file"}`,
      });
    } else names.set(policy.name, policy);

    const off = new Set(policy.recipes.filter((entry) => entry.enforcement === "off").map((entry) => entry.id));
    const seen = new Set<string>();
    for (const entry of policy.recipes) {
      const base = { file: policy.file, recipeId: entry.id } as const;
      if (seen.has(entry.id)) {
        issues.push({
          severity: "error",
          code: "invalid_policy",
          ...base,
          message: `${at(policy)}policy "${policy.name}" lists recipe "${entry.id}" twice`,
        });
        continue;
      }
      seen.add(entry.id);
      const recipe = byId.get(entry.id);
      if (!recipe) {
        issues.push({
          severity: "error",
          code: "unknown_recipe",
          ...base,
          message: `${at(policy)}policy "${policy.name}" names recipe "${entry.id}", which is not in the catalog`,
        });
        continue;
      }
      if (entry.enforcement === "off") continue;
      // Nothing breaks: there is nothing to open. But whoever wrote it expects pull requests.
      if (entry.fixMode === "auto" && !recipe.fix) {
        issues.push({
          severity: "warning",
          code: "auto_without_fix",
          ...base,
          message: `${at(policy)}policy "${policy.name}" sets fix mode auto for recipe "${entry.id}", which has no fix: nothing will be opened for it`,
        });
      }
      if (entry.params !== undefined) {
        if (!recipe.params) {
          issues.push({
            severity: "error",
            code: "invalid_params",
            ...base,
            message: `${at(policy)}policy "${policy.name}" gives parameters to recipe "${entry.id}", which takes none`,
          });
        } else {
          let problems: string[] = [];
          try {
            const parsed = recipe.params.safeParse(entry.params);
            if (!parsed.success) {
              problems = parsed.error.issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`);
            }
          } catch (error) {
            problems = [(error as Error).message];
          }
          if (problems.length > 0) {
            issues.push({
              severity: "error",
              code: "invalid_params",
              ...base,
              message: `${at(policy)}policy "${policy.name}", recipe "${entry.id}": invalid parameters — ${problems.join("; ")}`,
            });
          }
        }
      }
      for (const dependency of recipe.dependsOn) {
        if (!off.has(dependency)) continue;
        issues.push({
          severity: "error",
          code: "dependency_off",
          ...base,
          message: `${at(policy)}policy "${policy.name}" applies recipe "${entry.id}" and switches off "${dependency}", which it depends on`,
        });
      }
    }
  }

  // A tie has no winner: two policies of the same priority may not speak about the same recipe.
  const mentions = new Map<string, Policy>();
  for (const policy of [...names.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const id of new Set(policy.recipes.map((entry) => entry.id))) {
      const key = `${policy.priority}\n${id}`;
      const earlier = mentions.get(key);
      if (earlier) {
        issues.push({
          severity: "error",
          code: "priority_tie",
          file: policy.file,
          recipeId: id,
          message: `${at(policy)}policies "${earlier.name}" and "${policy.name}" both have priority ${policy.priority} and both mention recipe "${id}"; give one of them a higher priority`,
        });
      } else mentions.set(key, policy);
    }
  }

  const ids = new Map<string, Exemption>();
  for (const exemption of exemptions) {
    const base = { file: exemption.file, recipeId: exemption.recipe } as const;
    const earlier = ids.get(exemption.id);
    if (earlier) {
      issues.push({
        severity: "error",
        code: "duplicate_exemption",
        ...base,
        message: `${at(exemption)}recipe "${exemption.recipe}" is exempted twice for the same repositories (also in ${earlier.file ?? "another file"}); keep one, or name them under metadata.name`,
      });
    } else ids.set(exemption.id, exemption);
    if (!byId.has(exemption.recipe)) {
      issues.push({
        severity: "warning",
        code: "unknown_recipe",
        ...base,
        message: `${at(exemption)}the exemption is for recipe "${exemption.recipe}", which is not in the catalog`,
      });
    }
    if (exemption.expires === undefined) continue;
    const left = daysBetween(rules.today, exemption.expires);
    if (left < 0) {
      issues.push({
        severity: "warning",
        code: "exemption_expired",
        ...base,
        message: `${at(exemption)}the exemption for "${exemption.recipe}" expired on ${exemption.expires}; it no longer applies and can be removed`,
      });
    } else if (left > rules.maxExemptionDays) {
      issues.push({
        severity: "error",
        code: "exemption_too_long",
        ...base,
        message: `${at(exemption)}the exemption for "${exemption.recipe}" runs until ${exemption.expires}, ${left} days from now; the longest allowed is ${rules.maxExemptionDays} days (exemptions.maxDays)`,
      });
    }
  }
  return issues;
}

async function yamlFiles(root: string, directory: string): Promise<string[]> {
  const files: string[] = [];
  try {
    for await (const file of new Bun.Glob("**/*.{yml,yaml}").scan({ cwd: join(root, directory), dot: false })) {
      files.push(`${directory}/${file.replaceAll("\\", "/")}`);
    }
  } catch {
    // No such directory: nothing of this kind.
  }
  return files.sort();
}

/**
 * Read `policies/` and `exemptions/` of a control repo and check them against the catalog.
 * Never throws for a problem in a file: every problem is an issue.
 */
export async function loadGovernance(root: string | undefined, rules: GovernanceRules): Promise<Governance> {
  const out: Governance = { policies: [], exemptions: [], hasPolicies: false, issues: [] };
  if (root !== undefined) {
    const policyFiles = await yamlFiles(root, "policies");
    out.hasPolicies = policyFiles.length > 0;
    for (const file of policyFiles) {
      const parsed = parsePolicies(await Bun.file(join(root, file)).text(), file);
      out.policies.push(...parsed.policies);
      out.issues.push(...parsed.issues);
    }
    for (const file of await yamlFiles(root, "exemptions")) {
      const parsed = parseExemptions(await Bun.file(join(root, file)).text(), file);
      out.exemptions.push(...parsed.exemptions);
      out.issues.push(...parsed.issues);
    }
  }
  out.issues.push(...validateGovernance(out.policies, out.exemptions, rules));
  return out;
}

/** JSON Schemas of the two kinds, for editor validation and completion. */
export function policyJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://lanterna-rubra/schemas/policy.schema.json",
    title: "Lanterna Rubra policy",
    ...z.toJSONSchema(policyDocument, { unrepresentable: "any", io: "input" }),
  };
}

export function exemptionJsonSchema(): Record<string, unknown> {
  return {
    $id: "https://lanterna-rubra/schemas/exemption.schema.json",
    title: "Lanterna Rubra exemption",
    ...z.toJSONSchema(exemptionDocument, { unrepresentable: "any", io: "input" }),
  };
}
