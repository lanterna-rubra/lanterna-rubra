# Lanterna Rubra — Product Specification & Architecture

> **Superseded.** Kept for history. The contract is the [specification](../SPEC.md); what is
> not built is in the [roadmap](../ROADMAP.md).

| | |
|---|---|
| **Status** | Draft v0.4 |
| **Date** | 2026-12-16 |
| **Distribution** | Open source, self-hosted |
| **Scope** | Product definition, functional specification, architecture, delivery plan |

---

## 1. Overview

### 1.1 Problem

Organizations accumulate hundreds or thousands of Git repositories spread across GitHub
organizations and Azure DevOps projects. Each organization has standards it expects those
repositories to meet — a README, a valid `CODEOWNERS`, branch protection, an approved CI template,
a pinned base image, a license header — but there is no practical way to:

- know which repositories comply and which do not,
- see whether things are getting better or worse over time,
- fix a problem in 800 repositories without 800 manual pull requests.

Standards live in wiki pages; compliance is checked by hand, once, during an audit.

### 1.2 Product vision

**Lanterna Rubra is a self-hosted engine that continuously evaluates every repository in an
organization against a catalog of organization-written _recipes_, scores the results, tracks them
over time, and proposes fixes as pull requests.**

A recipe is a small, versioned unit of organizational policy: it *checks* one thing about a
repository and, optionally, knows how to *fix* it. The organization writes its own recipes — the
product is the engine, the SDK, the scheduler, the data store and the reporting around them.

**The engine is deliberately domain-neutral.** It has no opinion about what a standard is.
Anything that can be expressed as "inspect a repository, decide pass or fail, optionally propose a
change set" is a legitimate recipe: documentation hygiene, ownership, CI/CD configuration,
security posture, license compliance, pinned versions and dependency upgrades, large-scale
migrations. What the product is used for is bounded by the organization's imagination, not by a
list of supported use cases.

### 1.3 Goals

1. **Coverage** — evaluate every repository the organization owns, across providers, every night.
2. **Extensibility** — an engineer can write, test and ship a new recipe in under an hour.
3. **Efficiency** — nightly cost is proportional to what *changed*, not to the size of the estate.
4. **Actionability** — every failure explains itself and, where possible, comes with a one-click fix PR.
5. **Visibility** — a score per repository, roll-ups across the organization, and trends over time.
6. **Safety** — the system can never flood repositories with PRs, leak credentials to recipe code,
   or silently report stale results as fresh.

### 1.4 Non-goals (v1)

- **Not a merge gate.** Lanterna Rubra does not run on pull requests or block merges. It evaluates
  the default branch after the fact. (PR-time checks are a roadmap item.)
- **No built-in domain machinery.** The product ships an engine, not domain expertise. It does
  not bundle a vulnerability database, a package-registry resolver or a static analyzer. This is
  a statement about what the *core* contains, not about what the product can be used for: a
  recipe is free to bump a pinned dependency, call an internal registry, or run a scanner and
  report its findings (see `network` and the `external` input, §3.1 and §5.2). Such recipes are
  first-class citizens; they are simply written by the organization or the community rather than
  hard-wired into the engine.
- **No direct settings mutation.** Fixes are delivered only as pull requests. Problems that live in
  repository *settings* (e.g. branch protection) are detected and reported but not auto-remediated.
- **No SaaS / multi-tenancy.** One installation serves one organization (which may span several
  GitHub orgs and ADO organizations).
- **Default branch only.** Other branches are not evaluated.

### 1.5 Personas

| Persona | Needs |
|---|---|
| **Platform / DevEx engineer** (primary) | Author recipes, define policies, roll standards out gradually, run fix campaigns, monitor engine health. |
| **Repository owner / team lead** | See what is failing in *my* repos and why, merge fix PRs, request exemptions. |
| **Engineering leadership** | Organization-wide posture, trend, comparison between groups. |
| **Security / compliance** | Evidence that a control is in place across the estate, at a point in time, with an audit trail of exemptions. |
| **Community contributor** | Contribute recipes to the standard catalog, or a new provider, without touching the engine core. |

### 1.6 Open source

Lanterna Rubra is an open-source project, developed in the open.

- **Everything needed to run it is open:** engine, providers, SDK, CLI, web UI, standard catalog
  and deployment manifests. There is no closed edition.
- **Published artifacts:** the SDK as an npm package, the CLI as standalone executables (and an
  npm package), the server as a public container image, and a Helm chart.
- **Designed for contribution.** The seams where the community is most likely to contribute are
  explicit, stable interfaces (§8.11): SCM providers, recipes for the standard catalog,
  notification channels, attribute sources, ownership resolvers and access policies.
- **An organization's own recipes stay private.** They live in its control repo (§4.1) and are
  never part of the upstream project unless the organization chooses to contribute them.
- **No phone-home.** An installation sends no telemetry to the project.
- **License:** MIT.

---

## 2. Core concepts

| Term | Definition |
|---|---|
| **Connection** | A configured link to one SCM tenant: a GitHub organization (via GitHub App installation) or an Azure DevOps organization (via service principal). |
| **Repository** | A repo discovered through a connection. Identified by the provider's immutable ID, so renames and transfers keep their history. |
| **Attributes** | Key/value labels attached to a repository (`org`, `project`, `visibility`, `languages`, topics, custom properties, …), taken from provider metadata (§4.4). Used for targeting and for roll-ups. |
| **Recipe** | A versioned check, with an optional fix, written in TypeScript or declarative YAML (§3). |
| **Catalog** | The set of recipes available to an installation: the built-in *standard catalog* plus the organization's own recipes. |
| **Control repo** | A Git repository owned by the organization that holds its recipes, policies, exemptions and templates. The single source of configuration (§4.1). |
| **Policy** | Binds recipes to a set of repositories with an enforcement level, parameters, weight and fix mode (§4.2). |
| **Exemption** | A time-boxed, approved waiver of one recipe for one or more repositories (§4.3). |
| **Run** | One execution of the pipeline (normally nightly) across the estate (§5). |
| **Evaluation** | One execution of one recipe's check against one repository at one commit. |
| **Result** | The outcome of an evaluation: a status (§3.6) plus evidence. |
| **Finding** | The lifecycle of a failure for a (repository, recipe) pair, from first seen to resolved. |
| **Fix** | A change set produced by a recipe that makes its own check pass, delivered as a pull request (§6). |
| **Score** | A 0–100 number (and letter grade) summarizing a repository's results (§7.1). |

---

## 3. Recipes

### 3.1 Anatomy

Every recipe has:

| Field | Required | Purpose |
|---|---|---|
| `id` | yes | Stable, unique, kebab-case identifier (`codeowners-exists`). Never reused. |
| `version` | yes | Semver, for humans and changelogs. |
| `title`, `description` | yes | Shown in the UI and in fix PR bodies. |
| `severity` | yes | `critical` \| `high` \| `medium` \| `low`. Drives the default scoring weight. |
| `category`, `tags` | no | Grouping in the UI (`documentation`, `ownership`, `ci`, `security`, …). |
| `docsUrl` | no | Link to the organizational standard that justifies the recipe. |
| `appliesTo` | no | Intrinsic applicability — when the recipe *makes sense* (§3.4). |
| `dependsOn` | no | Recipes that must pass first (§3.5). |
| `inputs` | no | What the result depends on, for change detection (§5.2). Defaults to `['content']`. |
| `providers` | no | Restrict to `github` and/or `azure-devops`. Defaults to all. |
| `params` | no | Schema of tunable parameters, with defaults. Values are supplied by policies. |
| `network` | no | Allow-list of hosts the recipe may call. Default: none. |
| `check` | yes | Produces a result. Must be read-only and deterministic for a given set of inputs. |
| `fix` | no | Produces a change set that makes `check` pass. |

### 3.2 Declarative recipes (YAML)

Most organizational standards are simple assertions about files. These need no code.

```yaml
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: readme-exists
  version: 1.0.0
  title: Repository has a README
  severity: medium
  category: documentation
spec:
  check:
    anyOf:
      - fileExists: README.md
      - fileExists: README.rst
  failureMessage: No README found at the repository root.
  fix:
    createFile:
      path: README.md
      template: templates/readme.md.hbs
```

**Check primitives (v1):** `fileExists`, `fileAbsent`, `fileMatches` / `fileNotMatches` (regex),
`jsonPath` / `yamlPath` / `tomlPath` assertions (`equals`, `matches`, `exists`, `oneOf`, numeric
comparisons), `setting` assertions over normalized repository settings (§8.3), and the combinators
`allOf`, `anyOf`, `not`.

**Fix primitives (v1):** `createFile` (from template), `deleteFile`, `setJsonPath` / `setYamlPath`
(comment- and format-preserving), `appendLine`, `replaceRegex`.

Declarative recipes compile to the same internal representation as code recipes and are
indistinguishable to the rest of the engine.

### 3.3 Code recipes (TypeScript SDK)

Anything beyond the declarative primitives is written against `@lanterna-rubra/sdk`.

```ts
import { defineRecipe, pass, fail } from '@lanterna-rubra/sdk';
import { parseCodeowners } from '@lanterna-rubra/sdk/parsers';

export default defineRecipe({
  id: 'codeowners-members-valid',
  version: '1.1.0',
  title: 'Everyone in CODEOWNERS is a current member of the organization',
  severity: 'high',
  category: 'ownership',
  dependsOn: ['codeowners-exists'],
  inputs: ['content', 'org'],

  async check(ctx) {
    const { path } = ctx.dep('codeowners-exists').data;      // data handed over by the dependency
    const owners = parseCodeowners(await ctx.files.read(path));

    const invalid = [];
    for (const entry of owners.entries) {
      for (const owner of entry.owners) {
        if (!(await ctx.org.exists(owner))) {
          invalid.push({ path, line: entry.line, detail: `${owner} is not in the organization` });
        }
      }
    }
    return invalid.length === 0
      ? pass()
      : fail({ message: `${invalid.length} unknown owner(s) in ${path}`, evidence: invalid });
  },

  async fix(ctx, result) {
    const path = result.evidence[0].path;
    const cleaned = removeOwners(await ctx.files.read(path), result.evidence);  // local helper, omitted
    ctx.changes.write(path, cleaned);
    return {
      title: 'Remove former members from CODEOWNERS',
      body: 'These owners are no longer members of the organization and cannot review PRs.',
    };
  },
});
```

**The context API** is the *only* way a recipe touches the outside world:

| Surface | Purpose |
|---|---|
| `ctx.repo` | Identity and metadata: name, provider, default branch, head SHA, visibility, topics, languages, attributes. |
| `ctx.files` | Read-only view of the default branch: `exists`, `read`, `readJson`, `readYaml`, `glob`, `list`. |
| `ctx.settings` | Normalized repository settings: branch protection / branch policies, merge options, visibility (§8.3). |
| `ctx.org` | Directory lookups: `exists(handle)`, `team(slug)`, `members(team)`. |
| `ctx.dep(id)` | Status and `data` of a dependency. |
| `ctx.params` | Validated parameter values from the policy. |
| `ctx.http` | `fetch` restricted to the hosts declared in `network`. |
| `ctx.log` | Structured log lines attached to the evaluation. |
| `ctx.changes` *(fix only)* | Record file writes, deletes and moves. |
| `ctx.templates` *(fix only)* | Render templates from the control repo. |

Recipes never receive credentials, never run `git`, and never open pull requests themselves.

### 3.4 Applicability

Two independent filters decide whether a recipe is evaluated for a repository:

1. **Policy selector** — an *organizational* decision: "this standard applies to tier-1 services".
2. **Recipe `appliesTo`** — an *intrinsic* condition: "this check only makes sense where a
   `package.json` exists".

`appliesTo` may be an attribute matcher, a file predicate (`{ fileExists: 'package.json' }`), or —
in code recipes — a function `(ctx) => boolean`. If it evaluates to false the result is
`not_applicable` and the recipe has no effect on the score.

### 3.5 Dependencies

`dependsOn` declares that a recipe is only meaningful once another has passed.

- The catalog must form a DAG; cycles are rejected when the catalog is built.
- Within a repository, recipes execute in topological order.
- A recipe runs only when every dependency's *raw* status is `pass`. Otherwise:
  - dependency is `not_applicable` → the dependent is `not_applicable`;
  - any other dependency status → the dependent is `blocked`.
- A dependency may hand data to its dependents through `pass({ data })`
  (e.g. the located and parsed `CODEOWNERS` file), avoiding duplicate work.

A `blocked` recipe does not count against the score: the root cause is already counted once
through the failed dependency.

### 3.6 Result statuses

Pass/fail is not enough. The engine distinguishes six outcomes:

| Status | Meaning | Affects score | Set by |
|---|---|---|---|
| `pass` | The repository complies. | Yes (positive) | Recipe |
| `fail` | The repository does not comply. | Yes (negative) | Recipe |
| `not_applicable` | The recipe does not make sense for this repository. | No | Engine (`appliesTo`) |
| `blocked` | A dependency did not pass, so the recipe was not evaluated. | No | Engine |
| `exempt` | The recipe would count, but an approved exemption is active. | No | Engine |
| `error` | The outcome could not be determined (crash, timeout, provider failure). | No (see §5.5) | Engine |

Notes:

- **Exempt recipes are still evaluated.** The *raw* status is recorded next to the *effective*
  status, so the UI can say "exempt, and still failing" or "exempt, but already passing — the
  exemption can be removed".
- **`error` is a property of the engine or the recipe, not of the repository.** It never lowers a
  score and is surfaced on a separate recipe-health view.
- A recipe returns only `pass` or `fail`. Every `fail` carries a human-readable `message` and
  optional structured `evidence` (`{ path, line, detail }[]`, capped at 64 KB) and `data`.
- "Warning" is deliberately **not** a status. A standard that should be visible without counting
  is expressed through the `advisory` enforcement level (§4.2).

### 3.7 Authoring workflow and testing

The `lr` CLI makes recipe development a local, fast loop:

| Command | Purpose |
|---|---|
| `lr init` | Scaffold a control repo. |
| `lr recipe new <id>` | Scaffold a recipe with a test and fixtures. |
| `lr run --repo <path \| url> [--recipe <id>]` | Run recipes against a local checkout or a single remote repository and print results. |
| `lr fix --repo <path \| url> --recipe <id> --dry-run` | Print the diff a fix would produce. |
| `lr test` | Run all recipe tests. |
| `lr validate` | Validate recipes, policies and exemptions (schemas, DAG, unknown IDs, selector syntax). |
| `lr preview --recipe <id>` | Ask the server to evaluate a not-yet-merged recipe across the estate **without recording results** and report the would-be pass/fail split. |

Tests are fixture-based: a directory tree representing a repository state plus the expected
outcome.

```ts
import { testRecipe } from '@lanterna-rubra/sdk/testing';
import recipe from './codeowners-exists';

testRecipe(recipe, {
  'passes when CODEOWNERS is under .github': { fixture: 'fixtures/in-dot-github', expect: 'pass' },
  'fails when missing':                     { fixture: 'fixtures/empty',         expect: 'fail', fix: true },
});
```

`fix: true` applies the fix to the fixture and asserts that the check then passes — the same
verification the engine performs in production (§6.2).

The authoring toolchain is Bun alone: it installs the control repo's dependencies, runs the tests
(`lr test` wraps `bun test`), and is the same runtime that executes recipes in production.

`lr preview` answers the question every platform team has before merging a new standard: *"how
many repositories will this turn red?"*

### 3.8 Standard catalog

The product ships with a maintained catalog of common recipes so that an installation is useful
on day one and authors have real examples to copy:

`readme-exists`, `license-exists`, `codeowners-exists`, `codeowners-syntax-valid`,
`codeowners-members-valid`, `gitignore-exists`, `default-branch-protected`,
`default-branch-requires-review`, `default-branch-name`, `no-large-binaries`,
`ci-workflow-exists`, `security-policy-exists`, `repo-has-description`,
`recently-active` (time-based).

Organizations enable standard recipes through policies like any other recipe, and may override or
shadow them by ID.

---

## 4. Configuration: control repo, policies, exemptions

### 4.1 Control repo (configuration as code)

All organizational configuration lives in one Git repository owned by the platform team:

```
control-repo/
├── lanterna-rubra.yml        # connections, schedule, scoring, notifications, guardrails
├── recipes/
│   ├── readme-exists.yml     # declarative recipe
│   └── codeowners-members-valid/
│       ├── recipe.ts
│       ├── recipe.test.ts
│       └── fixtures/
├── policies/
│   ├── baseline.yml
│   └── tier1-services.yml
├── exemptions/
│   └── 2026-q4.yml
├── templates/
│   └── readme.md.hbs
└── package.json              # recipe dependencies, pinned by lockfile
```

Consequences of this choice:

- Every change to a standard is a reviewed, attributable, revertible pull request.
- CI on the control repo runs `lr validate` and `lr test`; a broken recipe never reaches production.
- The server tracks one configured branch. At the start of each run it resolves that branch to a
  commit and builds an immutable **catalog version** from it (§8.4). A run uses exactly one
  catalog version from start to finish.
- The web UI is primarily read-only. Its write actions are operational (trigger a fix, a rescan,
  pause auto-fix), not configuration.

### 4.2 Policies

A policy binds recipes to repositories.

```yaml
apiVersion: lanterna-rubra/v1
kind: Policy
metadata:
  name: tier1-services
  priority: 20
spec:
  selector:
    attributes: { tier: '1', archived: false }   # `tier` is a GitHub custom property here
    exclude:
      - repo: 'github:acme/legacy-*'
  recipes:
    - id: codeowners-members-valid
      enforcement: enforced
      fix: { mode: auto }
    - id: default-branch-requires-review
      enforcement: enforced
      params: { minApprovals: 2 }
      weight: 10
    - id: sbom-published
      enforcement: advisory
```

| Field | Values | Meaning |
|---|---|---|
| `enforcement` | `off` \| `advisory` \| `enforced` | `advisory` results are evaluated, shown and trended, but excluded from the score. `enforced` results count. |
| `weight` | number | Overrides the severity-derived weight (§7.1). |
| `params` | object | Validated against the recipe's parameter schema. |
| `fix.mode` | `disabled` \| `manual` \| `auto` | See §6.1. Default `manual`. |

**Resolution.** For each repository, all policies whose selector matches are applied in ascending
`priority`; for a given recipe the highest-priority entry wins as a whole. A recipe that no
matching policy mentions is not evaluated for that repository.

**Gradual rollout** is the intended lifecycle of every new standard:

1. Merge the recipe; `lr preview` shows the blast radius.
2. Enable as `advisory` — it is visible on every repository page, scores are unaffected.
3. Run a fix campaign (§6) to close the gap.
4. Promote to `enforced` once compliance is high.

Promotions and catalog changes are recorded as **annotations** on every trend chart, so that a
score drop caused by a new standard is distinguishable from a real regression.

### 4.3 Exemptions

```yaml
apiVersion: lanterna-rubra/v1
kind: Exemption
spec:
  recipe: default-branch-requires-review
  repos: ['github:acme/docs-site']
  reason: Single-maintainer static site; review requirement blocks hotfixes.
  ticket: PLAT-1432
  expires: 2027-03-31
```

- An exemption targets one recipe and one or more repositories (explicit list or selector).
- `reason` and `expires` are mandatory. The maximum duration is configurable (default 180 days);
  a permanent exemption requires an explicit `permanent: true`, which is reported separately.
- Approval is the pull-request review on the control repo; `CODEOWNERS` on `exemptions/` decides
  who may approve. The approver and merge commit are captured in the audit log.
- A notification is raised 14 days before expiry. An expired exemption simply stops applying.
- The exemption list, with ages and reasons, is a first-class report for compliance users.

### 4.4 Repository attributes and ownership

Roll-ups and selectors both operate on attributes.

**Attributes in v1** come from one source — the provider's own metadata, captured during
inventory sync:

- built-in: `provider`, `connection`, `org`, `project` (ADO), `name`, `visibility`, `archived`,
  `fork`, `languages`, `default_branch`, `created_at`, `pushed_at`;
- provider-defined: GitHub topics and custom properties, exposed as attributes under their own
  names.

Attribute resolution sits behind an `AttributeSource` interface (§8.11), so further sources — a
mapping file in the control repo, an in-repo declaration, an external catalog — can be added
without changing selectors, policies or roll-ups.

**Ownership is an abstraction only in v1.** The engine defines an `OwnershipResolver` interface
that answers "who owns this repository?" with zero or more owners (teams or people), and the data
model, API and notification routing are written against it. v1 ships **no implementation**: the
default resolver returns "unknown" for every repository. Consequently, in v1:

- there is no team roll-up dimension and no "my repositories" view; roll-ups use the attributes
  above (connection, organization, project, topic, custom property);
- notifications are routed by attribute selectors, not by owner (§7.4).

The source of truth for ownership differs widely between organizations (`CODEOWNERS`, SCM teams,
a service catalog, an HR system), which is why it is an extension point rather than a built-in
assumption.

### 4.5 Which repositories are in scope

By default the engine evaluates every repository reachable through a connection **except**
archived, disabled, empty and forked repositories. Each exclusion is configurable. Excluded
repositories remain in the inventory, with the reason for exclusion.

---

## 5. Scan lifecycle

### 5.1 The nightly run

A run is a pipeline of seven stages. Every stage is idempotent and the run is resumable after a
crash or restart.

| # | Stage | What happens |
|---|---|---|
| 1 | **Sync configuration** | Resolve the control repo branch to a commit, build (or reuse) the catalog version, load policies and exemptions. A configuration that fails validation aborts the run and the previous night's results stand. |
| 2 | **Sync inventory** | Enumerate repositories per connection; upsert metadata, head SHA of the default branch, and a hash of normalized settings. Detect new, renamed, archived and deleted repositories. Refresh the organization directory snapshot (members, teams). |
| 3 | **Plan** | For every in-scope (repository, recipe) pair, compute the fingerprint (§5.2) and compare it with the stored one. Emit a scan job only for repositories that have at least one stale pair. |
| 4 | **Evaluate** | Workers execute scan jobs: obtain repository content once, run the stale recipes in dependency order inside the sandbox, persist results. |
| 5 | **Remediate** | For failures whose policy says `fix.mode: auto`, generate, verify and deliver fixes, within guardrails (§6). Reconcile the state of previously opened fix PRs. |
| 6 | **Aggregate** | Recompute scores, write daily snapshots and roll-ups, open and close findings. |
| 7 | **Notify** | Send digests and alerts for what *changed* in this run (§7.4). |

The schedule is a cron expression with a time zone (default `0 1 * * *`). Runs do not overlap; if
one is still in progress when the next is due, the next is skipped and an alert is raised.

### 5.2 Change detection

> *"If nothing changed since the last check, there is nothing to check."*

True — but "nothing changed" has to account for more than the repository's commits. A result can
go stale because the **code** changed, the **recipe** changed, the repository's **settings**
changed, the **organization** changed (a `CODEOWNERS` member left), or simply because **time
passed** (a "recently active" check).

The engine therefore stores a **fingerprint** with every result:

```
fingerprint = hash( recipe digest, resolved params, input versions, dependency fingerprints )
```

Each recipe declares its `inputs`, and each input contributes a version:

| Input | Version used in the fingerprint | Changes when |
|---|---|---|
| `content` *(default)* | Head commit SHA of the default branch | Someone pushes or merges. |
| `settings` | Hash of the normalized settings snapshot taken during inventory sync | Branch protection, visibility, merge options change. |
| `org` | Hash of the organization directory snapshot | Members or teams change. |
| `external` | Time bucket derived from the declared `ttl` | The TTL elapses. |
| `clock` | The run date | Every run. |

During planning:

- **Fingerprint unchanged and last status conclusive** → the result is *carried forward*. No
  evaluation, no content download, no API calls beyond inventory sync.
- **Fingerprint changed** → the pair is stale and is re-evaluated.
- **Last status was `error`** → always re-evaluated.

Because the *recipe digest* (a hash of the recipe's bundled code and spec) is part of the
fingerprint, editing one recipe re-evaluates only that recipe — across all repositories — while
the other ninety-nine results per repository are carried forward. Because *dependency
fingerprints* are included, a dependent is re-evaluated whenever its dependency was.

On a typical night only a small fraction of repositories have new commits, so only a small
fraction of the estate is touched.

**Safety net.** A full re-evaluation that ignores fingerprints runs on a configurable cadence
(default weekly) and can be triggered manually. Any difference between a carried-forward result
and its full re-evaluation is logged as a *cache inconsistency* — a signal of an under-declared
`inputs` list in a recipe.

**Future optimization.** A `content` recipe may declare the `paths` it reads; the engine can then
fingerprint only the matching tree entries so that unrelated commits do not invalidate it.

### 5.3 Evaluating a repository

One scan job handles one repository at one commit:

1. The worker obtains a short-lived, read-only, repository-scoped token from the token broker
   (§8.8).
2. Content is materialized **once** for all recipes: the provider's archive of the exact commit
   is downloaded and extracted into an ephemeral workspace. No `git` binary and no history are
   involved. If every stale recipe is settings-only, nothing is downloaded.
   Two consequences: Git LFS objects appear as pointer files, and submodules are not expanded.
3. Stale recipes run in topological order in the recipe sandbox (§8.5). Each has a timeout
   (default 60 s); the job has an overall timeout (default 10 min).
4. Results are written in a single transaction per repository — a repository is never
   half-updated.
5. The workspace is destroyed.

### 5.4 On-demand operations

| Operation | Trigger | Notes |
|---|---|---|
| Rescan one repository | UI, CLI, API | Ignores fingerprints. Used after merging a fix. |
| Run one recipe everywhere | CLI, API | Used when validating a recipe change. |
| Full run | UI, CLI, API | Ignores fingerprints. |
| Preview | `lr preview` | Evaluates a catalog from a branch; results are reported but never recorded. |

Event-driven rescans (re-evaluate a repository minutes after a push, via provider webhooks) are a
roadmap item; the fingerprint model makes them a pure trigger change.

### 5.5 Failure handling

- **Transient provider errors** (rate limit, 5xx, network) are retried with exponential backoff
  and respect provider back-off headers. A per-connection rate-limit budget is shared by all
  workers; when it is nearly exhausted, jobs for that connection pause rather than fail.
- **An `error` result does not erase knowledge.** For scoring, the last conclusive status is kept
  for a grace period (default 7 days) and marked *stale* in the UI. After the grace period the
  pair is excluded from the score and the repository is flagged *incomplete*.
- **Recipe circuit breaker.** If a recipe errors on more than a threshold (default 20%) of its
  evaluations in a run, it is suspended for the remainder of the run, its previous results are
  retained, and the platform team is alerted. One broken recipe cannot turn the dashboard red.
- **Run health** is recorded per run: repositories planned / evaluated / carried forward / failed,
  duration, API calls consumed per connection.

---

## 6. Remediation (fix pull requests)

### 6.1 Fix modes

Whether a failing recipe results in a pull request is decided per recipe, per policy:

| Mode | Behavior |
|---|---|
| `disabled` | Never propose a fix, even if the recipe implements one. |
| `manual` *(default)* | A fix is available on demand: the **Propose fix** button on a finding, `lr fix`, or the API. |
| `auto` | The nightly run opens fix PRs by itself, subject to the guardrails in §6.4. |

A **fix campaign** is the bulk form of `manual`: an operator selects a recipe (optionally narrowed
by a selector) and asks the engine to open PRs for all failing repositories at a chosen rollout
rate. Campaign progress — opened, merged, declined, still open — is tracked on the recipe page.

### 6.2 How a fix is produced

1. A fix is always generated against the **current head** of the default branch. If the head has
   moved since the last evaluation, the check is re-run first, and the fix proceeds only if it
   still fails.
   The recipe's `fix` then runs in the sandbox with the failing result and records a **change
   set** (file writes, deletes, moves) through `ctx.changes`, plus a PR title and body.
2. **Verification.** The engine overlays the change set on the repository content and re-runs
   `check`. If the check does not pass, the fix is discarded, an error is recorded against the
   recipe, and no PR is opened. *The engine never opens a PR that does not fix what it claims to.*
3. An empty change set, or one touching paths outside the repository, is rejected.
4. **Delivery.** The server — not the sandbox — applies the change set through the provider API
   on a dedicated branch and opens the pull request. On GitHub this produces commits signed and
   verified as the GitHub App.

### 6.3 Pull request conventions

- **Branch:** `lanterna-rubra/<recipe-id>` — deterministic, one per (repository, recipe).
- **Title:** from the recipe, prefixed by a configurable tag (default `[lanterna-rubra]`).
- **Body:** what is wrong, why the standard exists (`docsUrl`), what the PR changes, how to
  request an exemption, and a machine-readable footer identifying recipe and version.
- **Labels:** `lanterna-rubra` and the recipe's category.
- **Reviewers:** left to the provider's own mechanisms (`CODEOWNERS`, branch policies).
- **Grouping:** one PR per recipe by default, which keeps each PR small and independently
  mergeable. `groupBy: repository` is available for organizations that prefer one PR per repo.

### 6.4 Idempotency and guardrails

| Rule | Default |
|---|---|
| At most one open fix PR per (repository, recipe). An existing PR is **updated** in place when the fix content changes or the base moves; never duplicated. | always |
| Maximum open Lanterna Rubra PRs per repository. | 3 |
| Maximum new PRs per run, across the estate. | 50 |
| Maximum new PRs per run for a single recipe (rollout rate). | 20 |
| A PR **closed without merging** by a human is a decision: the finding is marked `fix_declined` and no new PR is opened for the cool-down period. | 30 days |
| A PR whose branch received **human commits** is never force-updated by the engine. | always |
| When the finding is resolved by other means, the now-obsolete PR is closed with an explanatory comment. | always |
| Auto-fix circuit breaker: if more than a threshold of a recipe's fix PRs are declined, auto mode is suspended for that recipe and the platform team is alerted. | 30% |
| Global kill switch pausing all PR creation. | off |
| Dry-run mode: generate and verify fixes, store diffs for inspection, open nothing. | off |

### 6.5 Closing the loop

Fix PRs are tracked from creation to outcome. When a fix PR merges, the next evaluation of that
repository passes and the finding is closed with resolution `fixed_by_lanterna_rubra`, which
allows the product to report how much of the improvement it drove directly.

---

## 7. Scoring, reporting and notifications

### 7.1 Repository score

Only **enforced** recipes with a **conclusive** effective status (`pass` or `fail`) participate.

```
score = 100 × Σ weight(passed recipes) ÷ Σ weight(passed + failed recipes)
```

| Severity | Default weight |
|---|---|
| critical | 10 |
| high | 5 |
| medium | 2 |
| low | 1 |

| Grade | Score |
|---|---|
| A | ≥ 90 |
| B | ≥ 75 |
| C | ≥ 60 |
| D | ≥ 40 |
| F | < 40 |

- **Critical cap:** a repository with at least one failing `critical` recipe cannot be graded
  above C, whatever its numeric score.
- A repository with no participating recipes has **no score** (not 100, not 0) and is listed as
  *unscored*.
- Weights, grade bands and the critical cap are configurable in `lanterna-rubra.yml`.
- `not_applicable`, `blocked`, `exempt`, `error` and `advisory` results are shown alongside the
  score but do not enter it.

### 7.2 Roll-ups and trends

- **Group score** (connection, organization, project, or any attribute): the mean of member
  repository scores.
- **Recipe compliance rate:** passing ÷ (passing + failing) over the repositories where the
  recipe is applicable.
- **Daily snapshots** are written at the end of each run for every repository, every roll-up
  dimension and every recipe. Trends are read from snapshots, never recomputed from raw history.
- **Derived metrics:** mean time to resolve a finding, regression count (pass → fail
  transitions), finding age distribution, fix PR merge rate and time-to-merge, exemption count
  and age.

### 7.3 Web UI

| View | Content |
|---|---|
| **Organization overview** | Score and trend with annotations, grade distribution, top failing recipes, biggest movers (up and down), open findings by severity, fix PR funnel. |
| **Group page** (organization / project / any attribute) | The same, scoped; ranked list of the group's repositories. |
| **Repository page** | Score, grade, history; every recipe result with status, message, evidence and "since" date; open fix PRs; active exemptions; **Propose fix** and **Rescan** actions. |
| **Recipe page** | Description and docs link; compliance rate and trend; failing repositories; campaign status; recipe health (error rate, p95 duration). |
| **Findings** | Filterable list across the estate (severity, age, attribute, recipe, fix available). |
| **Exemptions** | Active, expiring soon, expired, permanent. |
| **Runs** | Run history with stage timings, counts and errors. |

Every list is exportable as CSV and available through the API. A **score badge** (SVG) per
repository can be embedded in a README.

### 7.4 Notifications

Notifications are driven by *change*, never by the unchanged state.

| Event | Kind |
|---|---|
| Nightly digest: new failures, resolved findings, score delta | Repository event |
| Regression: an enforced recipe went pass → fail | Repository event |
| New `critical` finding | Repository event |
| Grade drop | Repository event |
| Exemption expiring in 14 days | Repository event |
| Fix PR open longer than N days | Repository event |
| Recipe circuit breaker tripped, run failed or skipped | System event |

Channels in v1: Slack and Microsoft Teams incoming webhooks, email (SMTP), and a generic signed
outgoing webhook.

**Routing.** *System events* go to the platform channel. *Repository events* are matched against
an ordered list of routing rules in `lanterna-rubra.yml`, each mapping an attribute selector to a
channel (for example, everything in ADO project `Payments` → `#payments-eng`); unmatched events
go to a default channel. Routing by repository owner becomes available once an
`OwnershipResolver` is implemented (§4.4).

### 7.5 API

A versioned REST API (`/api/v1`, described by OpenAPI) exposes everything the UI shows and every
operational action: repositories, results, findings, recipes, policies, exemptions, runs, scores,
snapshots, fix proposals and campaigns. The UI is a client of this API and has no private
endpoints. Automation authenticates with scoped API tokens.

---

## 8. Architecture

### 8.1 Components

```mermaid
flowchart TB
    subgraph SCM["Source control providers"]
        GH["GitHub"]
        ADO["Azure DevOps"]
    end

    CR["Control repo<br/>recipes, policies, exemptions"]

    subgraph LR["Lanterna Rubra installation"]
        UI["Web UI"]
        API["API server"]
        SCH["Scheduler and planner"]
        REM["Remediation service"]
        Q[("Job queue")]
        subgraph WK["Worker (N replicas)"]
            HOST["Worker host<br/>content, provider calls"]
            SB["Recipe sandbox<br/>no credentials, no network"]
        end
        DB[("PostgreSQL")]
    end

    CLI["lr CLI"]
    NOTIF["Slack / Teams / email / webhooks"]

    UI --> API
    CLI --> API
    API --> DB
    SCH --> CR
    SCH --> DB
    SCH --> Q
    Q --> HOST
    HOST <--> SB
    HOST --> DB
    HOST --> GH
    HOST --> ADO
    SCH --> GH
    SCH --> ADO
    REM --> GH
    REM --> ADO
    REM --> DB
    SCH --> NOTIF
```

| Component | Responsibility |
|---|---|
| **API server** | REST API, authentication and authorization, serves the web UI. Stateless. |
| **Scheduler and planner** | Triggers runs, syncs configuration and inventory, computes fingerprints, enqueues scan jobs, runs aggregation and notification. A single active instance, elected through a database lock. |
| **Remediation service** | The only component holding write credentials. Verifies and delivers change sets, reconciles PR state, enforces guardrails. |
| **Worker** | Executes scan jobs. Horizontally scalable. Split into a *host* (trusted: holds a read-only token, fetches content, brokers context calls) and a *sandbox* (untrusted: runs recipe code). |
| **PostgreSQL** | System of record **and** job queue. The only stateful dependency. |
| **Web UI** | Single-page application over the public API. |
| **`lr` CLI** | Recipe authoring and testing (offline), and a client for operational actions. Embeds the same engine core as the worker, so local results match production. |

API server, scheduler, remediation service and worker are **roles of one executable**; a small
installation runs them all in one process, a large one runs each on its own machines and scales
them independently. The process model is described in §8.8.

### 8.2 Provider abstraction

All provider-specific behavior sits behind one interface. The engine core has no knowledge of
GitHub or Azure DevOps.

```ts
interface ScmProvider {
  readonly id: 'github' | 'azure-devops';
  readonly capabilities: ProviderCapabilities;

  // Inventory
  listRepositories(): AsyncIterable<RepositoryDescriptor>;   // id, name, default branch, head SHA, metadata
  getSettings(repo: RepoRef): Promise<NormalizedSettings>;
  getDirectorySnapshot(): Promise<DirectorySnapshot>;        // members, teams

  // Content
  materialize(repo: RepoRef, sha: string, dir: string): Promise<void>;   // download + extract the commit's archive

  // Remediation
  findPullRequest(repo: RepoRef, branch: string): Promise<PullRequest | null>;
  upsertPullRequest(repo: RepoRef, change: ChangeSet, meta: PullRequestMeta): Promise<PullRequest>;
  closePullRequest(repo: RepoRef, pr: PullRequest, comment: string): Promise<void>;

  // Credentials
  mintToken(scope: TokenScope): Promise<ShortLivedToken>;
}
```

### 8.3 Provider mapping (v1)

| Concern | GitHub | Azure DevOps |
|---|---|---|
| Authentication | GitHub App installation | Microsoft Entra service principal (preferred) or PAT |
| Tenancy | Organization → repositories | Organization → projects → repositories |
| Inventory | GraphQL, paged | REST, per project |
| Content of a commit | Tarball archive endpoint | Items API, zip download |
| Custom attributes | Custom properties, topics | None natively; project and repository name are the available targeting keys in v1 |
| Branch rules | Branch protection and rulesets | Branch policies |
| Directory | Organization members and teams | Entra / ADO identities and teams |
| Code ownership | Native `CODEOWNERS` | Convention only; required-reviewer policies are the native mechanism |
| Applying a change set | Git Data / GraphQL commit API (signed as the App) | Pushes API |
| Pull requests | Pull request API | Pull request API |

**GraphQL is a batch interface.** GitHub's client library spaces GraphQL requests about one
second apart to stay clear of secondary rate limits (measured in validation V4). Anything done
once per repository over GraphQL therefore costs a second per repository. Inventory and the
signals that feed fingerprints (§5.2) are fetched in pages of about a hundred repositories per
query; per-repository reads that cannot be batched, such as content, use REST.

**Normalization.** `ctx.settings` exposes a provider-neutral model — for example
`defaultBranch.requiredApprovals`, `defaultBranch.requiresStatusChecks`,
`defaultBranch.allowsForcePush` — so most recipes work on both providers unchanged. The raw
provider payload is available under `ctx.settings.raw` for the cases the model does not cover,
and a recipe that depends on a provider-specific concept declares `providers`.

**Minimum permissions.**

| | Read-only operation (no fixes) | Additional, for fix PRs |
|---|---|---|
| GitHub App | Repository: Metadata (read), Contents (read), Administration (read). Organization: Members (read), Custom properties (read). | Repository: Contents (write), Pull requests (write). |
| Azure DevOps | Code (read), Project and Team (read), Identity (read). | Code (read & write), which covers pushing a branch and creating pull requests. |

An installation may be run in **read-only mode** with the reduced permission set; all fix
functionality is then disabled in the UI.

### 8.4 Catalog build

1. The scheduler resolves the control repo's tracked branch to a commit SHA.
2. If no catalog version exists for that SHA, it is built: dependencies are installed from the
   lockfile with install scripts disabled, each recipe is bundled into a single self-contained
   module, declarative recipes are compiled, and the manifest is validated (schemas, unique IDs,
   DAG). Installer and bundler are both part of the Bun runtime, so the build needs no
   additional tooling.
3. Each recipe receives a **digest** — a hash of its bundle and manifest — which feeds the
   fingerprint (§5.2).
4. The catalog version (commit SHA, recipe digests, bundles) is stored immutably and distributed
   to workers.

A catalog that fails to build never replaces the active one.

### 8.5 Recipe execution and sandboxing

Recipes are organization-authored and code-reviewed, but they process arbitrary repository
content and pull in third-party packages. They are treated as **semi-trusted**:

**The contract** a recipe runs under:

1. Recipe code runs in a **separate sandbox process** per scan job — the same executable,
   re-invoked in an internal `sandbox` role — never in the worker host.
2. The sandbox has **no credentials**. It starts with an empty environment, and every provider
   or directory lookup is a call over an IPC channel to the host, which performs it with its own
   short-lived token and returns data only.
3. The sandbox has **read-only** access to the workspace and no access to the rest of the
   filesystem.
4. **Network is denied by default.** `ctx.http` is proxied through the host, which enforces the
   recipe's declared `network` allow-list.
5. Child-process spawning is denied; CPU time and memory are capped per evaluation.

**Enforcement.** Bun, unlike Node.js or Deno, has no runtime permission model: nothing in the
runtime itself stops recipe code from opening a file or a socket. Points 1 and 2 hold by
construction. Points 3–5 must be enforced by the operating system, at one of three isolation
levels:

| Level | Mechanism | What it guarantees | Intended for |
|---|---|---|---|
| `process` | A plain child process: empty environment, workspace as working directory, resource limits, wall-clock timeout. | Crash and resource isolation; protection against mistakes. **Not a security boundary** — points 3–5 hold by convention only. | Local development (`lr run`), evaluation installs. |
| `sandbox` | The child is launched inside an OS sandbox: no network, the workspace mounted read-only as the only visible tree, process creation blocked. Linux only. | The full contract, enforced by the kernel. | Production default. |
| `container` | Each scan job runs in an ephemeral container or Kubernetes pod under a deny-all network policy. | The full contract with the strongest separation, at the highest per-job overhead. | Strict environments. |

The concrete Linux mechanism behind `sandbox` (namespaces, Landlock, seccomp), and what it
requires from the worker container's privileges, is a technical validation item (§11.3).

Write credentials exist only inside the remediation service and are scoped to a single
repository per operation.

### 8.6 Data model

```mermaid
erDiagram
    CONNECTION ||--o{ REPOSITORY : discovers
    REPOSITORY ||--o{ RESULT_STATE : has
    REPOSITORY ||--o{ REPO_SCORE_DAILY : "scored as"
    CATALOG_VERSION ||--o{ RECIPE_VERSION : contains
    RECIPE ||--o{ RECIPE_VERSION : "versioned as"
    RECIPE ||--o{ RESULT_STATE : "evaluated in"
    RUN ||--o{ EVALUATION : executes
    RUN }o--|| CATALOG_VERSION : uses
    RESULT_STATE ||--o{ RESULT_TRANSITION : "changes through"
    RESULT_STATE ||--o{ EVALUATION : "produced by"
    RESULT_STATE ||--o{ FINDING : opens
    FINDING ||--o{ FIX_ATTEMPT : "remediated by"
    RECIPE ||--o{ EXEMPTION : waives
```

| Table | Grain | Purpose | Retention |
|---|---|---|---|
| `connection` | SCM tenant | Provider, tenant identifier, mode (read-only / read-write). No secrets. | — |
| `repository` | Repository | Immutable provider ID, current name, metadata, resolved attributes, head SHA, settings hash, scope status. | Soft-deleted |
| `recipe` / `recipe_version` | Recipe / recipe × catalog version | Manifest, digest. | Indefinite |
| `catalog_version` | Control repo commit | Immutable built catalog. | Indefinite |
| `run` | Run | Trigger, catalog version, stage timings, counters, outcome. | Indefinite |
| `result_state` | Repository × recipe | **Current** raw and effective status, fingerprint, "since", last evaluated, evidence. One row per pair; updated in place. | Current |
| `result_transition` | Status change | Append-only log of every change of effective status, with run and catalog version. Reconstructs any past point in time. | Indefinite |
| `evaluation` | Executed evaluation | Duration, logs, full evidence — for debugging. Written only when a check actually ran, not on carry-forward. | 90 days |
| `finding` | Failure lifecycle | Opened, resolved, resolution reason, regression flag. | Indefinite |
| `exemption` | Exemption | Synced from the control repo; includes approver and source commit. | Indefinite |
| `fix_attempt` | Fix PR | Branch, PR URL, state, change-set hash, timestamps, outcome. | Indefinite |
| `repo_score_daily` | Repository × day | Score, grade, status counts. | Indefinite |
| `rollup_daily` | Dimension × value × day | Group score, repository count, grade distribution. | Indefinite |
| `recipe_daily` | Recipe × day | Status counts, compliance rate. | Indefinite |
| `audit_log` | Action | Who did what: fix triggers, rescans, kill switch, configuration syncs. | Indefinite |

**Why state + transitions rather than a row per night.** 5,000 repositories × 100 recipes is
500,000 pairs. Writing each of them every night would add ~180 million rows a year, almost all
identical to the previous day. Storing the current state, the transitions and compact daily
aggregates keeps storage proportional to *change* — the same principle as the scan itself —
while still answering every trend and point-in-time question.

### 8.7 Technology choices

| Area | Choice | Rationale |
|---|---|---|
| Language / runtime | TypeScript on **Bun** | One language for engine, SDK and recipes; one tool as runtime, package manager, bundler and test runner; fast process start-up, which matters for the per-job sandbox process and for the CLI. |
| Repository layout | Bun workspaces (monorepo) | SDK, engine, providers, server, CLI and UI versioned together, with no separate package manager. |
| Packaging | `bun build --compile` | Server and CLI each ship as a single self-contained executable (§8.8). |
| API | Hono on `Bun.serve`, OpenAPI generated from Zod schemas | Runtime-native HTTP server; schema-first. |
| Database | PostgreSQL 16+ | Relational model, JSONB for evidence, partitioning for daily tables. |
| Job queue | A table in PostgreSQL, claimed with `SELECT … FOR UPDATE SKIP LOCKED` | No broker to operate; transactional enqueue with planning. Built in M1 in place of pg-boss: a job here is a repository with a lease, a refund when the provider says "later" and a pause per connection, which is little code of our own and would have been configuration and workarounds on a general queue. |
| DB access / migrations | Kysely | Type-safe SQL without an ORM's abstraction cost. |
| Schema validation | Zod | Recipe params, config files, API payloads; types derived from schemas. |
| Recipe bundling | Bun's bundler (`Bun.build`) | Deterministic single-file bundles to hash and ship, with no extra build tool. |
| Provider clients | Thin typed clients over `fetch`, for GitHub and for the Azure DevOps REST API | Avoids a Node-specific HTTP stack. Built in M1 in place of Octokit: the provider needs a handful of endpoints, and its rate-limit handling has to share one budget across processes through the database, which a client-side throttling plugin cannot do. |
| Web UI | React, bundled by Bun and embedded in the server executable | No separate front-end toolchain or static file server. |
| Tests | `bun test` | Shared by the product and by recipe authors (`lr test`). |

The PostgreSQL driver under Kysely is written for Node.js and runs on Bun through its Node.js
compatibility layer; the server's test suite exercises it against a real PostgreSQL.

Proposed source layout:

```
packages/
  sdk/                 @lanterna-rubra/sdk — defineRecipe, context types, testing helpers
  declarative/         YAML recipe schema and compiler
  core/                planner, fingerprints, executor, scoring, remediation logic
  provider-github/
  provider-azure-devops/
  server/              the `lanterna-rubra` executable: api, scheduler, remediator, worker, sandbox roles
  cli/                 lr
  ui/
  standard-catalog/
deploy/
  compose/
  helm/
docs/
```

### 8.8 Process model and deployment

**One executable.** The entire server side is compiled with `bun build --compile` into a single
self-contained executable, `lanterna-rubra`, which embeds the Bun runtime, all server code, the
standard catalog and the web UI's static assets. The container image is that executable on a
minimal base image — no Node.js, no package manager, no `git`. It is built for `linux-x64` and
`linux-arm64`. The `lr` CLI is built the same way for Linux, macOS and Windows.

**Roles.** What a running instance does is chosen by its first argument:

| Role | Responsibility | Instances | Credentials it holds |
|---|---|---|---|
| `api` | HTTP only: the REST API and the web UI. **Never executes jobs.** | 2+ behind a load balancer | Database |
| `scheduler` | Control plane: triggers runs, builds the catalog, syncs inventory, plans, aggregates, notifies. Also the token broker for workers. | 1 active, chosen by a PostgreSQL lock; standbys allowed | Database, SCM read |
| `remediator` | Delivers verified change sets as pull requests and reconciles PR state. | 1 | Database, SCM write |
| `worker` | Pulls scan jobs from the queue, downloads content, spawns one sandbox process per job, persists results. | N, scaled on queue depth | Database, short-lived per-repository read tokens |
| `sandbox` | Internal. Spawned by a worker to run recipe code for one job; never started by an operator. | One per running job | None |
| `migrate` | Applies schema migrations and exits. | One-shot | Database |
| `all` | `api` + `scheduler` + `remediator` + `worker` in a single process. | 1 | All of the above |

**How the roles talk to each other.** Through PostgreSQL only — shared state and the job queue —
with one exception: a worker asks the scheduler's token broker (a cluster-internal, authenticated
endpoint, not exposed through the ingress) for a read token when it starts a job. No role calls
the `api` role, and the `api` role calls no one. Generating and verifying a fix (§6.2) is a
worker job like any other; the remediator only delivers what a worker has already verified.

**Is the machine that serves HTTP the one that runs the jobs?** Only where that is chosen:

- **Large installation (Helm chart):** separate machines. `api` × 2+, `scheduler` × 1,
  `remediator` × 1, `worker` × N, and an external managed PostgreSQL. A nightly run cannot slow
  the dashboard down, a crashing recipe cannot take the API with it, and the internet-facing
  processes hold no SCM credentials at all.
- **Small installation (Docker Compose):** one `all` container plus PostgreSQL. Here the same
  process serves HTTP and runs jobs. This is acceptable because the work in that process is
  I/O-bound (downloads, database writes) while the CPU-bound part — recipe execution — happens
  in sandbox child processes, so the HTTP event loop is not blocked. The number of jobs a worker
  runs concurrently is capped by configuration (default 4).

Moving from the small to the large shape is a deployment change only: the data, the image and
the configuration are the same.

**How workers come to exist.** The application does not create workers; the platform it is
deployed on does. A worker is the same image started with the `worker` argument. On start it
connects to PostgreSQL and begins claiming jobs from the queue. There is no registration step and
no list of workers to maintain: the scheduler enqueues jobs without knowing how many workers
exist, and any number of them may join or leave in the middle of a run.

| Concern | Behavior |
|---|---|
| Claiming a job | A job is claimed by exactly one worker through a row lock (`FOR UPDATE SKIP LOCKED`) and held under a time-limited lease. |
| A worker dies | Its leases expire, the jobs return to the queue and are retried up to a limit. Results are written in one transaction per repository (§5.3), so a half-finished job leaves nothing behind. |
| A worker is stopped | On `SIGTERM` it stops claiming, finishes the jobs in flight (the grace period equals the job timeout) and exits. |
| Getting the catalog | The job names a catalog version; the worker loads it from PostgreSQL and caches it locally. No shared volume. |
| Getting a token | From the token broker, which every scheduler replica serves — only *running the pipeline* requires being the leader. |
| Being observable | Each worker writes a heartbeat row, so the Runs page shows live workers and what they are doing. The heartbeat is informational; correctness depends only on leases. |

**How many workers.** Chosen in the deployment, in one of three ways:

| Mode | Mechanism | Trade-off |
|---|---|---|
| Autoscaled *(recommended on Kubernetes)* | KEDA scales the worker Deployment on queue depth — a SQL query against the queue — between a minimum and a maximum. With a minimum of zero, workers appear when the nightly run enqueues its jobs and disappear when the queue drains. | Requires KEDA in the cluster. With a minimum of zero, an on-demand rescan waits for a pod to start; a minimum of one avoids that. |
| Fixed | `worker.replicas: N`, always running. | Simplest; the workers idle for most of the day. |
| Docker Compose | `docker compose up --scale worker=N`. | Manual. |

**What the Helm chart creates:**

| Object | Role | Notes |
|---|---|---|
| Deployment, Service, Ingress | `api` | The only component exposed outside the cluster. |
| Deployment, internal Service | `scheduler` | One or two replicas; the leader is chosen by a PostgreSQL lock. |
| Deployment | `remediator` | One replica. |
| Deployment, optional KEDA ScaledObject | `worker` | See above. |
| Job, as a pre-install / pre-upgrade hook | `migrate` | Runs before any other role is rolled. |
| ConfigMap and references to existing Secrets | all | The chart never contains secret values. |

All roles of an installation run the same version. An upgrade runs `migrate`, then rolls the
Deployments; a run in progress survives it, because jobs are leased and the run is resumable.

The application creates infrastructure itself in exactly one case: at the `container` isolation
level (§8.5) a worker starts one pod per scan job through the Kubernetes API, and its service
account needs permission to create pods in a dedicated namespace.

**Other deployment properties:**

- **Configuration:** bootstrap settings (database URL, control repo location, credentials
  references) through environment variables; everything else from the control repo.
- **Secrets:** the GitHub App private key and Azure DevOps credentials are read from mounted
  secrets or the environment and are never written to the database.
- **Upgrades:** forward-only schema migrations run by the `migrate` role before rollout.
- **Network:** outbound HTTPS to the SCM providers, the notification endpoints and — from the
  scheduler, for the catalog build — the package registry the control repo's lockfile points to. Works against
  GitHub Enterprise Server and Azure DevOps Server inside a private network.

### 8.9 Security

| Concern | Control |
|---|---|
| User authentication | OIDC single sign-on (Microsoft Entra ID, Okta, GitHub, any compliant IdP). No local passwords. |
| Authorization | **Abstraction only in v1.** Every API operation is checked through an `AccessPolicy` interface — `can(subject, action, resource)` — where the subject carries the user's identity and IdP groups, the action is a named permission (`results:read`, `fix:trigger`, `scan:trigger`, `guardrails:admin`, …) and the resource is a repository, recipe or the installation. v1 ships a single implementation, **allow-authenticated**: any signed-in user may see every repository and perform every operation. Roles (viewer / operator / admin) and SCM-mirrored repository visibility are future implementations of the same interface and require no change to API handlers. |
| Consequence for v1 operators | Because there are no roles yet, access to the installation should be limited at the IdP (who may sign in at all), and the GitHub App / service principal can be installed in read-only mode (§8.3) where triggering fix PRs by any signed-in user is not acceptable. |
| SCM credentials | Short-lived, repository-scoped tokens minted per job. Read and write tokens are separated by component. |
| Recipe code | Sandboxed, credential-free, network-denied by default (§8.5). Enters production only through reviewed PRs on the control repo. |
| Supply chain | Recipe dependencies pinned by lockfile and installed with scripts disabled. |
| Evidence hygiene | Evidence is size-capped, and recipes are expected to reference locations, not copy file contents. A built-in redactor masks common secret patterns before storage. |
| Auditability | Every operational action and every configuration sync is in the audit log, attributed to a user or commit. |
| Data at rest / in transit | TLS everywhere; database encryption delegated to the PostgreSQL deployment. |

### 8.10 Observability

- **Metrics** (Prometheus format): run duration by stage, repositories planned / evaluated /
  carried forward, evaluations per second, queue depth, recipe duration and error rate per
  recipe, API calls and remaining rate-limit budget per connection, fix PRs opened / merged /
  declined.
- **Logs:** structured JSON, correlated by run, job, repository and recipe.
- **Traces:** OpenTelemetry spans for a scan job and its provider calls.
- **Health endpoints** for liveness and readiness per role.

### 8.11 Extension points

The engine core depends only on interfaces at the seams below. Each is a stable, documented
contract — the main surface for community contribution and for capabilities deferred past v1.

| Interface | Answers | Shipped in v1 |
|---|---|---|
| `ScmProvider` | How do I list, read and open PRs against repositories? (§8.2) | GitHub, Azure DevOps |
| `AttributeSource` | Which attributes does this repository have? (§4.4) | Provider metadata |
| `OwnershipResolver` | Who owns this repository? (§4.4) | Null resolver — interface only |
| `AccessPolicy` | May this subject perform this action on this resource? (§8.9) | Allow-authenticated — interface only |
| `NotificationChannel` | How do I deliver this event? (§7.4) | Slack, Teams, email, webhook |
| Recipe (`defineRecipe`) | Does this repository comply, and how is it fixed? (§3) | Standard catalog |

"Interface only" means the contract, its call sites and its tests exist, so that a real
implementation is an additive change.

---

## 9. Non-functional requirements

| Area | Requirement |
|---|---|
| **Scale** | 10,000 repositories × 200 recipes in a single installation. |
| **Nightly duration** | Incremental run on a typical night (≤ 10% of repositories changed) completes within 1 hour; a full run completes within 8 hours with a reasonable worker count. |
| **Provider friendliness** | Never exceeds provider rate limits; consumption is budgeted and observable per connection. |
| **Correctness** | A displayed result is always attributable to a specific commit, recipe digest and run. Carried-forward results are indistinguishable in meaning from fresh ones, and verified by periodic full runs. |
| **Resilience** | A run survives restarts of any component and resumes without re-doing completed work. One repository or recipe failing never fails the run. |
| **Availability** | UI and API remain available during a run and during a failed run (serving the last good data). |
| **Determinism** | The same recipe version against the same inputs yields the same result locally (`lr run`) and in production. |
| **Operability** | PostgreSQL is the only stateful dependency. A new installation reaches its first scored dashboard in under an hour. |
| **Retention** | Trend data is kept indefinitely; raw evaluation detail for 90 days (configurable). |

---

## 10. Delivery plan

Each milestone is independently demonstrable.

| Milestone | Deliverable | Proves |
|---|---|---|
| **M0 — Recipe SDK and CLI** | `@lanterna-rubra/sdk`, declarative compiler, `lr run` / `lr test` / `lr validate` against local checkouts, first standard recipes. | The authoring experience. No server. |
| **M1 — Engine on GitHub** | GitHub provider, inventory sync, catalog build, planner with fingerprints, workers and sandbox, PostgreSQL schema, nightly scheduler, all result statuses, dependencies, REST API. | Incremental nightly scanning at scale. |
| **M2 — Policies, scoring and UI** | Policies and enforcement levels, exemptions, attributes, scoring, daily snapshots, web UI (overview, repository, recipe, runs), OIDC sign-in, the `AccessPolicy` and `OwnershipResolver` interfaces with their default implementations. | The product is usable by repository owners and leadership. |
| **M3 — Remediation** | Change sets, fix verification, PR delivery and reconciliation, guardrails, manual fixes, campaigns, auto mode, `lr preview`. | Closing the loop from detection to fix. |
| **M4 — Azure DevOps and hardening** | Azure DevOps provider, settings normalization across providers, notifications, Helm chart, metrics and tracing, `container` isolation level, documentation. | Multi-provider, production-ready v1. |

**Roadmap after v1** (unordered): role-based access control and SCM-mirrored visibility
(`AccessPolicy` implementations); ownership resolvers, team roll-ups and owner-routed
notifications (`OwnershipResolver` implementations); additional attribute sources; event-driven
rescans through webhooks; GitLab and Bitbucket providers; PR-time evaluation as a status check;
settings remediation with approval; issue creation for failures without a fix; Backstage plugin;
per-subproject results for monorepos; BI export.

---

## 11. Decisions and open questions

### 11.1 Decisions taken

| # | Decision | Reason |
|---|---|---|
| D1 | Recipes are written in TypeScript against an SDK, with a declarative YAML form for simple checks. | Low barrier for the common case, full power for the rest, one engine. |
| D2 | Self-hosted, single-organization installation. | Source code and credentials never leave the organization. |
| D3 | GitHub and Azure DevOps in v1, behind a provider abstraction. | The two estates the product is aimed at first. |
| D4 | Fix mode is a per-recipe policy setting, defaulting to `manual`. | Safe by default; automation is opt-in and bounded. |
| D5 | Configuration lives in a control repo (GitOps), not in the UI. | Review, history and rollback for free; smaller v1 UI. |
| D6 | Six result statuses; no "warning" status — `advisory` enforcement instead. | Keeps recipe outcomes binary and moves nuance to policy. |
| D7 | Fingerprint-based change detection rather than "new commits only". | Results also depend on recipe version, settings, directory and time. |
| D8 | Store current state, transitions and daily aggregates rather than a row per night. | Storage proportional to change. |
| D9 | Recipes return change sets; only the server talks to the provider with write access. | Credential isolation; uniform, verifiable fixes. |
| D10 | PostgreSQL is the only stateful dependency, including the queue. | Operability for self-hosted installations. |
| D11 | The product is open source, with no closed edition. | Adoption, trust in a tool that holds write access to every repository, and community-contributed recipes and providers. |
| D12 | Authorization is an `AccessPolicy` abstraction; v1 implements only allow-authenticated. | Keeps roles and per-repository visibility possible later without paying for them now. |
| D13 | Ownership is an `OwnershipResolver` abstraction; v1 ships no implementation. | The source of truth differs per organization; v1 rolls up by provider attributes instead. |
| D14 | The engine is domain-neutral: no use case is excluded by design, and none is built into the core. | A recipe may do anything expressible as check + change set, including dependency updates. |
| D15 | Bun is the runtime, package manager, bundler and test runner; server and CLI ship as single compiled executables. | One tool instead of four; a container image that is just one binary; fast start-up for per-job sandbox processes. |
| D16 | Repository content is obtained as an archive of the commit, not by `git clone`. | Removes `git` from the image and from the worker; history is not needed to evaluate a commit. |
| D17 | Recipe isolation is enforced by the operating system, not by the runtime; three isolation levels. | Bun has no permission model, and a runtime-level one would not be a real security boundary anyway. |
| D18 | HTTP serving and job execution are separate roles of the same executable, co-located only in the single-process `all` mode. | Small installs stay trivial; large installs isolate load, failures and credentials. |
| D19 | The license is MIT. | Chosen by the project owner: the simplest permissive license. |

### 11.2 Open questions

| # | Question | Default assumed in this document |
|---|---|---|
| Q1 | ~~Which open-source license?~~ | Decided: MIT (D19). |
| Q2 | Should a `blocked` recipe count as a failure in the score? | No — the root cause is counted once. Could be a configuration switch. |
| Q3 | Monorepos: should a recipe be able to report per sub-project? | Repository-level only in v1; evidence lists the affected paths. |
| Q4 | For failures without a fix, should the engine open an issue in the repository? | Not in v1; notifications only. |
| Q5 | Should exemptions also be requestable from the UI (creating the control-repo PR on the user's behalf)? | Not in v1; the requester opens the PR themselves. |
| Q6 | Should settings-level problems be remediable directly, with an approval step? | Out of scope for v1 (PR-only fixes). |

### 11.3 Technical validations

Assumptions that the design depends on. Each is a short spike to run before M1, with a fallback
if it fails. Outcomes are recorded in [validations/](../validations/README.md).

| # | To validate | Fallback | Outcome |
|---|---|---|---|
| V1 | An OS-level sandbox for recipe code that works from inside an unprivileged worker container (the `sandbox` isolation level, §8.5). | `container` becomes the production default; `sandbox` is offered only where the platform allows it. | **Open for containers.** M1 built the `sandbox` level on bubblewrap (Linux) and `sandbox-exec` (macOS). Both pass the hostile-recipe suite, the Linux one on a CI runner that is a virtual machine. From inside an unprivileged container it has not been tried; the server refuses to start at that level where the mechanism does not work. |
| V2 | The catalog build — installing the control repo's dependencies and bundling recipes — can run from inside the compiled executable. | Ship the `bun` executable next to ours in the image, or build the catalog in the control repo's CI (`lr build`) and have the server fetch the built artifact. | **Passed.** The executable installs and bundles on its own; no fallback. |
| V3 | A compiled executable can load recipe bundles from disk at run time. | The `sandbox` role runs under the `bun` executable instead of the compiled one. | **Passed**, including bundles that carry their own copy of the SDK. |
| V4 | The Node.js libraries the design names behave correctly on Bun under load: pg-boss, the PostgreSQL driver under Kysely, Octokit. | Bun's built-in PostgreSQL client; a minimal queue on `SELECT … FOR UPDATE SKIP LOCKED`; plain `fetch` against the GitHub API. | **Closed in M1.** The PostgreSQL driver is confirmed. The two fallbacks were taken for the queue and for the GitHub client (§8.7). |
