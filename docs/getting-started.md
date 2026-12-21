# Getting started: your first recipe

This guide takes you from nothing to a recipe of your own, tested and running against a
repository on your machine. Plan for under an hour.

A **recipe** checks one thing about a repository and, optionally, knows how to fix it. Your
organization keeps its recipes in one Git repository, the **control repo**. `lr` is the command
line tool you write, test and run them with. There is no server involved in any of this.

## 1. Install

You need [Bun](https://bun.sh) 1.5 or later, and Git.

Install `lr` from the npm registry:

```bash
bun add --global @lanterna-rubra/cli
```

and check it:

```bash
lr --version
```

To run it without installing it, `bunx @lanterna-rubra/cli` stands wherever this guide says
`lr`. Recipes and their tests run on Bun either way.

## 2. Create a control repo

```bash
lr init acme-standards
cd acme-standards
bun install
```

`bun install` fetches the recipe SDK, `@lanterna-rubra/sdk`, and the packages of recipes the
control repo starts with, like any other dependency.

`lr` has no recipes of its own. Recipes come from two places: your control repo, where you
write those that are particular to your organization, and **packages of recipes**, where a
standard that many organizations share is written once. `lr init` starts you with four packages
of the [community library](https://github.com/lanterna-rubra/recipes) — on documentation,
ownership, repository settings and contents. They are dependencies in `package.json` and names
under `catalog.packages` in `lanterna-rubra.yml`: keep them, drop them or add others
([Recipes from packages](configuration.md#recipes-from-packages)).

You now have:

```
acme-standards/
├── lanterna-rubra.yml          marks the root of the control repo
├── policies/
│   └── baseline.yml            which recipes apply, and whether they count yet
├── recipes/
│   └── changelog-exists/       a worked example
│       ├── recipe.yml
│       ├── recipe.test.ts
│       └── fixtures/
├── templates/
│   └── changelog.md.hbs        used by the example's fix
├── package.json                the recipe SDK, and the packages of recipes you use
└── tsconfig.json
```

Check that everything works before changing anything:

```bash
lr test        # runs every recipe's tests
lr validate    # checks the whole catalog
```

## 3. Run it against a repository

Pick any checkout on your machine:

```bash
lr run --repo ~/code/some-service
```

You get one line per recipe — your own, plus those of the packages that a policy applies — with
a status, and for failures a message and the places to look:

```
some-service  /Users/you/code/some-service  (main @ 4f2a91c)
15 recipes — control repo /Users/you/acme-standards
policies: baseline

  FAIL     changelog-exists         Repository has a changelog  (advisory)
           No CHANGELOG.md found at the repository root.
           CHANGELOG.md  not found
           fix available: lr fix --repo ~/code/some-service --recipe changelog-exists
  pass     docs.docs-readme-exists  Repository has a README
  ...

3 passed, 5 failed, 0 errored, 1 blocked, 0 not applicable, 6 skipped
Score: 22.2 — grade F
```

`policies/baseline.yml` is why the example recipe says `(advisory)`: the baseline policy
enforces the packages' recipes it names and applies your own as advisory — evaluated and shown,
outside the score — until you decide they should count. The score is the weight of the enforced
recipes that pass, out of those that pass or fail. Both are explained in
[Policies, exemptions and scores](policies.md).

The statuses:

| Status | Meaning |
|---|---|
| `pass` | The repository complies. |
| `FAIL` | It does not. The message says what to do. |
| `n/a` | The recipe does not apply to this repository (no Dockerfile, say). |
| `blocked` | A recipe this one depends on did not pass, so this one was not evaluated. |
| `ERROR` | The recipe itself broke. A bug in the recipe, not a problem with the repository. |
| `skipped` | The recipe needs data a local checkout does not have (see [§7](#7-what-a-local-checkout-cannot-tell-you)). |

`lr run` exits with 0 when nothing failed, 1 when an enforced recipe failed and 2 when a recipe
errored, so it can be a step in a repository's own CI.

When a recipe has a fix, look at what it would change:

```bash
lr fix --repo ~/code/some-service --recipe changelog-exists
```

This prints a diff and writes nothing. The fix has already been verified: the engine applied it
to a copy in memory and re-ran the check. Add `--apply` to write it to the working tree.

## 4. Write a declarative recipe

Most standards are "this file must exist" or "this setting must have this value". Those are
written in YAML. Scaffold one:

```bash
lr recipe new editorconfig-exists --yaml
```

The scaffold works as generated — it checks for a changelog — so that you start from something
that runs, and it is added to `policies/baseline.yml` as advisory. Replace its rule with yours:

```yaml title="recipes/editorconfig-exists/recipe.yml"
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: editorconfig-exists
  version: 1.0.0
  title: Repository has an .editorconfig
  description: >-
    An .editorconfig makes every editor agree on indentation and line endings, so that
    diffs show changes and not reformatting.
  severity: low
  category: conventions
spec:
  check:
    allOf:
      - fileExists: .editorconfig
      - fileMatches:
          path: .editorconfig
          pattern: '^root\s*=\s*true'
        message: .editorconfig must start with "root = true", or editors keep looking in parent directories.
  fix:
    title: Add an .editorconfig
    createFile:
      path: .editorconfig
      template: editorconfig.hbs
```

The fix renders a template. Templates live in `templates/` and use
[Handlebars](https://handlebarsjs.com) syntax; `repo` and `params` are available in them.

```handlebars title="templates/editorconfig.hbs"
root = true

[*]
indent_style = space
indent_size = 2
end_of_line = lf
insert_final_newline = true
```

## 5. Test it

A recipe's test lists repository states and what the recipe must report for each. A state is
either a directory under `fixtures/` or, for small cases, files written inline:

```ts title="recipes/editorconfig-exists/recipe.test.ts"
import { testRecipe } from "@lanterna-rubra/sdk/testing";

testRecipe("recipe.yml", {
  "passes with a root .editorconfig": {
    files: { ".editorconfig": "root = true\n\n[*]\nindent_size = 2\n" },
    expect: "pass",
  },
  "fails when the file is not marked as root": {
    files: { ".editorconfig": "[*]\nindent_size = 2\n" },
    expect: "fail",
    message: /must start with "root = true"/,
  },
  "fails without one, and the fix adds it": {
    files: { "README.md": "# service" },
    expect: "fail",
    fix: { files: { ".editorconfig": /^root = true/ } },
  },
});
```

`fix` asserts two things: that the recipe produces a fix, and that the check passes once the fix
is applied. A fix that does not make its own check pass is rejected — in tests, in `lr fix`, and
later on the server, where it would otherwise become a pull request that fixes nothing.

Delete the scaffold's `fixtures/` directory if you only use inline files, then:

```bash
lr test editorconfig-exists
lr validate
```

## 6. Write a recipe in TypeScript

When a rule needs logic — parsing a file, comparing values, looking at several files — write it
in TypeScript. Omit `--yaml`:

```bash
lr recipe new readme-has-sections
```

This recipe requires certain headings in the README. Which headings is a **parameter**, so that
one recipe can serve teams with different conventions. It **depends on** `docs.docs-readme-exists`,
the recipe `docs-readme-exists` of the package `@lanterna-rubra/recipes-docs` — a package's
recipe goes by its package's namespace, a dot, and its own id. There is no point reporting
missing sections in a README that does not exist.

```ts title="recipes/readme-has-sections/recipe.ts"
import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "readme-has-sections",
  version: "1.0.0",
  title: "README has the required sections",
  description:
    "A README that always has the same sections lets people find how to run a service, and who owns it, without reading all of it.",
  severity: "low",
  category: "documentation",

  // Evaluated only when docs.docs-readme-exists passed; reported as "blocked" otherwise.
  dependsOn: ["docs.docs-readme-exists"],

  // Every parameter needs a default: the recipe must be able to run unconfigured.
  params: z.object({
    sections: z.array(z.string()).default(["Getting started", "Ownership"]),
  }),

  async check(ctx) {
    const headings = (await ctx.files.read("README.md"))
      .split("\n")
      .filter((line) => /^#{1,6}\s/.test(line))
      .map((line) => line.replace(/^#+\s*/, "").trim().toLowerCase());

    const missing = ctx.params.sections.filter((section) => !headings.includes(section.toLowerCase()));
    if (missing.length === 0) return pass();

    return fail({
      message: `README.md is missing ${missing.length === 1 ? "the section" : "the sections"}: ${missing.join(", ")}`,
      evidence: missing.map((section) => ({ path: "README.md", detail: `no "${section}" heading` })),
    });
  },
});
```

Three things to notice:

- `check` returns `pass()` or `fail({ message, evidence })`. The message is what a repository
  owner reads; write it so that they can act on it without opening the recipe.
- `ctx.files` is a read-only view of the repository. A recipe cannot touch the disk, the
  network or the environment except through `ctx`.
- A recipe does not report "not applicable" itself. Applicability is declared with `appliesTo`
  (see the [reference](reference.md#applicability)).

Its test supplies the dependency's result instead of running that recipe:

```ts title="recipes/readme-has-sections/recipe.test.ts"
import { testRecipe } from "@lanterna-rubra/sdk/testing";
import recipe from "./recipe.ts";

const readmeExists = { "docs.docs-readme-exists": { status: "pass" as const } };

testRecipe(recipe, {
  "passes when every section is there": {
    files: { "README.md": "# svc\n\n## Getting started\n\n…\n\n## Ownership\n\n…\n" },
    deps: readmeExists,
    expect: "pass",
  },
  "names the missing sections": {
    files: { "README.md": "# svc\n\n## Getting started\n" },
    deps: readmeExists,
    expect: "fail",
    message: "README.md is missing the section: Ownership",
  },
  "the sections are a parameter": {
    files: { "README.md": "# svc\n\n## Runbook\n" },
    deps: readmeExists,
    params: { sections: ["Runbook"] },
    expect: "pass",
  },
  "is blocked without a README": {
    files: {},
    deps: { "docs.docs-readme-exists": { status: "fail" } },
    expect: "blocked",
  },
});
```

Delete the scaffold's `fixtures/` directory, then:

```bash
lr test readme-has-sections
lr run --repo ~/code/some-service --recipe readme-has-sections
```

To try other parameter values against a real repository, put them in a file and pass
`--params`:

```yaml title="params.yml"
readme-has-sections:
  sections: [Runbook, On-call]
```

## 7. What a local checkout cannot tell you

A directory on your disk has files. It does not have branch protection settings, or a list of
who is in your organization. Recipes that need those declare it (`inputs: ["settings"]`,
`inputs: ["org"]`), and `lr run` lists them as *skipped* rather than guessing.

To evaluate them locally, supply the data yourself:

```yaml title="context.yml"
org:
  members: [alice, bob]
  teams:
    platform: [alice]
settings:
  defaultBranch:
    protected: true
    requiredApprovals: 2
attributes:
  tier: 1
```

```bash
lr run --repo ~/code/some-service --context context.yml
```

On the server these come from GitHub or Azure DevOps.

## 8. Put the control repo under CI

A broken recipe should never be merged. In the control repo's pipeline:

```bash
bun install --frozen-lockfile
lr validate
lr test
```

## Where to go next

- [Reference](reference.md): every field, primitive, context method and command.
- [Policies, exemptions and scores](policies.md): which recipes apply where, and what counts.
- [`examples/control-repo`](../examples/control-repo): a small, complete control repo.
- [The community library](https://github.com/lanterna-rubra/recipes): packages of recipes to
  use, and where a recipe that is not particular to your organization belongs.

## Changelog of this guide

| Date | Change |
|---|---|
| 2026-12-16 | First version. The one-hour walkthrough (M0 exit condition X2) has not been timed by a person yet. |
| 2026-12-16 | `lr init` writes a baseline policy; `lr run` prints the policies that matched and a score. |
| 2026-12-17 | `lr` and the recipe SDK are installed from the npm registry or from a release; nothing is built from source. |
| 2026-12-19 | `lr` comes from the npm registry alone: a release no longer carries executables. |
