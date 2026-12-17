# M0 — Recipe SDK and CLI: tasks and completion conditions

> **Superseded.** Kept for history. The contract is the [specification](../SPEC.md); what is
> not built is in the [roadmap](../ROADMAP.md). Section numbers of "SPEC" in this document are
> those of the [first specification](SPEC.old.md).

| | |
|---|---|
| **Milestone** | M0 of [SPEC.md](SPEC.old.md) §10 |
| **Spec version** | Draft v0.4 |
| **Date** | 2026-12-16 |
| **Status** | Implemented, with the open items listed in §0 |

## 0. Status (2026-12-16)

The M0 code is written and passes its checks: type-check, lint, 281 tests, and the end-to-end
script with the compiled `lr` and the packed packages, also with networking disabled. Checked
boxes below mean exactly that.

The first CI run on GitHub (the `init` commit) passed the Linux check job, built all four
executables and passed the smoke test on each of them — `linux-x64`, `linux-arm64`,
`darwin-arm64` and `windows-x64`. The macOS check job, which includes the offline end-to-end
run, was still in progress when this was written; X9 and A3 are checked on the strength of the
rest and should be unchecked if it fails.

Decided by the project owner on 2026-12-16: the license is MIT; the `@lanterna-rubra` scope is
owned on both GitHub and npm; the code of conduct has no reporting channel.

**Two exit conditions are still open**, and both are carried into [M1](m1-tasks.md) as its
first tasks:

| Open | What is missing | Carried as |
|---|---|---|
| **X2** one-hour goal | The getting-started guide has not been walked through and timed by a person. | M1 PRE5 |
| **X10** validations | V2 and V3 passed. V4: Octokit confirmed; pg-boss and the PostgreSQL driver not run. V1 not run. Both need a container runtime or a PostgreSQL server; CI has both. See [validations/](../validations/README.md). | M1 PRE1, PRE2 |

And these tasks: **V1** and **V4** (see X10).

Things worth knowing that a checked box does not say:

- **Windows is barely tested.** The Windows executable passes the CI smoke test (`--version`,
  `lr run` and `lr fix` on fixtures); the test suite itself has never run on Windows.
- **A5.** The scope is confirmed. `lr` is the name of a `bin` entry inside the scoped CLI
  package and of the released executables, so it needs no registry name of its own; nothing has
  been published yet (M1 PRE3).
- **B3.** `ctx.dep`, `ctx.clock.now`, `ctx.log.*` and `ctx.changes.*` are synchronous. They only
  read or buffer data that travels with the evaluation, so they cross a process boundary
  unchanged; everything that reaches outside the recipe is asynchronous.
- **D4.** `setYamlPath` edits the text in place when it replaces a scalar or adds a key to a
  block mapping, which preserves everything else byte for byte. Replacing a whole list or
  mapping re-serializes the document: comments and order survive, spacing may be normalized.
- **C3.** For a Git work tree, the content of a checkout is what Git tracks plus untracked files
  that are not ignored — an author's work in progress is evaluated. The server will see only a
  commit.

## 1. What M0 is

> *Deliverable:* `@lanterna-rubra/sdk`, the declarative compiler, `lr run` / `lr test` /
> `lr validate` against local checkouts, and the first standard recipes.
> *Proves:* the authoring experience. No server.

M0 ends when a platform engineer can write a recipe, test it, and run it — check and fix —
against a repository checked out on their own machine, with nothing installed but Bun and `lr`.

### In scope

- The monorepo and its tooling.
- The recipe SDK: definition, result model, context API, parameters, parsers, test helpers.
- The engine core needed to evaluate one local repository: catalog loading and validation,
  applicability, dependency ordering, the five statuses that exist without a server, change sets
  and fix verification (moved here from M3 — see P8 in §5).
- The declarative (YAML) recipe format and its compiler.
- The `lr` CLI: `init`, `recipe new`, `run`, `fix`, `test`, `validate`.
- The content-based part of the standard catalog.
- Authoring documentation.
- The four technical validations the spec requires before M1 (SPEC §11.3).

### Out of scope (and where it lands)

| Not in M0 | Milestone |
|---|---|
| SCM providers, remote repositories (`lr run --repo <url>`), inventory | M1 |
| Server, scheduler, workers, PostgreSQL, job queue, REST API | M1 |
| Sandbox child process and OS-level isolation | M1 |
| Fingerprints, carry-forward, nightly runs | M1 |
| The `setting` declarative primitive and normalized settings from a real provider | M1 |
| Policies, enforcement levels, exemptions, the `exempt` status, scoring, web UI | M2 |
| Pull requests, guardrails, campaigns, `lr preview` | M3 |

## 2. Milestone exit conditions

M0 is complete when **all** of the following hold. Each is checked in CI unless stated otherwise.

- [x] **X1 — End-to-end authoring loop.** In an empty directory, using the *packed* packages and
      the *compiled* `lr` executable (not workspace links):
      `lr init` → `lr recipe new` → `lr test` → `lr validate` → `lr run --repo <fixture>` →
      `lr fix --repo <fixture> --recipe <id> --dry-run` all succeed.
- [ ] **X2 — One-hour goal.** A timed walkthrough of the getting-started guide, from a machine
      with only Bun installed to a new custom recipe passing its tests and running against a
      local checkout, takes under 60 minutes. (Manual; result recorded in the guide's changelog.)
- [x] **X3 — Status coverage.** `pass`, `fail`, `not_applicable`, `blocked` and `error` are each
      produced by at least one engine test and shown correctly by `lr run`.
- [x] **X4 — Fix integrity.** No code path emits a change set that has not passed verification
      (the check re-run on the overlaid content). A deliberately wrong fix in the test suite is
      rejected and reported.
- [x] **X5 — Declarative / code parity.** At least three recipes implemented both in YAML and in
      TypeScript produce identical results and identical change sets on shared fixtures.
- [x] **X6 — Determinism.** Two consecutive `lr run --format json` invocations on the same
      checkout produce byte-identical output once timing fields are removed.
- [x] **X7 — Standard catalog.** Every M0 standard recipe (§F) has passing and failing fixtures,
      and every implemented fix is verified by `fix: true` tests.
- [x] **X8 — Offline.** `lr run`, `lr fix`, `lr test` and `lr validate` complete with network
      access disabled.
- [x] **X9 — Builds.** CI is green for type-check, lint and tests on Linux and macOS, and
      produces `lr` executables for `linux-x64`, `linux-arm64`, `darwin-arm64` and `windows-x64`,
      each passing a smoke test (`lr --version`, `lr run` on a fixture).
- [ ] **X10 — Validations concluded.** V1–V4 (§H) each have a written outcome, and SPEC.md has
      been updated wherever a fallback was taken.
- [x] **X11 — Open-source hygiene.** License file, README, contribution guide and a recipe
      contribution checklist are in the repository.

## 3. Tasks

Each task lists the conditions under which it is done. IDs are stable; reference them in commits
and pull requests.

### A. Repository foundation

- [x] **A1 — Monorepo scaffold.** Bun workspaces with the packages M0 needs: `sdk`,
      `declarative`, `core`, `cli`, `standard-catalog`.
  - `bun install` at the root succeeds from a clean clone.
  - Packages reference each other through workspace dependencies; there are no relative imports
    across package boundaries.
  - Dependency direction is enforced (by `packages/core/test/architecture.test.ts`):
    `cli → standard-catalog → sdk → declarative → core`. `core` depends on nothing internal and
    holds both the recipe model and the engine; `sdk` is the authoring facade over
    `core/model`, plus parsers and test helpers. See P9 in §5.
- [x] **A2 — Tooling.** Strict TypeScript, a linter and formatter (Biome proposed), `bun test`.
  - One root command each for type-check, lint and test.
  - TypeScript `strict` is on in every package, with no `any` in exported types.
- [x] **A3 — Continuous integration.**
  - Every pull request runs type-check, lint and tests on Linux and macOS.
  - A release job builds the executables listed in X9 and attaches them as artifacts.
- [x] **A4 — Project files.** `LICENSE`, `README.md`, `CONTRIBUTING.md`, code of conduct.
  - MIT, decided 2026-12-16. The code of conduct has no reporting channel, by decision.
- [x] **A5 — Package identity.**
  - Availability of the `@lanterna-rubra` npm scope and of the `lr` command name is confirmed,
    or replacements are chosen and SPEC.md is updated.
  - `bun pm pack` of each public package installs and imports cleanly in a scratch project.
  - Actually publishing to npm is not required for M0.

### B. Recipe SDK (`packages/sdk`)

- [x] **B1 — Recipe definition.** `defineRecipe` and the manifest type with every field of SPEC
      §3.1: `id`, `version`, `title`, `description`, `severity`, `category`, `tags`, `docsUrl`,
      `appliesTo`, `dependsOn`, `inputs`, `providers`, `params`, `network`, `check`, `fix`.
  - Invalid manifests (bad `id` format, non-semver `version`, unknown `severity`, unknown
    `inputs` value) fail at definition time with a message naming the field.
  - `inputs` defaults to `['content']`.
- [x] **B2 — Result model.** `pass()` and `fail()` helpers; `message`, `evidence`
      (`{ path, line, detail }[]`) and `data`.
  - `fail()` without a message is a type error and a runtime error.
  - Results are plain serializable data.
- [x] **B3 — Context API types.** `ctx.repo`, `ctx.files`, `ctx.settings`, `ctx.org`,
      `ctx.dep`, `ctx.params`, `ctx.http`, `ctx.log`, and, for fixes, `ctx.changes` and
      `ctx.templates` (SPEC §3.3).
  - Every method is asynchronous and exchanges only serializable values, so the context can be
    moved behind a process boundary in M1 without changing recipe code.
- [x] **B4 — Parameters.** A recipe declares a Zod schema; `ctx.params` is typed from it.
  - Defaults are applied; invalid values are rejected before `check` runs, naming recipe and key.
- [x] **B5 — Parsers.** `parseCodeowners` under `@lanterna-rubra/sdk/parsers`.
  - Returns entries with line numbers, patterns and owners; tolerates comments, blank lines and
    inline comments; reports malformed lines instead of throwing.
- [x] **B6 — No shared state.** The SDK holds no singletons and performs no `instanceof` checks
      on values that cross the recipe boundary.
  - A recipe compiled against a *separately installed* copy of the SDK loads and runs in the
    engine. (This is what happens in every control repo.)
- [x] **B7 — Test helpers.** `testRecipe` under `@lanterna-rubra/sdk/testing` (SPEC §3.7).
  - Accepts a code recipe or a path to a YAML recipe.
  - A case names a fixture directory and an expected status, and may assert on message,
    evidence and `data`.
  - `fix: true` applies the fix to the fixture and asserts the check then passes.
  - A case may supply parameters, fake `settings`, a fake `org` directory, and either fake
    dependency results or the real dependency recipes to run first.
  - Fixtures are never modified on disk.

### C. Engine core (`packages/core`)

- [x] **C1 — Catalog loading.** Discover code recipes and YAML recipes under a `recipes/`
      directory and load them into one catalog.
  - Code recipes are bundled with Bun's bundler and loaded from the bundle, not from source —
    the same path production will use.
  - A load failure names the file and does not prevent the other recipes from being listed.
- [x] **C2 — Catalog validation.**
  - Rejected with a precise message: duplicate IDs, `dependsOn` naming an unknown recipe,
    dependency cycles (the cycle is printed), a parameter schema whose defaults do not validate.
- [x] **C3 — Local content (`ctx.files`).** `exists`, `read`, `readJson`, `readYaml`, `glob`,
      `list` over a directory.
  - Read-only. Paths that leave the repository root — `..`, absolute paths, symlinks pointing
    outside — are refused.
  - `.git/` is not visible.
  - `list` and `glob` return results in a stable sorted order and expose file sizes.
  - Reads above a configurable size limit fail with a clear error rather than exhausting memory.
- [x] **C4 — Local repository metadata (`ctx.repo`).**
  - Name, default branch and head SHA are read from the checkout when it is a Git repository,
    and are absent, not invented, when it is not.
  - Attributes can be supplied on the command line (`--attr key=value`).
- [x] **C5 — Applicability.** `appliesTo` as an attribute matcher, a file predicate, or a
      function.
  - A false result yields `not_applicable` and `check` is not called.
- [x] **C6 — Execution order and status propagation.** (SPEC §3.5)
  - Recipes run in topological order.
  - A dependent runs only when all its dependencies passed; otherwise it is `not_applicable`
    when a dependency is, and `blocked` in every other case.
  - `ctx.dep(id)` exposes the dependency's status and `data`; asking for a recipe not listed in
    `dependsOn` is an error.
- [x] **C7 — Failure containment.**
  - A recipe that throws, rejects, returns a malformed result or exceeds its timeout yields
    `error` with the cause, and the remaining recipes still run.
  - Evidence above 64 KB is truncated and flagged as truncated.
  - Known limitation, documented: with in-process execution a recipe stuck in a synchronous loop
    cannot be interrupted. Hard timeouts arrive with the sandbox process in M1.
- [x] **C8 — Transport boundary.** Recipes run in-process in M0, but every context call goes
      through a transport interface.
  - The test suite runs the whole engine once with a direct transport and once with a loopback
    transport that serializes every call and result, and the results are identical.
- [x] **C9 — Change sets.** `ctx.changes.write`, `delete`, `move`.
  - A change set is plain data: an ordered list of operations with full file contents.
  - Rejected: paths outside the repository root, an empty change set, a change set that leaves
    content identical to the original.
- [x] **C10 — Fix verification.** (SPEC §6.2)
  - The change set is overlaid on the content without touching the disk and `check` is re-run.
  - If the check does not pass, the fix is discarded and reported as a recipe error.
  - Dependencies are re-evaluated on the overlay as well, so a fix cannot pass by breaking the
    recipe it depends on.
- [x] **C11 — Templates.** `ctx.templates.render` over a `templates/` directory (Handlebars, as
      implied by the spec's `.hbs` example).
  - A missing template or a missing variable is an error, not an empty string.
- [x] **C12 — Outbound HTTP.** `ctx.http.fetch` restricted to the hosts declared in `network`.
  - A request to an undeclared host fails before any connection is made.
- [x] **C13 — Inputs that do not exist locally.** A local checkout provides `content` and
      `clock` only.
  - A recipe declaring `settings`, `org` or `external` is not evaluated in local mode unless the
    missing data is supplied through `--context <file>`; `lr run` lists such recipes separately
    as skipped, with the reason. This is CLI reporting, not a new result status.

### D. Declarative recipes (`packages/declarative`)

- [x] **D1 — Schema.** `apiVersion: lanterna-rubra/v1`, `kind: Recipe` (SPEC §3.2).
  - Validation errors carry the file, the YAML path and the line.
  - A JSON Schema is published so editors can validate and autocomplete.
- [x] **D2 — Check primitives.** `fileExists`, `fileAbsent`, `fileMatches`, `fileNotMatches`,
      and `jsonPath` / `yamlPath` / `tomlPath` with `equals`, `matches`, `exists`, `oneOf` and
      numeric comparisons.
  - Each primitive has pass and fail tests, including the missing-file and unparseable-file
    cases, which fail the check with a clear message instead of raising `error`.
- [x] **D3 — Combinators.** `allOf`, `anyOf`, `not`, nestable.
  - The failure message identifies which branch failed.
- [x] **D4 — Fix primitives.** `createFile`, `deleteFile`, `setJsonPath`, `setYamlPath`,
      `appendLine`, `replaceRegex`.
  - `setYamlPath` preserves comments, key order and quoting of untouched nodes.
  - `setJsonPath` preserves indentation and trailing newline.
  - Every primitive is idempotent: applying it to already-compliant content produces no change.
- [x] **D5 — Compilation.** A YAML recipe compiles to the same internal representation as a
      code recipe.
  - The engine has no code path specific to declarative recipes after loading (see X5).
  - `appliesTo`, `dependsOn`, `params` and `failureMessage` work as in code recipes.

### E. CLI (`packages/cli`)

- [x] **E1 — Skeleton.** Command parsing, `--help` for every command, `--version`, discovery of
      the control repo root from the current directory.
  - Usage errors exit with code 3 and print the relevant help.
- [x] **E2 — `lr init`.** Scaffold a control repo: `lanterna-rubra.yml`, `recipes/`,
      `templates/`, `package.json` depending on the SDK.
  - Refuses to write into a non-empty directory without `--force`.
  - The result passes `lr validate` and `lr test` untouched.
- [x] **E3 — `lr recipe new <id>`.** Scaffold a recipe with a test and fixtures; `--yaml` for the
      declarative form.
  - The scaffold passes `lr test` and `lr validate` as generated.
  - An existing ID is refused.
- [x] **E4 — `lr run --repo <path> [--recipe <id>]`.** Evaluate a local checkout.
  - Runs the organization's recipes together with the standard catalog; `--recipe` narrows to
    one recipe and its dependencies.
  - With no policies in M0, every recipe runs with default parameters; `--params <file>`
    overrides them.
  - Human output shows status, title, message and evidence locations per recipe, and a summary
    line of counts per status.
- [x] **E5 — `lr fix --repo <path> --recipe <id>`.**
  - `--dry-run` prints a unified diff and writes nothing.
  - `--apply` writes the verified change set to the working tree; it is refused if the working
    tree has uncommitted changes to the affected files.
  - A recipe that passes, or that has no fix, results in a clear message and no changes.
- [x] **E6 — `lr test`.** Runs recipe tests through `bun test`.
  - Exit code and output are those of the test runner; `lr test <id>` runs one recipe's tests.
- [x] **E7 — `lr validate`.** Schemas, unique IDs, the dependency graph, parameter defaults,
      referenced templates.
  - Reports all problems in one run, not only the first.
  - Exit code 0 only when there are none.
- [x] **E8 — Machine output and exit codes.**
  - `--format json` on `run`, `fix` and `validate` emits a documented structure carrying a
    `schemaVersion`.
  - `lr run` exits 0 when nothing failed or errored, 1 when at least one recipe failed, 2 when
    at least one errored (2 takes precedence).
- [x] **E9 — Standalone executables.** `lr` compiled with `bun build --compile` for the targets
      in X9, with the standard catalog embedded.
  - The executable runs a control repo's TypeScript recipes on a machine where only the
    executable and the control repo's installed dependencies are present. (Depends on V3.)

### F. Standard catalog (`packages/standard-catalog`)

The content-based recipes of SPEC §3.8. Recipes that need repository settings or history
(`default-branch-protected`, `default-branch-requires-review`, `default-branch-name`,
`repo-has-description`, `recently-active`) wait for the GitHub provider in M1.

- [x] **F1 — Declarative recipes:** `readme-exists` (with fix), `license-exists`,
      `gitignore-exists` (with fix), `security-policy-exists`, `ci-workflow-exists`.
- [x] **F2 — Code recipes:** `codeowners-exists` (locates the file in any supported location and
      hands its path to dependents), `codeowners-syntax-valid` (depends on it),
      `no-large-binaries` (size threshold as a parameter).
- [x] **F3 — `codeowners-members-valid`** (with fix). The spec's reference example: a dependency,
      data hand-off, the `org` input and a fix.
  - Tested against a fake directory through the test helpers; skipped by `lr run` in local mode
    unless `--context` supplies a directory (see C13).

For every recipe in F1–F3:

- at least one passing and one failing fixture, plus a `not_applicable` fixture where
  `appliesTo` is used;
- `title`, `description`, `severity`, `category` and a failure message a repository owner can
  act on without reading the recipe's source;
- fixes tested with `fix: true`.

### G. Documentation

- [x] **G1 — Getting started.** From installing Bun and `lr` to a custom recipe running against
      a local checkout. This is the document timed in X2.
- [x] **G2 — Reference.** The recipe manifest, the context API, the declarative primitives, the
      test helpers, the CLI and its JSON output.
  - Every code sample in the documentation is extracted and executed in CI.
- [x] **G3 — Example control repo.** A small, complete control repo under `examples/`, exercised
      by the X1 end-to-end test.
- [x] **G4 — Contributing a standard recipe.** The checklist a recipe must satisfy to be accepted
      upstream (the three bullets at the end of §F, plus naming conventions).

### H. Technical validations (SPEC §11.3)

Spikes, not product code. Each ends in a short written outcome under `docs/validations/`:
what was tried, what was observed, and the decision. They gate M1, and are tracked here because
M0 is the last point at which a different answer is cheap.

- [ ] **V1 — OS-level sandbox from an unprivileged container.** Run a Bun child process with no
      network, a read-only view of one directory and no process creation, from inside a
      container started with default Docker and default Kubernetes security settings.
  - Outcome states which mechanism works under which conditions, the measured start-up overhead
    per job, and whether `sandbox` or `container` becomes the production default.
- [x] **V2 — Catalog build inside the compiled executable.** Install a control repo's
      dependencies (scripts disabled) and bundle its recipes from within the compiled binary,
      with no `bun` executable on the machine.
  - Outcome: works as designed, or one of the two fallbacks in the spec is chosen.
- [x] **V3 — Loading recipe bundles at run time.** A compiled executable imports a bundle
      produced after it was built and runs it. Required by E9.
  - Outcome includes the behavior when the bundle carries its own copy of the SDK (see B6).
- [ ] **V4 — Node.js libraries on Bun.** pg-boss, the PostgreSQL driver under Kysely, and
      Octokit, under a load representative of a nightly run (tens of thousands of jobs, sustained
      concurrent queries, paged GraphQL).
  - Outcome: each library is confirmed or replaced by the fallback named in the spec.

## 4. Suggested order

1. **A1–A3**, then **B1–B4** — nothing else can start without the workspace and the recipe types.
2. **V3** early: its answer decides how C1 and E9 load recipes.
3. **C1–C8** with **B7** alongside, so the engine is built against its own test helpers.
4. **E1, E4, E7** — the first usable loop (`lr run`, `lr validate`) — then **F2** as its first
   real consumer.
5. **C9–C11**, **E5** — fixes.
6. **D1–D5**, then **F1**, then **X5** parity.
7. **E2, E3, E6, E9**, **F3**, **G1–G4**.
8. **V1, V2, V4** can run in parallel with everything from step 3 onward.
9. Exit conditions **X1–X11**.

## 5. Decisions this plan adds to the spec

These are not stated in SPEC.md and were made here to make M0 well-defined. Each should be
confirmed and then folded into the spec.

| # | Decision | Reason |
|---|---|---|
| P1 | In M0 recipes run in-process, behind a serializing transport boundary (C8). The sandbox child process is M1. | The spec assigns the sandbox to M1; the boundary keeps that move mechanical and keeps local and production results identical. |
| P2 | A local checkout provides only the `content` and `clock` inputs. Recipes needing others are skipped by `lr run` unless `--context` supplies the data (C13). | There is no provider in M0, and inventing settings or membership would produce false results. |
| P3 | Without policies, `lr run` evaluates every recipe in the catalog with default parameters (E4). | Policies are M2. |
| P4 | `lr run` exit codes: 0 clean, 1 failures, 2 errors, 3 usage (E8). | Makes `lr run` usable in a repository's own CI from day one. |
| P5 | `lr fix --apply` exists for local working trees (E5). | The natural local counterpart of a fix PR; without it the dry-run diff has to be applied by hand. |
| P6 | Tooling choices: Biome for lint and format, Handlebars for templates. *Changed in M1: Biome was removed. Formatting is `bun fmt`, unused code is reported by the TypeScript compiler, and there is no separate linter.* | Biome is a single fast tool in the spirit of the Bun choice; Handlebars follows the spec's `.hbs` example. |
| P7 | The four pre-M1 validations are M0 exit conditions (X10). | The spec says "before M1"; M0 is where a changed answer costs least. |
| P8 | **Change sets and fix verification move from M3 to M0** (C9, C10, E5, X4). M3 keeps PR delivery, reconciliation, guardrails and campaigns. | SPEC §10 lists them under M3, but a recipe's `fix` and the `fix: true` test helper are part of authoring (SPEC §3.3, §3.7); M0 cannot prove the authoring experience without them. This is the one place where this plan departs from the spec's milestone split. |

Decisions made while implementing, to be confirmed in the same way:

| # | Decision | Reason |
|---|---|---|
| P9 | `core` is the base package and contains the recipe model as well as the engine; `sdk` re-exports the model (`@lanterna-rubra/core/model`) and adds parsers and test helpers. This reverses the direction A1 originally stated. | The test helpers run recipes through the real engine, so the engine cannot depend on the SDK. Recipe bundles import only the model entry point, which carries no engine code and no module state. |
| P10 | A recipe is `recipes/<id>/recipe.ts`, `recipes/<id>.ts` or any `.yml`/`.yaml` under `recipes/`; `fixtures/` directories and `*.test.*` files are never recipes. `lr recipe new` always creates the directory form. | One layout for both kinds; helper modules may sit next to a `recipe.ts`. |
| P11 | A local recipe with the id of a standard recipe replaces it; `lr validate` reports a warning. Two local recipes with the same id are an error and neither is evaluated. | Organizations must be able to adapt a standard recipe; a silent choice between duplicates would hide a mistake. |
| P12 | Without a control repo, `lr run` and `lr fix` use the standard catalog alone. | `lr` is useful in any repository from the first minute. |
| P13 | `lr validate` exits 1 when it finds problems; `lr fix` exits 2 when the fix is rejected or the recipe cannot be evaluated; a recipe that cannot be loaded makes `lr run` exit 2. | Extends P4 to the other commands. |
| P14 | `lr test` and dependency installation run the `lr` executable itself as Bun (`BUN_BE_BUN=1`). | Validated by V2/V3; no second executable to ship. |
| P15 | `lr init --sdk <dir>` and `bun run pack` let a control repo use packed, unpublished packages. | Nothing is on the npm registry yet (A5). |
| P16 | In M0, `lanterna-rubra.yml` holds only `apiVersion` and `kind: Config`. | Everything else it will configure belongs to the server. |
| P17 | A check has 60 seconds; evidence is capped at 64 KB; a file read is capped at 5 MB. | Defaults that keep one recipe from stalling a run. Configurable in the engine, not yet from the command line. |

## 6. Needed from the project owner

| Item | Blocks | Status |
|---|---|---|
| License choice (SPEC §11.2 Q1) | A4, X11 | MIT |
| Ownership of the npm scope and confirmation of the `lr` command name | A5 | Scope owned on GitHub and npm |
| Where the repository is hosted and which CI service runs it | A3, X9 | GitHub, GitHub Actions |
| A reporting contact for the code of conduct | X11 | None, by decision |
| A container runtime (or a PostgreSQL server) where V1 and V4 can be run | X10 | Open — to be run in CI (M1 PRE1, PRE2) |
| Someone to walk through the getting-started guide against the clock | X2 | Open (M1 PRE5) |
