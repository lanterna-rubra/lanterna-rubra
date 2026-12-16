/** Text of the files `lr init` and `lr recipe new` write. Kept together so the two stay consistent. */

export const SDK_RANGE = "^0.1.0";

export function configFile(): string {
  return `# Lanterna Rubra control repo.
#
# This file marks the root of the control repo: \`lr\` looks for it in the current directory
# and its parents. Recipes live under recipes/, templates for fixes under templates/.
#
# Everything below the first two lines configures the server and is optional: none of it is
# needed to write, test and run recipes locally. See docs/configuration.md.
apiVersion: lanterna-rubra/v1
kind: Config

# connections:
#   - id: github
#     provider: github
#     organization: your-organization
#
# schedule:
#   cron: "0 1 * * *"
#   timezone: UTC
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
templates/           Handlebars templates used by fixes
\`\`\`

## Working on recipes

\`\`\`bash
bun install                                   # once: installs the recipe SDK
lr recipe new my-recipe --yaml                # scaffold a recipe (omit --yaml for TypeScript)
lr test                                       # run every recipe's tests
lr validate                                   # check the whole catalog
lr run --repo ../some-checkout                # evaluate a repository on this machine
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
      template: changelog.md.hbs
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
    ctx.changes.write("CHANGELOG.md", await ctx.templates.render("changelog.md.hbs", { repo: ctx.repo }));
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
