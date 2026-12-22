# Reference

Recipes, the declarative format, the test helpers and the `lr` command line. The same recipes
run on a local checkout with `lr` and, every night, on a server; for the server see
[Installation](installation.md), [Configuration](configuration.md),
[Operations](operations.md) and [the API](api.md). Which recipes apply to which repositories,
and what a score is, is in [Policies, exemptions and scores](policies.md).

- [Recipes](#recipes) · [Results](#results) · [Applicability](#applicability) ·
  [Dependencies](#dependencies) · [Parameters](#parameters)
- [The context API](#the-context-api) · [Repository settings](#repository-settings) ·
  [What a result depends on](#what-a-result-depends-on) · [Fixes](#fixes)
- [Declarative recipes](#declarative-recipes)
- [Testing recipes](#testing-recipes)
- [The `lr` command line](#the-lr-command-line) · [JSON output](#json-output)
- [A checkout and a commit](#a-checkout-and-a-commit) · [Limits of this version](#limits-of-this-version)

## Recipes

A recipe lives in the control repo under `recipes/`, in one of these places:

| File | Kind |
|---|---|
| `recipes/<id>/recipe.ts` (or `.js`, `.mjs`) | TypeScript |
| `recipes/<id>.ts` | TypeScript, single file |
| `recipes/**/*.yml` or `.yaml` | Declarative |

Files under a `fixtures/` directory and `*.test.*` files are never treated as recipes. Other
modules next to a `recipe.ts` are helpers, free to be imported by it.

A TypeScript recipe is the default export of its file:

```ts title="recipes/branch-naming/recipe.ts"
import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "branch-naming",
  version: "1.0.0",
  title: "Default branch is called main",
  description: "One name for the default branch means scripts and documentation work everywhere.",
  severity: "low",
  category: "conventions",
  tags: ["git"],
  docsUrl: "https://example.com/standards/branch-naming",

  async check(ctx) {
    // Absent when the checkout is not a Git repository; never invented.
    if (ctx.repo.defaultBranch === undefined || ctx.repo.defaultBranch === "main") return pass();
    return fail({
      message: `The default branch is "${ctx.repo.defaultBranch}"; rename it to "main".`,
      evidence: [{ detail: `default branch: ${ctx.repo.defaultBranch}` }],
    });
  },
});
```

### Manifest fields

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable, unique, kebab-case. Never reuse one for a different rule. In a package it need not say what the package is about: a catalog puts the package's namespace before it. |
| `version` | yes | Semver. Bump it when the rule changes meaning. |
| `title` | yes | One line stating what must be true. |
| `description` | yes | Why it matters, for the owner of a failing repository. |
| `severity` | yes | `low`, `medium`, `high` or `critical`. |
| `category`, `tags`, `docsUrl` | no | For grouping and for linking to the full standard. |
| `appliesTo` | no | Which repositories the recipe is about. See [Applicability](#applicability). |
| `dependsOn` | no | Recipe ids that must pass first. See [Dependencies](#dependencies). |
| `inputs` | no | What the result depends on: `content`, `settings`, `org`, `external`, `clock`. Default `["content"]`. See [What a result depends on](#what-a-result-depends-on). |
| `ttl` | with `external` | How long a result that depends on the outside world stays valid: `"30m"`, `"12h"`, `"7d"`, `"2w"`. |
| `providers` | no | Restrict to named providers: `github`, `azure-devops`. A repository of another provider is `not_applicable`. A local checkout is never excluded. |
| `params` | no | A schema for parameters. See [Parameters](#parameters). |
| `network` | no | Hosts the recipe may call through `ctx.http`. Default: none. |
| `secrets` | no | Secrets the recipe may ask for through `ctx.secrets`, by name. Default: none. See [Secrets](#secrets). |
| `check` | yes | The rule. |
| `fix` | no | The remedy. See [Fixes](#fixes). |

`inputs` is a declaration, and it is enforced by what it enables: a recipe that does not declare
`org` is still handed `ctx.org`, but on the server its result will not be re-evaluated when
membership changes. Declare what the result depends on; the server's weekly full run reports
recipes that did not.

An invalid manifest fails when the recipe is defined, naming the field.

## Results

`check` returns one of two things:

```ts title="recipes/result-shapes/recipe.ts"
import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "result-shapes",
  version: "1.0.0",
  title: "No TODO markers in the README",
  description: "Shows the two shapes a check can return.",
  severity: "low",

  async check(ctx) {
    if (!(await ctx.files.exists("README.md"))) return pass();

    const lines = (await ctx.files.read("README.md")).split("\n");
    const todos = lines.flatMap((text, index) => (text.includes("TODO") ? [index + 1] : []));

    // pass() may carry data for recipes that depend on this one.
    if (todos.length === 0) return pass({ data: { lines: lines.length } });

    // fail() needs a message; evidence points at where to look.
    return fail({
      message: `README.md still has ${todos.length} TODO marker${todos.length === 1 ? "" : "s"}.`,
      evidence: todos.map((line) => ({ path: "README.md", line, detail: "TODO marker" })),
      data: { todos },
    });
  },
});
```

Everything else is decided by the engine, never returned by a recipe:

| Status | When |
|---|---|
| `pass`, `fail` | What `check` returned. |
| `not_applicable` | `appliesTo` did not match, or a dependency was not applicable. |
| `blocked` | A dependency failed, errored or was itself blocked. |
| `error` | The recipe threw, timed out (60 s), returned something malformed, or was given invalid parameters. |

An `error` never stops the other recipes. Evidence larger than 64 KB is truncated and flagged.

## Applicability

`appliesTo` says which repositories a recipe is about. When it does not match, the result is
`not_applicable` and `check` is not called.

```ts title="recipes/applies-to/recipe.ts"
import { defineRecipe, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "applies-to",
  version: "1.0.0",
  title: "Tier-1 Node services have a lockfile",
  description: "Shows the declarative form of appliesTo.",
  severity: "high",

  appliesTo: {
    // Every listed attribute must match; a list means "any of these".
    attributes: { tier: [1, 2], language: "typescript" },
    // And at least one of these paths or globs must exist.
    fileExists: ["package.json", "packages/*/package.json"],
  },

  async check() {
    return pass();
  },
});
```

Attributes that always exist: `provider`, `name`, `full_name`, `default_branch`, `visibility`,
`topics`, `languages`. Others come from the provider (custom properties, topics) on the server,
and from `--attr key=value` or a `--context` file locally. Values are compared as strings.

`appliesTo` may also be a function `(ctx) => boolean | Promise<boolean>` for conditions the
declarative form cannot express.

## Dependencies

`dependsOn: ["other-recipe"]` means: evaluate this recipe only if `other-recipe` passed.

| The dependency… | This recipe is… |
|---|---|
| passed | evaluated |
| was not applicable | `not_applicable` |
| failed, errored or was blocked | `blocked` |

`ctx.dep("other-recipe")` returns the dependency's `{ status, data }`, where `data` is whatever
it passed to `pass({ data })`. This is how one recipe locates a file and others read it. Asking
for a recipe that is not in `dependsOn` is an error. Cycles and unknown ids are rejected by
`lr validate`.

A recipe may depend on a recipe of a [package](configuration.md#recipes-from-packages) the
control repo names, by the id the catalog has for it: the package's namespace, a dot, and the
recipe's own id — `docs.readme-exists`.

## Parameters

A recipe declares its parameters as a [Zod](https://zod.dev) schema; `z` is re-exported by the
SDK. `ctx.params` is typed from it.

```ts title="recipes/max-file-count/recipe.ts"
import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "max-file-count",
  version: "1.0.0",
  title: "Repository is not enormous",
  description: "Very large repositories are slow to clone and usually hold generated files.",
  severity: "low",
  params: z.object({
    maxFiles: z.number().int().positive().default(20_000),
  }),

  async check(ctx) {
    const count = (await ctx.files.list()).length;
    return count <= ctx.params.maxFiles ? pass() : fail({ message: `${count} files; the limit is ${ctx.params.maxFiles}.` });
  },
});
```

Every parameter needs a default: a recipe must run unconfigured, and `lr validate` rejects one
that cannot. Invalid values produce `error` before `check` runs, naming the recipe and the key.
Locally, values come from `--params <file>`; on the server they will come from policies.

## The context API

`check(ctx)` receives the only door a recipe has to the outside world. Calls that reach outside
the recipe are asynchronous and exchange plain data, so that a recipe behaves identically when
it runs in a separate process.

| Member | What it is |
|---|---|
| `ctx.repo` | `name`, `fullName`, `provider`, `defaultBranch?`, `headSha?`, `visibility?`, `topics`, `languages`, `attributes`. |
| `ctx.files.exists(pathOrGlob)` | True for a file or directory, or when a glob matches anything. |
| `ctx.files.read(path)` | The file as text. Rejects if it is missing or larger than 5 MB. |
| `ctx.files.readJson(path)`, `readYaml(path)` | Parsed content. |
| `ctx.files.glob(patterns)` | Paths of matching files, sorted. |
| `ctx.files.list(dir?)` | `{ path, size }` for every file, sorted. |
| `ctx.settings.get()` | Provider-neutral repository settings, for example `defaultBranch.protected`. Needs the `settings` input. |
| `ctx.org.exists(handle)`, `team(slug)`, `members(team)` | The organization directory. Needs the `org` input. |
| `ctx.dep(id)` | `{ status, data }` of a recipe in `dependsOn`. |
| `ctx.params` | Validated parameters. |
| `ctx.http.fetch(url, init?)` | Outbound HTTP, only to hosts listed in `network`. Refused before connecting otherwise. Needs the `external` input. |
| `ctx.secrets.get(name)` | The value of a secret listed in `secrets`. Refused otherwise. See [Secrets](#secrets). |
| `ctx.clock.now()` | The evaluation time. Use it instead of `Date.now()`, and declare the `clock` input. |
| `ctx.log.debug/info/warn(message, fields?)` | Diagnostics, kept with the result. |

Paths are relative to the repository root and use `/`. Absolute paths, `..`, and anything under
`.git/` are refused, as are symbolic links that point outside the repository. The view is
read-only.

## Repository settings

`ctx.settings.get()` returns the repository's settings in a form that does not depend on the
provider. Every field is optional: a provider that has no such concept leaves it out.

| Path | Meaning |
|---|---|
| `visibility` | `public`, `private` or `internal`. |
| `description`, `homepage` | Absent when empty. |
| `lastPushAt` | ISO time of the last push to any branch. |
| `defaultBranch.name` | |
| `defaultBranch.protected` | The branch cannot be freely pushed to: pull requests are required, or force pushes and deletion are blocked. |
| `defaultBranch.requiresPullRequest`, `requiredApprovals`, `requiresCodeOwnerReview` | `requiredApprovals` is 0 when pull requests are not required. |
| `defaultBranch.requiresStatusChecks`, `requiredStatusChecks` | The names of the required checks, sorted. |
| `defaultBranch.allowsForcePush`, `allowsDeletion`, `requiresLinearHistory`, `requiresSignedCommits` | |
| `merge.allowMergeCommit`, `allowSquash`, `allowRebase`, `allowAutoMerge`, `deleteBranchOnMerge` | |
| `features.issues`, `wiki`, `projects`, `discussions` | Whether the feature is enabled. |
| `raw` | Parts of the provider's own payload, for what this model does not cover. A recipe that reads it declares `providers`. |

On GitHub, `defaultBranch` combines classic branch protection and rulesets: each field states
what is actually enforced, whichever mechanism enforces it.

At Azure DevOps it is read from the branch policies that are enabled, block, and apply to the
default branch: with one the branch is `protected` and `requiresPullRequest`;
`requiredApprovals` is the *minimum number of reviewers*; the required checks are the *build
validation* and *status check* policies; `merge.*` is the *merge strategy*. What the service
has no counterpart for is **absent**, not `false` — `description`, `homepage`, `lastPushAt`,
`features`, `requiresCodeOwnerReview`, `allowsForcePush`, `allowsDeletion`,
`requiresSignedCommits`, `allowAutoMerge`, `deleteBranchOnMerge` — so a recipe that reads one
of them says what an absent value means, or declares `providers: [github]`. See
[Azure DevOps](azure-devops.md#what-is-different-from-github).

Settings are a snapshot taken when the repositories were listed. A recipe reads the snapshot
its result is filed under, never a live value; a change of settings is seen by the next run.

On a local checkout there are no settings unless `--context` supplies them; with
`lr run --repo <url>` they come from the provider.

## What a result depends on

The server evaluates a recipe on a repository again only when something the result depends on
has changed. `inputs` says what that is:

| Input | The result is evaluated again when |
|---|---|
| `content` | the head commit of the default branch changes. |
| `settings` | the repository's settings change. |
| `org` | the organization's members or teams change. |
| `clock` | the date changes: once a day. `ctx.clock.now()` is the time of the run, the same for every repository. |
| `external` | the recipe's `ttl` has passed. |

Always, too: when the recipe or its parameters change, when a recipe it depends on is
evaluated again with a different result, and when the repository's name, topics, languages or
attributes change. A recipe written as code counts as changed after every commit to the
control repo, whatever the commit changed: the catalog is built again, and a new catalog is
taken as new code. A recipe written as a document changes when its document does.

A recipe that calls another system declares `external`, the hosts in `network`, and a `ttl`:

```ts title="recipes/service-registered/recipe.ts"
import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "service-registered",
  version: "1.0.0",
  title: "The repository is registered in the service catalog",
  description: "On-call and ownership are looked up in the service catalog; a repository missing from it has neither.",
  severity: "medium",
  inputs: ["external"],
  network: ["catalog.example.com"],
  ttl: "12h",

  async check(ctx) {
    const response = await ctx.http.fetch(`https://catalog.example.com/api/services/${ctx.repo.name}`);
    return response.status === 200 ? pass() : fail({ message: `The service catalog has no entry named ${ctx.repo.name}` });
  },
});
```

Without `ttl` the result would never be looked at again; with a short one, every repository is
evaluated often. Choose the longest time a wrong result is acceptable.

## Secrets

A service that wants a token gets it from a secret. The recipe declares the secret by name and
asks for its value; it is handed that one and no other.

```ts title="recipes/quality-gate/recipe.ts"
import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "quality-gate",
  version: "1.0.0",
  title: "The quality gate is open",
  description: "A repository whose analysis fails the gate is not released.",
  severity: "high",
  inputs: ["external"],
  network: ["quality.example.com"],
  secrets: ["QUALITY_TOKEN"],
  ttl: "6h",

  async check(ctx) {
    const token = await ctx.secrets.get("QUALITY_TOKEN");
    const response = await ctx.http.fetch(`https://quality.example.com/api/gate?project=${ctx.repo.name}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`The quality service answered ${response.status}`);
    const gate = await response.json<{ open: boolean }>();
    return gate.open ? pass() : fail({ message: "The quality gate is closed" });
  },
});
```

- **A name** is upper-case letters, digits and underscores, and does not end in `_FILE`.
- **The value comes from the environment of whoever runs the recipe**: the secret
  `QUALITY_TOKEN` is the variable `LR_SECRET_QUALITY_TOKEN` — of the workers on a server
  ([Operations](operations.md#secrets-for-recipes)), of your shell for `lr run`. In a test it
  comes from the case ([Testing recipes](#testing-recipes)), never from the environment.
- **Only what is declared.** Asking for a secret the recipe does not list is an error, whatever
  the environment holds, and no other variable can be read this way.
- **Not set, not evaluated.** Where a declared secret is not set, the recipe is not run:
  `lr run` reports it as skipped and names the variable; on a server its result is an error
  that says the same. What depends on it is not evaluated either.
- **The value is kept out of what is reported.** Messages, evidence, errors and logs are
  stored and printed with `[REDACTED]` in its place — as it is, in base64, and encoded for a
  URL. A fix that would write the value into a file is rejected.

A secret can go where `ctx.http` can: to the hosts the recipe declares. Review the two
together. Recipes in YAML declare no secrets, since they have no check that calls a service.

## Fixes

A recipe may implement `fix(ctx, result)`. It receives everything `check` has, plus:

| Member | What it does |
|---|---|
| `ctx.changes.write(path, content)` | Create or replace a file. |
| `ctx.changes.delete(path)` | Delete a file. |
| `ctx.changes.move(from, to)` | Rename a file. |
| `ctx.templates.render(name, vars?)` | Render `templates/<name>` (Handlebars). A missing template or variable is an error. |

and returns the title and body of the pull request that will carry the changes.

```ts title="recipes/nvmrc-exists/recipe.ts"
import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

export default defineRecipe({
  id: "nvmrc-exists",
  version: "1.0.0",
  title: "Node projects pin their Node version",
  description: "An .nvmrc makes every developer and every CI job use the same Node.js version.",
  severity: "medium",
  appliesTo: { fileExists: "package.json" },

  async check(ctx) {
    return (await ctx.files.exists(".nvmrc")) ? pass() : fail({ message: "No .nvmrc found." });
  },

  async fix(ctx, result) {
    // `result` is what check() returned: its message, evidence and data.
    ctx.changes.write(".nvmrc", "22\n");
    return { title: "Pin the Node.js version", body: `${result.message}\n\nThis adds an \`.nvmrc\` for Node.js 22.` };
  },
});
```

A fix does not write anything. It records a **change set**, and the engine:

1. rejects it if it is empty, changes nothing, or touches a path outside the repository;
2. applies it to a copy of the content in memory and re-runs the recipe's dependencies and the
   check itself;
3. discards it, as a recipe error, unless the check now passes.

Only a verified change set is ever shown, written by `lr fix --apply`, or turned into a pull
request by a server ([Fixes](fixes.md)).

### A fix that a server will deliver

On a server the same fix becomes a pull request in somebody else's repository, opened for
people who did not ask for it. What makes that go well:

- **Change as little as makes the check pass.** The pull request is reviewed by the
  repository's owners; a fix that also reformats the file is declined.
- **Be idempotent.** Applied to content that already complies, change nothing: an empty change
  is rejected, and that is the right outcome.
- **Decide from what `ctx` gives.** The fix runs in the sandbox, on a copy of the content. It
  has no network unless the recipe declares hosts, no clock unless it declares `clock`, and
  never a token.
- **Write the title and body for the reviewer.** The title says what the pull request does,
  behind the installation's prefix. The body is yours; the server puts around it what is wrong
  (the check's message), why the standard exists (the recipe's description and `docsUrl`), and
  how to ask for an exemption. A mention (`@someone`) or an issue reference in text from a
  recipe is made inert before it is posted.
- **Keep within the limits** of the installation: `remediation.maxFiles`,
  `remediation.maxChangeSetMb`, `remediation.forbiddenPaths`, and no file under
  `.github/workflows/` unless the connection allows it.

What gets a fix rejected — it throws, returns no title and body, changes nothing, names a path
outside the repository, is too large, touches a forbidden path, or leaves the check or one of
its dependencies failing — is [listed with the outcomes](fixes.md#what-is-checked-before-anything-is-sent).
A rejected fix is recorded with its reason and nothing is sent. Three rejections in one run,
with no repository on which the fix held, and the run stops asking for that recipe.

To test one: give every failing case of the recipe's tests `fix: true`, or `fix: { files }`
with the content you expect ([Testing recipes](#testing-recipes)); use
`lr fix --recipe <id> --repo <checkout or url>` for the
diff on a real repository; and, across the estate before anything is opened,
`lr preview --recipe <id> --ref <branch> --fixes 20`, which says on how many of twenty
failures the fix holds.

## Declarative recipes

```yaml title="recipes/package-engines/recipe.yml"
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: package-engines
  version: 1.0.0
  title: package.json declares the Node version it needs
  description: Tools warn about an unsupported Node.js version only if the package says which it supports.
  severity: low            # low | medium | high | critical
  category: conventions    # optional, as are tags and docsUrl
spec:
  appliesTo:
    fileExists: package.json
  dependsOn: []
  params:
    range:
      type: string         # string | number | boolean
      default: ">=22"
      description: The engines.node range the fix writes.
  check:
    jsonPath:
      file: package.json
      path: engines.node
      exists: true
  failureMessage: package.json does not declare engines.node.
  fix:
    title: Declare the supported Node.js version
    body: Adds `engines.node` to package.json.
    setJsonPath:
      file: package.json
      path: engines.node
      value: "{{params.range}}"
```

A declarative recipe compiles to exactly what `defineRecipe` produces; the engine does not
distinguish them. `metadata` and `appliesTo`, `dependsOn`, `inputs`, `providers` mean what they
mean in TypeScript. `description` defaults to the title.

String values may refer to `{{params.<name>}}` and `{{repo.<field>}}`. A value that is exactly
one reference keeps the parameter's type.

A JSON Schema for editors is published at
[`packages/declarative/schema/recipe.schema.json`](../packages/declarative/schema/recipe.schema.json);
next to it are the schemas of [policies](../packages/declarative/schema/policy.schema.json),
[exemptions](../packages/declarative/schema/exemption.schema.json) and
[`lanterna-rubra.yml`](../packages/declarative/schema/config.schema.json). Errors name the
file, the YAML path and the line.

### Checks

A check is exactly one of the following. Any of them may carry `message:` to replace the
generated failure text of that node; `spec.failureMessage` replaces the message of the whole
recipe.

```yaml check
allOf:
  - fileExists: "docs/**/*.md"          # a path or a glob
  - fileAbsent: .env                    # no file may match
  - fileMatches:                        # the file must exist and match
      path: .nvmrc
      pattern: '^22'
      flags: m                          # optional; "m" is the default
  - fileNotMatches:                     # passes when the file is missing
      path: Dockerfile
      pattern: ':latest\b'
  - jsonPath: { file: package.json, path: private, equals: true }
  - yamlPath: { file: .github/dependabot.yml, path: "updates[0].schedule.interval", oneOf: [daily, weekly] }
  - tomlPath: { file: pyproject.toml, path: project.name, matches: '^acme-' }
  - setting: { path: defaultBranch.requiredApprovals, gte: 1 }   # a repository setting
```

`jsonPath`, `yamlPath` and `tomlPath` take a `file`, a `path` (`a.b[0].c`, or `a["dotted.key"]`)
and exactly one operator:

| Operator | Passes when |
|---|---|
| `exists: true` / `false` | The path is present / absent. |
| `equals: <value>` | The value is deeply equal. |
| `matches: <regex>` | The value is a string that matches. |
| `oneOf: [<values>]` | The value equals one of them. |
| `gt`, `gte`, `lt`, `lte: <number>` | The value is a number in range. |

JSON files may contain comments. A missing or unparseable file fails the check with a message
saying so; it is not an `error`.

`setting` takes a `path` into the [repository settings](#repository-settings) and the same
operators. A recipe that uses it depends on `settings` without having to say so, and a recipe
that uses nothing else is evaluated without downloading the repository:

```yaml title="recipes/squash-only/recipe.yml"
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: squash-only
  version: 1.0.0
  title: Pull requests are squashed
  description: One commit per change keeps the history of the default branch readable.
  severity: low
spec:
  check:
    allOf:
      - setting: { path: merge.allowSquash, equals: true }
      - setting: { path: merge.allowMergeCommit, equals: false }
  failureMessage: Allow only squash merging in the repository's settings.
```

A setting that the provider does not report is absent: `exists: false` passes, and every other
operator fails with a message saying the setting is missing.

Combinators nest freely, and failure messages say which branch failed:

```yaml check
anyOf:
  - fileExists: LICENSE
  - allOf:
      - fileExists: package.json
      - not:
          jsonPath: { file: package.json, path: private, equals: false }
```

### Fixes

`spec.fix` has an optional `title` and `body`, and either one step inline or a list of `steps`
applied in order:

```yaml fix
title: Tidy the package manifest
body: Applies the organization's package.json conventions.
steps:
  - createFile:                         # does nothing if the file exists
      path: .nvmrc
      content: "22\n"                   # or `template: name.hbs`, with optional `vars:`
  - deleteFile: { path: .npmrc }        # does nothing if it is missing
  - setJsonPath: { file: package.json, path: private, value: true }
  - setYamlPath: { file: .github/dependabot.yml, path: version, value: 2 }
  - appendLine: { file: .gitignore, line: node_modules/ }
  - replaceRegex: { file: Dockerfile, pattern: 'node:20', replacement: 'node:22' }
```

Every step is idempotent: applied to content that already complies, it changes nothing.
`setJsonPath` keeps the file's indentation, key order, comments and final newline.
`setYamlPath` keeps comments, key order and the formatting of everything it does not touch when
it replaces a scalar or adds a key; replacing a whole list or mapping re-serializes the
document, which keeps comments and order but may normalize spacing.

Templates used by `createFile` see `repo`, `params` and the step's `vars`.

## Testing recipes

`@lanterna-rubra/sdk/testing` runs recipes through the real engine under `bun test`.

```ts title="recipes/nvmrc-exists/recipe.test.ts"
import { expect, test } from "bun:test";
import { runRecipe, testRecipe } from "@lanterna-rubra/sdk/testing";
import recipe from "./recipe.ts";

// testRecipe registers one test per case.
testRecipe(recipe, {
  "passes when pinned": { files: { "package.json": "{}", ".nvmrc": "22\n" }, expect: "pass" },
  "fails when not, and the fix pins it": {
    files: { "package.json": "{}" },
    expect: "fail",
    message: "No .nvmrc found.",
    fix: { files: { ".nvmrc": "22\n" } },
  },
  "does not apply outside Node projects": { files: { "go.mod": "module x" }, expect: "not_applicable" },
});

// runRecipe returns the outcome, for assertions testRecipe does not offer.
test("the fix's pull request text quotes the failure", async () => {
  const run = await runRecipe(recipe, { files: { "package.json": "{}" } });
  const fix = await run.fix();
  expect(fix.status).toBe("fixed");
  if (fix.status === "fixed") expect(fix.body).toContain("No .nvmrc found.");
});
```

`testRecipe(target, cases, options?)` — `target` is a recipe object, or the path of a YAML
recipe relative to the test file.

| Case field | Meaning |
|---|---|
| `fixture` | A directory holding a repository state, relative to the test file. |
| `files` | The same, inline: `{ "path": "content" }`. Use one or the other. |
| `expect` | The status the recipe must report. Required. |
| `message` | Expected failure message: a string (exact) or a regular expression. |
| `evidence` | Evidence items that must be present, matched on the fields given. |
| `data` | Expected `data`. |
| `fix` | `true`: a fix must be produced and must make the check pass. `{ files }` additionally asserts on resulting content (string, regular expression, or `null` for a deletion). |
| `params` | Parameter values. |
| `settings`, `org` | Stand-ins for the provider: settings, and `{ members, teams }`. |
| `secrets` | Values for the secrets the recipe declares: `{ QUALITY_TOKEN: "a-test-value" }`. |
| `http` | A stand-in for the network: `(url, { method, headers, body }) => ({ status?, headers?, body?, json? })`, called with each request the recipe makes to a host it declares. Without it a recipe with the `external` input is not evaluated. |
| `deps` | Results of dependencies, `{ "<id>": { status, data? } }`, instead of running them. |
| `repo` | Overrides for `ctx.repo`, for example `{ name, attributes }`. |
| `now` | The evaluation time. |

| Option | Meaning |
|---|---|
| `with` | Real recipes this one depends on, run first against the same content. |
| `templates` | A templates directory, or `{ name: text }`. Default: the control repo's `templates/`. |
| `baseDir` | What relative paths resolve against. Default: the test file's directory. |

Fixtures are read as they are and never modified, including by fixes.

## The `lr` command line

`lr` finds the control repo by looking for `lanterna-rubra.yml` in the current directory and its
parents. `lr` has no recipes of its own: outside a control repo and a package of recipes,
`lr run` and `lr fix` have nothing to evaluate with, and say so.

It works the same way in a [package of recipes](configuration.md#writing-a-package-of-recipes),
which it knows by `"lanterna-rubra": { "kind": "recipes" }` in the `package.json`. There
`lr validate` also checks the package, `lr run` evaluates with the package's own recipes, and
`lr policy new` is refused: policies belong to a control repo.

| Command | What it does |
|---|---|
| `lr init [dir] [--force] [--sdk <dir>]` | Create a control repo with one worked example, the packages of the [community library](https://github.com/lanterna-rubra/recipes) it starts with, and a baseline policy that applies their recipes. |
| `lr init [dir] --package [--name <name>]` | Create a package of recipes with one worked example. `--name` is the name it is published under; the default is the directory's name. |
| `lr recipe new <id> [--yaml]` | Scaffold a recipe, its test and fixtures. Where `policies/baseline.yml` exists, the recipe is added to it as advisory. |
| `lr policy new <name> [--recipe <id>]… [--enforcement advisory\|enforced] [--priority <n>]` | Write a policy for the named recipes — or, without `--recipe`, for those no policy mentions yet. |
| `lr run [--repo <path\|url>] [--recipe <id>]… [--all-recipes]` | Evaluate a checkout, or a repository at GitHub, under the control repo's [policies and exemptions](policies.md), and score it. `--recipe` narrows to a recipe and what it depends on; `--all-recipes` evaluates the whole catalog, whatever the policies apply. |
| `lr fix --recipe <id> [--repo <path\|url>] [--apply]` | Show the verified fix as a diff; write it with `--apply` (checkouts only). |
| `lr test [id]… [-- <bun test options>]` | Run recipe tests; exits with the test runner's code. |
| `lr validate` | Check configuration, schemas, ids, the dependency graph, parameter defaults, policies and exemptions; the packages the control repo names, as a build of the catalog would; and that every template a fix renders exists, for your recipes and for those of the packages. Reports every problem at once. |
| `lr server status` | What a server is doing: its run, workers, queue and inventory. |
| `lr server run [--full] [--wait]` | Ask a server to start a run. |
| `lr server rescan <owner>/<name> [--wait]` | Ask a server to evaluate one repository again. |
| `lr server results <owner>/<name> [--status <status>]…` | A repository's results and score as the server has them. |
| `lr server fix <owner>/<name> <recipe-id> [--preview] [--wait] [--diff] [--override]` | Ask a server for the [fix](fixes.md) of a failing recipe: one pull request, or — with `--preview` — only the verified change, printed as a diff. |
| `lr server fixes [--state <state>]… [--recipe <id>] [--repository <owner>/<name>] [--id <n> [--diff]]` | The fixes a server knows of, with their pull requests or the reason they have none; or one of them with its history. |
| `lr server remediation [status\|pause\|resume] [--recipe <id>] [--reason <text>]` | What a server may write and why not, what the next nightly run would open by itself, and the switch that stops every write at once. `resume --recipe <id>` lets a recipe whose auto mode was suspended open pull requests by itself again. |
| `lr server campaign [list\|show <id>\|start --recipe <id> --rate <n>\|pause <id>\|resume <id>\|cancel <id>]` | Roll the fix of one recipe out to many repositories, so many per run ([Campaigns](fixes.md#campaigns)). With `start`: `--attribute <name>=<value>` and `--exclude <repo>` say which repositories, `--name` what to call it, and `--dry-run` only says what it would cover. |
| `lr preview --recipe <id> [--ref <ref>] [--sample <n>] [--fixes <n>] [--attribute <name>=<value>]… [--exclude <repo>]… [--no-wait]` | Ask a server to evaluate one recipe from a branch, tag or commit of the control repo across the estate, and report the split and who would newly fail — recording nothing ([Rolling out a standard](policies.md#rolling-out-a-standard)). |

Options shared by `run` and `fix`:

| Option | Meaning |
|---|---|
| `--repo <path>` | The checkout. Default: the current directory. Files ignored by Git are not part of it. |
| `--repo <url>` | A repository at GitHub, `https://github.com/<owner>/<name>`, or at Azure DevOps, `https://dev.azure.com/<organization>/<project>/_git/<name>`: the head commit of its default branch, its settings and its organization, read with the token in `GITHUB_TOKEN`, or in `AZURE_DEVOPS_EXT_PAT` there. See [A checkout and a commit](#a-checkout-and-a-commit). |
| `--control-repo <path>` | The control repo, when not found from the current directory. |
| `--params <file>` | YAML or JSON mapping recipe ids to parameter values. |
| `--context <file>` | YAML or JSON with `settings`, `org` (`members`, `teams`) and `attributes`. |
| `--attr <key=value>` | Set a repository attribute. Repeatable. |
| `--allow-network` | Let recipes reach the hosts they declare in `network`. |
| `--format <human\|json>` | Output format. |

A [secret](#secrets) a recipe declares is read from the environment, as `LR_SECRET_<NAME>` — or
`LR_SECRET_<NAME>_FILE`, the path of a file that holds it. A recipe whose secret is not set is
skipped, and the variable is named.

`lr fix --apply` refuses to overwrite files that have uncommitted changes unless `--force` is
given, and refuses a remote repository altogether: `lr` never writes to one. A local recipe
with the id of a package's recipe replaces it; `lr validate` reports this as a warning.

The `lr server` commands talk to a server's [API](api.md). The address comes from `--server` or
the `LR_SERVER_URL` environment variable; the token only from `LR_API_TOKEN`, so that it never
appears in a command line. `--wait` waits for the run to end and exits with 2 if it failed;
`lr server results` exits like `lr run`. `lr server fix` exits with 2 when the fix was rejected
or could not be delivered, and when the server refuses to start one — it says why. `lr preview`
is a server command too, although it is not spelled `lr server`: it needs the ref at the
control repo, and exits with 2 when the preview could not be made — no such ref, no such
recipe, a catalog that is not valid. What exists only on a laptop is tried with `lr run`.

With `--repo <url>`, `GITHUB_TOKEN` (or `GH_TOKEN`) is sent to `github.com` only. For a GitHub
Enterprise Server, name its API in `LR_GITHUB_API_URL`. A token that cannot read the
organization's members leaves the recipes that need them skipped, and says so. A URL at
`dev.azure.com` is read with `AZURE_DEVOPS_EXT_PAT` (or `LR_AZURE_DEVOPS_TOKEN`), which is
sent there only.

### Exit codes

| Code | `lr run` | `lr fix` | `lr validate` |
|---|---|---|---|
| 0 | Nothing failed or errored | Fix shown or applied, or nothing to fix | No problems |
| 1 | At least one enforced recipe failed | — | Problems found |
| 2 | At least one recipe errored, or a recipe could not be loaded | The fix was rejected, or the recipe could not be evaluated | — |
| 3 | Usage error | Usage error | Usage error |

## JSON output

`--format json` is available on `run`, `fix` and `validate`. Every document carries
`schemaVersion` (currently `2`) and `command`. Fields are only ever added within a schema
version. Version 2 came with policies: in `lr run`, `status` became the status that counts,
next to the new `rawStatus`.

`lr run --format json`:

```json
{
  "schemaVersion": 2,
  "command": "run",
  "repository": {
    "path": "/work/some-service",
    "name": "some-service",
    "fullName": "some-service",
    "provider": "local",
    "defaultBranch": "main",
    "headSha": "4f2a91c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6",
    "topics": [],
    "languages": [],
    "attributes": {}
  },
  "controlRepo": "/work/acme-standards",
  "catalogIssues": [],
  "policyIssues": [],
  "policies": ["baseline"],
  "results": [
    {
      "recipeId": "changelog-exists",
      "version": "0.1.0",
      "title": "Repository has a changelog",
      "severity": "low",
      "category": "documentation",
      "docsUrl": null,
      "status": "fail",
      "rawStatus": "fail",
      "enforcement": "advisory",
      "weight": 1,
      "policy": "baseline",
      "exemption": null,
      "message": "No CHANGELOG.md found at the repository root.",
      "evidence": [{ "path": "CHANGELOG.md", "detail": "not found" }],
      "evidenceTruncated": false,
      "blockedBy": [],
      "error": null,
      "fixAvailable": true,
      "logs": [],
      "durationMs": 1
    }
  ],
  "skipped": [
    { "recipeId": "ownership.codeowners-owners-exist", "title": "Everyone in CODEOWNERS is a current member of the organization", "reason": "input_unavailable", "missingInputs": ["org"] }
  ],
  "summary": { "pass": 0, "fail": 1, "error": 0, "blocked": 0, "not_applicable": 0, "exempt": 0, "skipped": 1 },
  "score": {
    "score": null,
    "grade": null,
    "capped": false,
    "passedWeight": 0,
    "failedWeight": 0,
    "criticalFailures": 0,
    "enforced": { "pass": 0, "fail": 0, "not_applicable": 0, "blocked": 0, "exempt": 0, "error": 0 },
    "advisory": { "pass": 0, "fail": 1, "not_applicable": 0, "blocked": 0, "exempt": 0, "error": 0 }
  }
}
```

`rawStatus` is what the recipe found: one of `pass`, `fail`, `not_applicable`, `blocked`,
`error`. `status` is what counts: the same, or `exempt` where an active exemption covers a
`pass` or a `fail`; `exemption` then holds its `id`, `reason`, `permanent`, and `ticket` and
`expires` when it has them. `enforcement` is `enforced` or `advisory`, and `null` for a recipe
that no policy applies — one that was evaluated because another depends on it, or because
`--recipe` asked for it; `weight` and `policy` are `null` with it. `policies` names the
policies that match the repository, lowest priority first, and is empty when the control repo
has none. `score` is `null` with `--recipe`; inside it, `score` and `grade` are `null` when
nothing enforced has passed or failed. `policyIssues` has the shape of `issues` below.

`error`, when present, is
`{ "kind": "exception" | "timeout" | "invalid_result" | "invalid_params", "message": "…" }`.
Results and skipped recipes are sorted by id. Apart from `durationMs`, two runs on the same
checkout with the same catalog produce identical output.

`lr fix --format json`:

```json
{
  "schemaVersion": 2,
  "command": "fix",
  "recipeId": "changelog-exists",
  "status": "fixed",
  "applied": false,
  "title": "Add a changelog",
  "body": "Repository has a changelog\n\nNo CHANGELOG.md found at the repository root.",
  "changes": [{ "path": "CHANGELOG.md", "action": "create", "content": "# Changelog\n" }],
  "diff": "--- /dev/null\n+++ b/CHANGELOG.md\n@@ -0,0 +1,1 @@\n+# Changelog\n"
}
```

`status` is `fixed`, `not_failing`, `no_fix`, `skipped` or `rejected`; for all but `fixed` the
document has `reason` and an empty `changes`. `action` is `create`, `modify` or `delete`;
`content` is `null` for a deletion.

`lr validate --format json`:

```json
{
  "schemaVersion": 2,
  "command": "validate",
  "kind": "control-repo",
  "controlRepo": "/work/acme-standards",
  "namespace": null,
  "valid": false,
  "recipes": [
    {
      "id": "changelog-exists",
      "version": "0.1.0",
      "kind": "yaml",
      "origin": "local",
      "package": null,
      "file": "recipes/changelog-exists/recipe.yml",
      "digest": "9f2c…",
      "dependsOn": [],
      "inputs": ["content"],
      "hasFix": true
    }
  ],
  "policies": [
    {
      "name": "baseline",
      "priority": 0,
      "file": "policies/baseline.yml",
      "selector": {},
      "recipes": [{ "id": "changelog-exists", "enforcement": "advisory", "params": null, "weight": null, "fixMode": "manual" }]
    }
  ],
  "implicitPolicy": false,
  "exemptions": [
    {
      "id": "docs-changelog",
      "recipe": "changelog-exists",
      "repos": ["github:acme/docs-*"],
      "reason": "Generated sites have no releases.",
      "ticket": null,
      "expires": "2027-03-31",
      "permanent": false,
      "file": "exemptions/docs.yml"
    }
  ],
  "issues": [
    { "severity": "error", "code": "unknown_dependency", "recipeId": "a", "file": "recipes/a.yml", "message": "Recipe \"a\" depends on \"b\", which is not in the catalog" }
  ]
}
```

`kind` is `code` or `yaml`; `origin` is `local` or `package`, and the `package` of a package's
recipe is `{ name, version, namespace }`. `namespace` at the top is the one a package's name
gives its recipes when `lr validate` runs in a package, and `null` in a control repo. Issue
codes: `invalid_config`, `load_failed`, `duplicate_id`, `duplicate_template`,
`unknown_dependency`, `dependency_cycle`, `invalid_param_defaults`, `missing_template`,
`dependencies_not_installed`, `package_unavailable`, `package_incompatible`,
`package_namespace`, `package_part`, and the warning `package_engine_unstated`. For policies
and exemptions: `invalid_policy`, `invalid_exemption`,
`duplicate_policy`, `priority_tie`, `unknown_recipe`, `invalid_params`, `dependency_off`,
`duplicate_exemption`, `exemption_too_long`, and the warnings `exemption_expired` and
`recipe_not_applied`. `implicitPolicy` is `true` when the control repo has no `policies/`:
every recipe is then enforced on every repository.

## A checkout and a commit

`lr run` on a directory and the server look at the same repository through different windows.
`lr run --repo <url>` uses the server's window, and gives the server's results.

| | `lr run --repo <path>` | The server, and `lr run --repo <url>` |
|---|---|---|
| Which files | The working tree as it is now: uncommitted changes and untracked files included, files ignored by Git excluded. | The head commit of the default branch, as the provider's archive of it. |
| Other branches | Whichever is checked out. | Never. |
| Git LFS | The real files, when they were pulled. | The pointer files, unless the repository is set to include LFS objects in archives. |
| Submodules | Their files, when they were initialized. | An empty directory. |
| Files marked `export-ignore` in `.gitattributes` | Present. | Absent: the provider leaves them out of archives. |
| Symbolic links | Followed when they stay inside the repository. | The same; links that point outside are left out. |
| Settings, organization | Only what `--context` supplies; recipes that need more are skipped. | From the provider. |
| Attributes | `--attr` and `--context`. | The provider's (on GitHub: custom properties), plus `--attr` and `--context` with `lr`. |
| Size | Unlimited. | Repositories larger than `execution.maxArchiveMb` are not evaluated on the server. |

A recipe that passes on your checkout and fails on the server is nearly always reading a file
that is not committed, or not on the default branch.

## Limits of this version

- **Locally, recipes run inside the `lr` process.** That is fine for your own organization's
  recipes on your own machine; it is not a security boundary, and the 60-second timeout cannot
  interrupt a recipe stuck in a synchronous loop. On the server every repository is evaluated
  in a separate process ([isolation levels](operations.md#isolation-levels)).
- **GitHub, and Azure DevOps Services.** No other provider, and no Azure DevOps Server.
- **Policies and exemptions are files in the control repo.** They cannot be created through
  the API or the [web UI](ui.md); see the
  [limits of policies](policies.md#limits-of-this-version).
- **`lr` opens no pull requests.** Locally a fix can be shown and applied to a working tree.
  Delivery as a pull request is the server's ([Fixes](fixes.md)).
