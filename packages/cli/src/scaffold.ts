/** Text of the files `lr init` and `lr recipe new` write. Kept together so the two stay consistent. */

import { packageNamespace, qualifiedId, releaseOf } from "@lanterna-rubra/core";

import { VERSION } from "./version.ts";

/**
 * The versions of the recipe SDK a new control repo or package asks for: those compatible with
 * this `lr`. For a package it is also its statement of the engines it works with, which a
 * build holds it to.
 */
export const SDK_RANGE = `^${releaseOf(VERSION)}`;

/**
 * What a new control repo starts with: packages of the community library
 * (https://github.com/lanterna-rubra/recipes), and of each the recipes its first policy
 * applies. The product ships no recipes of its own; these are where a standard that most
 * organizations share is written once. An organization keeps, drops or adds to them as it
 * would any dependency.
 *
 * Each package says which versions of the recipe SDK it works with, and one that leaves this
 * version out is refused when the catalog is loaded. So a range here must reach a release of
 * the package that names this version: before a version of the product that the library's
 * packages do not name yet is released, they are released first and these ranges follow.
 * `scripts/e2e.ts` installs them from the registry and fails when that was forgotten.
 *
 * The recipes are named as their package writes them. In the catalog each has the namespace of
 * its package before it (`starterRecipes`), and that is how the first policy names it.
 */
export const STARTER_PACKAGES: Readonly<Record<string, { range: string; recipes: readonly string[] }>> = {
  "@lanterna-rubra/recipes-contents": {
    range: "^0.3.1",
    recipes: ["ci-pipeline-exists", "gitignore-exists", "no-large-files"],
  },
  "@lanterna-rubra/recipes-docs": {
    range: "^0.3.1",
    recipes: ["license-exists", "readme-exists", "security-policy-exists"],
  },
  "@lanterna-rubra/recipes-ownership": {
    range: "^0.3.1",
    recipes: ["codeowners-exists", "codeowners-owners-exist", "codeowners-syntax-valid"],
  },
  "@lanterna-rubra/recipes-settings": {
    range: "^0.3.1",
    recipes: ["default-branch-name", "default-branch-protected", "default-branch-requires-review", "has-description", "recently-active"],
  },
};

/** The recipes a new control repo's first policy applies, as its catalog names them: each after the namespace of its package. */
export function starterRecipes(): string[] {
  return Object.entries(STARTER_PACKAGES)
    .flatMap(([name, { recipes }]) => recipes.map((id) => qualifiedId(packageNamespace(name) ?? "", id)))
    .sort();
}

export function configFile(): string {
  return `# Lanterna Rubra control repo.
#
# This file marks the root of the control repo: \`lr\` looks for it in the current directory
# and its parents. Recipes live under recipes/, policies under policies/, exemptions under
# exemptions/, templates for fixes under templates/.
#
# Everything below the first two lines configures the server and is optional: none of it is
# needed to write, test and run recipes locally. See docs/configuration.md.
apiVersion: lanterna-rubra/v1
kind: Config

# Packages of recipes that join the catalog: here, those of the community library. Each is a
# dependency in package.json, at the version the lockfile holds. A package's recipes have its
# namespace before their ids — "docs" for @lanterna-rubra/recipes-docs — and apply where a
# policy names them: see policies/baseline.yml. To take part of a package, or to give its
# recipes another namespace, name it as { name: ..., include: [...] | exclude: [...], as: ... }.
catalog:
  packages:
${Object.keys(STARTER_PACKAGES)
  .map((name) => `    - "${name}"`)
  .join("\n")}

# connections:
#   - id: github
#     provider: github
#     organization: your-organization
#
# schedule:
#   cron: "0 1 * * *"
#   timezone: UTC
#
# access:
#   signIn:
#     organizationMembers: true    # members of the connected organizations may sign in
#     users: []                    # logins that may sign in, members or not
`;
}

export interface PolicyScaffold {
  name: string;
  priority: number;
  description?: string;
  entries: Array<{ id: string; enforcement: string }>;
}

/** A policy file to start from: every repository, the given recipes. */
export function policyFile(scaffold: PolicyScaffold): string {
  return `# yaml-language-server: $schema=https://raw.githubusercontent.com/lanterna-rubra/lanterna-rubra/main/packages/declarative/schema/policy.schema.json
#
# A policy says which recipes apply to which repositories, and how much they count.
#
#   enforcement: enforced   counts in the repository's score
#                advisory   evaluated and shown, outside the score — where a new standard starts
#                off        not evaluated here, even if a policy of lower priority applies it
#
# Where two policies that match a repository mention the same recipe, the one with the higher
# priority decides. A recipe no matching policy mentions is not evaluated.
apiVersion: lanterna-rubra/v1
kind: Policy
metadata:
  name: ${scaffold.name}
  priority: ${scaffold.priority}${scaffold.description ? `\n  description: ${scaffold.description}` : ""}
spec:
  # Every repository. To narrow it down:
  # selector:
  #   attributes: { visibility: public, topics: [service, library] }
  #   exclude:
  #     - repo: "github:your-organization/sandbox-*"
  recipes:
${scaffold.entries.map((entry) => `    - id: ${entry.id}\n      enforcement: ${entry.enforcement}`).join("\n")}
`;
}

/** Where the SDK comes from when it is not the npm registry: packed tarballs, by package name. */
export type LocalSdk = Record<"@lanterna-rubra/sdk" | "@lanterna-rubra/core" | "@lanterna-rubra/declarative", string>;

export function packageJson(name: string, localSdk?: LocalSdk): string {
  return `${JSON.stringify(
    {
      name,
      private: true,
      type: "module",
      scripts: { test: "lr test", validate: "lr validate" },
      // The packages of recipes the configuration names. The server installs what the lockfile says of them.
      dependencies: Object.fromEntries(Object.entries(STARTER_PACKAGES).map(([dependency, { range }]) => [dependency, range])),
      devDependencies: { "@lanterna-rubra/sdk": localSdk?.["@lanterna-rubra/sdk"] ?? SDK_RANGE, "@types/bun": "latest" },
      // The SDK's own dependencies on its sibling packages must come from the same place.
      ...(localSdk
        ? {
            overrides: {
              "@lanterna-rubra/core": localSdk["@lanterna-rubra/core"],
              "@lanterna-rubra/declarative": localSdk["@lanterna-rubra/declarative"],
            },
          }
        : {}),
    },
    null,
    2,
  )}\n`;
}

/** The `package.json` of a package of recipes: published, and marked as what it is. */
export function recipePackageJson(name: string, localSdk?: LocalSdk): string {
  return `${JSON.stringify(
    {
      name,
      version: "0.1.0",
      description: "TODO: what these recipes check",
      type: "module",
      // What makes this a package of recipes to `lr`.
      "lanterna-rubra": { kind: "recipes" },
      // What is published: the recipes with their tests, and the templates their fixes render.
      files: ["recipes", "templates"],
      scripts: { test: "lr test", validate: "lr validate" },
      // The recipes are bundled where they are used, with the SDK that is installed there.
      peerDependencies: { "@lanterna-rubra/sdk": SDK_RANGE },
      devDependencies: { "@lanterna-rubra/sdk": localSdk?.["@lanterna-rubra/sdk"] ?? SDK_RANGE, "@types/bun": "latest" },
      ...(localSdk
        ? {
            overrides: {
              "@lanterna-rubra/core": localSdk["@lanterna-rubra/core"],
              "@lanterna-rubra/declarative": localSdk["@lanterna-rubra/declarative"],
            },
          }
        : {}),
    },
    null,
    2,
  )}\n`;
}

export function recipePackageReadme(name: string, example: string): string {
  const namespace = packageNamespace(name);
  const namespaced = namespace === undefined ? "" : `, each after the package's namespace: \`${qualifiedId(namespace, example)}\``;
  return `# ${name}

A package of [Lanterna Rubra](https://github.com/lanterna-rubra/lanterna-rubra) recipes.

\`\`\`
package.json   the name and version it is installed under; "lanterna-rubra": { "kind": "recipes" } marks it
recipes/       one directory per recipe: recipe.yml or recipe.ts, its test, its fixtures
templates/     Handlebars templates used by fixes
\`\`\`

## Using it

In a control repo:

\`\`\`bash
bun add ${name}
\`\`\`

Then name it in \`lanterna-rubra.yml\`, and name the recipes you want in a policy${namespaced}. Nothing of a
package applies until a policy says so.

\`\`\`yaml
catalog:
  packages:
    - "${name}"
\`\`\`

## Working on it

\`\`\`bash
bun install                                   # once: installs the recipe SDK
lr recipe new something-holds --yaml           # scaffold a recipe (omit --yaml for TypeScript)
lr test                                       # run every recipe's tests
lr validate                                   # check the recipes and the package
lr run --repo ../some-checkout                # evaluate a repository on this machine with these recipes
lr fix --repo ../some-checkout --recipe <id>  # show the fix a recipe proposes
\`\`\`

A recipe's id says what must be true, and nothing of the package: in a catalog it follows the
package's namespace, which comes from the package's name. Template names are shared by every
package a control repo names, so begin each with what this package is about. A change that can
turn a passing repository into a failing one is a major version of the recipe, and of the
package.
`;
}

export function tsconfigJson(): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        types: ["bun"],
      },
      include: ["recipes"],
      exclude: ["**/fixtures"],
    },
    null,
    2,
  )}\n`;
}

export const GITIGNORE = "node_modules/\n.lanterna-rubra/\n";

export function readme(name: string): string {
  return `# ${name}

The Lanterna Rubra control repo: the recipes this organization checks its repositories against.

\`\`\`
lanterna-rubra.yml   marks the root of the control repo
recipes/             one directory per recipe: recipe.yml or recipe.ts, its test, its fixtures
policies/            which recipes apply to which repositories, and how much they count
exemptions/          repositories excused from a recipe, with a reason and an end date
templates/           Handlebars templates used by fixes
package.json         the packages of recipes this organization uses, beside its own
\`\`\`

The recipes come from two places: \`recipes/\` here, and the packages that \`lanterna-rubra.yml\`
names under \`catalog.packages\`. A package's recipe has the namespace of its package before its
id — \`docs.readme-exists\` — and applies where a policy names it.

## Working on recipes

\`\`\`bash
bun install                                   # once: installs the recipe SDK and the packages of recipes
lr recipe new my-recipe --yaml                # scaffold a recipe (omit --yaml for TypeScript)
lr test                                       # run every recipe's tests
lr policy new my-policy --recipe my-recipe    # apply it: advisory first, enforced when ready
lr validate                                   # check the catalog, the policies and the exemptions
lr run --repo ../some-checkout                # evaluate a repository on this machine, with its score
lr fix --repo ../some-checkout --recipe <id>  # show the fix a recipe proposes (add --apply to write it)
\`\`\`

Run \`lr validate\` and \`lr test\` in this repository's CI: a broken recipe should never be merged.
`;
}

const TITLE_HINT = "TODO: one line saying what must be true";
const DESCRIPTION_HINT = "TODO: why this matters, written for the owner of a repository that fails.";

export interface RecipeScaffold {
  id: string;
  /** Use the worked example (a changelog check with a fix) instead of TODO placeholders. */
  example?: boolean;
  /** The template the scaffolded fix renders. In a package of recipes it carries the package's subject. */
  template?: string;
}

/** The template a scaffolded fix renders, where nothing says otherwise. */
export const DEFAULT_TEMPLATE = "changelog.md.hbs";

/**
 * What a package of recipes is about, from its name: `@acme/recipes-node` is about `node`. It
 * is the namespace its recipes have in a catalog. Templates have one set of names across every
 * package a control repo names, so the templates a package scaffolds begin with its subject.
 */
export function packageSubject(name: string): string {
  return packageNamespace(name) ?? "";
}

/** The template name scaffolded recipes use in a package of that name. */
export function packageTemplate(name: string | undefined): string {
  const subject = name === undefined ? "" : packageSubject(name);
  return subject === "" ? DEFAULT_TEMPLATE : `${subject}-${DEFAULT_TEMPLATE}`;
}

function metadata(scaffold: RecipeScaffold) {
  return scaffold.example
    ? {
        title: "Repository has a changelog",
        description:
          "A changelog lets the people who depend on a repository see what changed between versions without reading the commit log.",
      }
    : { title: TITLE_HINT, description: DESCRIPTION_HINT };
}

export function yamlRecipe(scaffold: RecipeScaffold): string {
  const { title, description } = metadata(scaffold);
  return `# yaml-language-server: $schema=https://raw.githubusercontent.com/lanterna-rubra/lanterna-rubra/main/packages/declarative/schema/recipe.schema.json
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${scaffold.id}
  version: 0.1.0
  title: "${title}"
  description: >-
    ${description}
  severity: low          # low | medium | high | critical
  category: documentation
spec:
  # The rule. Replace it with your own: fileExists, fileAbsent, fileMatches, fileNotMatches,
  # jsonPath, yamlPath, tomlPath, combined with allOf / anyOf / not.
  check:
    fileExists: CHANGELOG.md
  failureMessage: No CHANGELOG.md found at the repository root.
  # Optional. What a fix pull request changes; the engine verifies that the check passes
  # with these changes applied before it proposes them.
  fix:
    title: Add a changelog
    createFile:
      path: CHANGELOG.md
      template: ${scaffold.template ?? DEFAULT_TEMPLATE}
`;
}

export function codeRecipe(scaffold: RecipeScaffold): string {
  const { title, description } = metadata(scaffold);
  return `import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "${scaffold.id}",
  version: "0.1.0",
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(description)},
  severity: "low", // low | medium | high | critical
  category: "documentation",

  // The rule. Replace it with your own; ctx.files reads the repository, ctx.repo describes it.
  async check(ctx) {
    if (await ctx.files.exists("CHANGELOG.md")) return pass();
    return fail({
      message: "No CHANGELOG.md found at the repository root.",
      evidence: [{ path: "CHANGELOG.md", detail: "not found" }],
    });
  },

  // Optional. Record the changes a fix pull request should make; the engine verifies that
  // the check passes with them applied before it proposes them.
  async fix(ctx) {
    ctx.changes.write("CHANGELOG.md", await ctx.templates.render(${JSON.stringify(scaffold.template ?? DEFAULT_TEMPLATE)}, { repo: ctx.repo }));
    return { title: "Add a changelog", body: "This repository has no changelog. This adds an empty one to start from." };
  },
});
`;
}

export function recipeTest(kind: "yaml" | "code"): string {
  const target = kind === "yaml" ? '"recipe.yml"' : "recipe";
  return `import { testRecipe } from "@lanterna-rubra/sdk/testing";
${kind === "code" ? 'import recipe from "./recipe.ts";\n' : ""}
// Each case is a repository state (a directory under fixtures/, or inline \`files\`)
// and the status the recipe must report for it.
testRecipe(${target}, {
  "passes when the changelog exists": { fixture: "fixtures/passing", expect: "pass" },
  "fails when it is missing, and the fix adds it": {
    fixture: "fixtures/failing",
    expect: "fail",
    message: "No CHANGELOG.md found at the repository root.",
    fix: { files: { "CHANGELOG.md": /^# Changelog/ } },
  },
});
`;
}

export const CHANGELOG_TEMPLATE = `# Changelog

All notable changes to {{repo.name}} are recorded in this file.

## Unreleased
`;

/** Files of one scaffolded recipe, relative to the control repo root. */
export function recipeFiles(scaffold: RecipeScaffold, kind: "yaml" | "code"): Record<string, string> {
  const dir = `recipes/${scaffold.id}`;
  return {
    [`${dir}/${kind === "yaml" ? "recipe.yml" : "recipe.ts"}`]: kind === "yaml" ? yamlRecipe(scaffold) : codeRecipe(scaffold),
    [`${dir}/recipe.test.ts`]: recipeTest(kind),
    [`${dir}/fixtures/passing/README.md`]: "# A repository that has a changelog\n",
    [`${dir}/fixtures/passing/CHANGELOG.md`]: "# Changelog\n\n## 1.0.0\n\n- First release.\n",
    [`${dir}/fixtures/failing/README.md`]: "# A repository without a changelog\n",
  };
}
