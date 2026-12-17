# M1 — Engine on GitHub: tasks and completion conditions

> **Superseded.** Kept for history. The contract is the [specification](../SPEC.md); what is
> not built is in the [roadmap](../ROADMAP.md). Section numbers of "SPEC" in this document are
> those of the [first specification](SPEC.old.md).

| | |
|---|---|
| **Milestone** | M1 of [SPEC.md](SPEC.old.md) §10 |
| **Spec version** | Draft v0.4 |
| **Date** | 2026-12-16 |
| **Builds on** | [M0](m0-tasks.md) |
| **Status** | Implemented and tested against a stand-in for GitHub; not yet run live. See §0 |

## 0. Status (2026-12-16)

The M1 code is written. It passes type-check, the formatter's check and 505 tests, which
include a whole installation — scheduler, workers, API server, a real PostgreSQL — in front of
a stand-in for the GitHub API, also as separate operating-system processes and from the
compiled executable. A checked box below means exactly that: built, and held by a test or a
recorded measurement — on the machine it was built on (macOS, arm64) and, since the first
push, in CI on Linux ([CI run 49830615688](https://github.com/lanterna-rubra/lanterna-rubra/actions/runs/49830615688)).

That first CI run found two defects that macOS had hidden, both fixed: a database connection
cut in the middle of a transaction raised an error nobody caught, and under bubblewrap recipe
code could see one environment variable (`PWD`).

**The first run against GitHub itself** — a GitHub App on an organization and a personal
account, 209 repositories — found two more, both fixed: GitHub cannot answer the inventory
query for 100 repositories within its own 10 seconds, so more than half of the queries failed
and were repeated; and a repository that has `README.md` next to `readme.md` could not be
extracted on macOS. After the fixes: 136 of 136 repositories evaluated, no errors, and a
second run that carried all 1,904 results forward without a single download
([V6](../validations/v6-inventory-cost.md#what-a-github-app-showed)).

**What nothing here has ever touched** — and so what stands between this and calling M1 done:

| Not done | Why | Affects |
|---|---|---|
| A run against a *large* GitHub organization | The live run was 209 repositories. What 10,000 cost is arithmetic from it; whether GitHub limits the creation of 10,000 tokens in an hour and a half is still unknown. | Y5, V6 |
| The conformance suite against the real API | It runs against the stand-in only; it has no way yet to be pointed at an organization. | GH10 |
| The sandbox from inside a container | On a GitHub-hosted Linux runner the whole server suite, hostile recipes included, passes inside bubblewrap. That runner is a virtual machine. Whether bubblewrap can create its namespaces from inside the container image, under Docker's and Kubernetes' default settings, is still untested — which is the question of V1. | PRE1, SB3 |
| A Compose deployment, started | CI builds the image, checks that it runs as a non-root user and answers, and validates both Compose files. Nobody has run `docker compose up` to a completed run. | Y1, SRV5 |
| CI as a required check | CI runs and is green on Linux and Windows. Making it required is a repository setting. | PRE4 |
| A release that publishes by itself | Version 0.1.0 of the six packages is on npm, published by hand, and npm is set to trust the release workflow. The workflow itself has never run. The example control repo has not been built by a server yet. | PRE3, Y3 |
| The two timed walkthroughs | Manual. | PRE5, Y13 |

**Where M1 departs from this plan and from the spec.** Each is recorded in §5 (R15–R27) and
should be confirmed:

- **No pg-boss and no Octokit.** M1 has its own job queue on PostgreSQL and its own small
  GitHub client over `fetch` — the two fallbacks of SPEC §11.3 (R15, R16).
- **Requests to GitHub are paced.** GitHub's per-minute limit, not the engine, bounds a run:
  116 repositories a minute with an App, so a full run of 10,000 takes about an hour and a
  half rather than the 7.5 minutes the engine needs (R23).
- **A full run writes an evaluation record per pair,** about 700 MB at 10,000 × 200. With
  weekly full runs and 90 days of retention that is some 9 GB (R27).

Measured: [scale](../validations/m1-scale.md), [archive extraction](../validations/v5-archive.md),
[API cost](../validations/v6-inventory-cost.md), [the planner](../validations/v7-planner-scale.md).

Task and condition IDs in this document do not collide with M0's: exit conditions are **Y**,
decisions are **R**, task groups have two- or three-letter prefixes.

## 1. What M1 is

> *Deliverable:* GitHub provider, inventory sync, catalog build, planner with fingerprints,
> workers and sandbox, PostgreSQL schema, nightly scheduler, all result statuses, dependencies,
> REST API.
> *Proves:* incremental nightly scanning at scale.

M1 ends when an installation — one container and a PostgreSQL database — pointed at a GitHub
organization and a control repo evaluates every repository every night, re-evaluates only what
changed, stores the results with their history, and answers questions about them through a
REST API. Nobody looks at a dashboard yet, nothing is scored, and no pull request is opened.

### In scope

- What M0 left open and M1 cannot start without (§3, group PRE).
- The `ScmProvider` interface and its GitHub implementation, read side only.
- The PostgreSQL schema for inventory, catalog, runs, results and their history.
- The catalog build on the server, from a control repo that lives in GitHub.
- Inventory sync, the planner and fingerprints, carry-forward, the weekly full run.
- The job queue, workers, the sandbox process and the `process` and `sandbox` isolation levels.
- The scheduler: nightly runs, leader election, resumability, on-demand runs.
- The REST API, read endpoints and operational actions, with token authentication.
- The `lanterna-rubra` server executable, its container image, and a Docker Compose deployment.
- `lr run --repo <url>` against a single remote repository.
- The standard recipes and the declarative `setting` primitive that needed a real provider.
- Installation and operations documentation.

### Out of scope (and where it lands)

| Not in M1 | Milestone |
|---|---|
| Policies, enforcement levels, parameters per repository, exemptions and the `exempt` status being *produced* | M2 |
| Scores, daily snapshots, roll-ups, findings, the web UI, OIDC sign-in, API token management | M2 |
| Pull requests, the `remediator` role, guardrails, campaigns, `lr preview`, write credentials of any kind | M3 |
| Azure DevOps, notifications, Helm chart and KEDA, Prometheus metrics and tracing, the `container` isolation level | M4 |
| Event-driven rescans through webhooks | Roadmap |

Until policies exist, every recipe in the catalog is evaluated against every in-scope repository
with its default parameters (R2).

## 2. Milestone exit conditions

M1 is complete when **all** of the following hold. "Fake provider" means the in-repository test
double of the GitHub API (task GH9); "live" means a real GitHub organization.

- [ ] **Y1 — First night.** `docker compose up` with a database, a GitHub App's credentials and
      a control repo location brings up an installation that, with no further input, builds the
      catalog, discovers the organization's repositories, evaluates all of them and serves the
      results through the API. Verified live.
  - *Open in part: met live with a GitHub App — an `all` process started with nothing but its settings built the catalog, discovered 209 repositories, evaluated the 136 in scope and served the results. That process ran from source on macOS; `docker compose up` has never been run.*
- [x] **Y2 — Second night costs what changed.** A run that follows a completed run, with nothing
      changed in between, executes **zero** evaluations and downloads **zero** archives.
      After a push to one repository, only that repository is evaluated; after a change to one
      recipe, only that recipe is evaluated, on every repository; after a change to an
      organization's membership, only recipes declaring `org`.
- [ ] **Y3 — Carried-forward results are right.** A full run that ignores fingerprints, executed
      after an incremental run on the same inputs, reports zero cache inconsistencies for the
      standard catalog and the example control repo.
  - *Open in part: zero inconsistencies for the standard catalog, and for a generated catalog of 200 recipes at 10,000 repositories. The example control repo has not run on a server: it depends on the SDK from npm (PRE3).*
- [x] **Y4 — Scale.** Against the fake provider with 10,000 repositories and 200 recipes, on the
      reference deployment recorded with the result (R14): an incremental run with 10% of
      repositories changed completes within 1 hour, and a full run within 8 hours. Planning
      alone takes under 5 minutes. (SPEC §9.)
- [ ] **Y5 — Provider friendliness.** The same runs never exceed the provider's rate limits,
      and the API calls consumed per connection are recorded per run. A full run of 10,000
      repositories fits in the budget of one GitHub App installation, with the arithmetic
      written down.
  - *Open in part: calls are recorded per run and connection, hourly budgets are obeyed, the arithmetic is in [V6](../validations/v6-inventory-cost.md), and requests are paced to the per-minute limit — which is tested at small scale, while the 10,000-repository measurement ran unpaced. Confirmed with a real App on 136 repositories: the pace held the run to GitHub's per-minute limit and GitHub refused nothing. Not confirmed at 10,000.*
- [x] **Y6 — Resilience.** Killing a worker, the scheduler, or the database connection in the
      middle of a run loses no result and repeats no completed repository; the run finishes.
      One repository that cannot be fetched and one recipe that always throws do not fail the
      run.
- [ ] **Y7 — Isolation.** At the `sandbox` level, a recipe that tries to open a socket, read
      outside the workspace, write inside it, spawn a process or read an environment variable
      fails to do so, and its evaluation ends in `error` while the job's other recipes complete.
      At every level the sandbox process holds no credentials.
  - *Open in part. Holds on macOS (`sandbox-exec`), and on Linux (bubblewrap, in CI) with one exception, by the hostile-recipe suite: each attempt fails and the job's other recipes complete. The exception: on Linux a recipe cannot start another program, but it can start a copy of its own process, which is as confined as it is. And the Linux result is from a virtual machine, not from inside a container (V1).*
- [x] **Y8 — Local equals production.** For the same commit and the same recipe digests,
      `lr run --repo <url>` and the server produce identical results, compared field by field.
- [x] **Y9 — History.** Every stored result is attributable to a commit, a recipe digest and a
      run, and the status of any (repository, recipe) pair at any past moment can be
      reconstructed from stored data.
- [x] **Y10 — API.** The OpenAPI document is generated from the code, published with the
      release, and a contract test exercises every endpoint against it. Every action is
      authenticated and written to the audit log.
- [x] **Y11 — Availability.** The API answers within its normal latency while a full run is in
      progress, and serves the last good data after a run fails.
- [x] **Y12 — No secrets at rest.** The database and the logs of a complete live run contain no
      token, private key or installation credential.
  - *Every row of every table and every log line of a complete live run were searched for installation tokens, App tokens and the private key: nothing. The test suite does the same against the stand-in on every run.*
- [ ] **Y13 — Operable.** Following the installation guide, a person who has not seen the
      project reaches a first completed run in under an hour. (Manual; the scored dashboard of
      SPEC §9 arrives with M2.)
  - *Open: manual.*

## 3. Tasks

### PRE. Carried over from M0

M1 starts by closing what M0 left open. PRE1–PRE4 gate everything after them.

- [ ] **PRE1 — V1, OS-level sandbox.** Run the procedure in
      [validations/v1-os-sandbox.md](../validations/v1-os-sandbox.md) in CI, where a Linux
      container runtime exists, and record the outcome.
  - Decides the mechanism behind the `sandbox` level, or that `container` becomes the
    production default and moves from M4 into M1's successor planning.
  - *Open in part: see [V1](../validations/v1-os-sandbox.md). bubblewrap is the mechanism and passes in CI on a hosted runner; from inside an unprivileged container it has not been tried.*
- [x] **PRE2 — V4, pg-boss and the PostgreSQL driver on Bun.** Run the procedure in
      [validations/v4-node-libraries.md](../validations/v4-node-libraries.md) against a PostgreSQL
      service container in CI.
  - Each library is confirmed, or replaced by the fallback in SPEC §11.3, before ST and Q
    tasks start.
  - *Closed differently: the PostgreSQL driver is confirmed by the server's suite on a real PostgreSQL 18 (started by the tests themselves; no service container is needed). pg-boss was not adopted (R15).*
- [ ] **PRE3 — Publish the packages.** `@lanterna-rubra/core`, `declarative` and `sdk` are
      published to the npm registry from the release workflow.
  - Required, not optional: the server builds a catalog by installing the control repo's
    dependencies from its lockfile, and a `file:` reference to a tarball cannot be resolved
    there.
  - `lr init` without `--sdk` produces a control repo that installs.
  - *Open: everything is in place — `bun run pack`, `bun run publish:npm`, and a job in the release workflow that publishes through npm's trusted publishing, without a token. Nothing is on the registry yet: the first version of each package has to be published by hand by the scope's owner, as [CONTRIBUTING.md](../../CONTRIBUTING.md#releasing) describes.*
- [ ] **PRE4 — CI is the gate.** Type-check, lint, tests, the end-to-end script and the
      executable smoke tests are required checks on `main`.
  - A PostgreSQL service container is available to tests that need one.
  - *Open in part: the workflow covers all of it and is green. Making the checks required is a repository setting. No PostgreSQL service container is needed: the tests start their own.*
- [ ] **PRE5 — The one-hour walkthrough** of the getting-started guide (M0 X2) is done by a
      person and recorded.
  - *Open: manual.*
- [ ] **PRE6 — Windows.** The M0 test suite runs on a Windows runner, or the gaps are listed and
      Windows is declared supported for the `lr` executable only as far as the smoke test goes.
  - *Open: unchanged since M0. The Windows executable passes the smoke test; the suite has not run there.*

### RC. Recipe model and engine changes

Changes to what M0 built. They come first because the planner and the sandbox depend on them.

- [x] **RC1 — Process boundary.** The executor is split into a host side and a sandbox side
      that run in different processes and talk over the `ContextTransport` of M0 (C8), now
      carried by an IPC channel.
  - The in-process mode remains, for `lr test` and for `lr run` on a local checkout.
  - The M0 test suite passes unchanged over the IPC transport.
- [x] **RC2 — Hard limits.** A check that exceeds its timeout is killed, including one stuck in
      a synchronous loop (the M0 limitation). Memory per sandbox process is capped. The job has
      an overall timeout (default 10 minutes).
- [x] **RC3 — `ttl` for the `external` input.** A recipe that declares `external` declares how
      long its result stays valid.
  - Missing `ttl` on an `external` recipe is a definition error.
- [x] **RC4 — Fingerprints.** A pure function in `core`:
      `hash(recipe digest, resolved params, input versions, dependency fingerprints)`.
  - Stable across processes, platforms and versions of Bun: canonical serialization, no
    dependence on key order.
  - Covered by tests for each input kind of SPEC §5.2, and for a change in a dependency
    propagating to its dependents.
- [x] **RC5 — Uniform digests.** Every recipe of a catalog version — code, declarative and
      standard — has a digest computed the same way, from its bundle and its manifest.
  - Standard recipes are bundled when the server is built, so that their digests are identical
    on every platform and do not change between builds of the same source.
- [x] **RC6 — Normalized settings.** The settings model of SPEC §8.3 is completed for what
      GitHub offers (default branch protection and rulesets, required approvals, status checks,
      force pushes, visibility, description, merge options), with the provider's payload under
      `raw`.
  - The hash of a settings snapshot is stable: it ignores ordering and fields that change
    without a change in meaning.
- [x] **RC7 — Declarative `setting` primitive.** `setting: { path, <operator> }` with the
      operators of `jsonPath`. A recipe that uses it has the `settings` input added.
- [x] **RC8 — Standard recipes that needed a provider:** `default-branch-protected`,
      `default-branch-requires-review`, `default-branch-name`, `repo-has-description`,
      `recently-active` (the `clock` input). Each meets the checklist in
      [contributing-recipes.md](../contributing-recipes.md).
- [x] **RC9 — Evidence redaction.** Before evidence, messages and logs are stored, common secret
      patterns are masked (SPEC §8.9).
  - Tested against a corpus of token formats; the redactor never throws and is bounded in time.

### ST. Storage

- [x] **ST1 — Schema and migrations.** Forward-only migrations with Kysely, applied by the
      `migrate` role. Tables for M1: `connection`, `repository`, `catalog_version`, `recipe`,
      `recipe_version`, `run`, `result_state`, `result_transition`, `evaluation`, `audit_log`,
      plus what the queue, the snapshots (ST3) and worker heartbeats need.
  - A migration that has been released is never edited.
  - `migrate` is idempotent and safe to run while an older version is still serving.
- [x] **ST2 — Result state and transitions.** One row per (repository, recipe), updated in
      place, holding raw and effective status, fingerprint, commit, recipe digest, run, "since"
      and evidence; an append-only transition for every change of effective status.
  - Both statuses exist in the schema; in M1 they are always equal (R4).
  - All results of one repository in one job are written in a single transaction.
- [x] **ST3 — Snapshots.** The current normalized settings of each repository and the current
      organization directory of each connection are stored with their hashes.
  - What a recipe reads through `ctx.settings` and `ctx.org` is the snapshot the fingerprint
    was computed from, not a live call.
- [x] **ST4 — Retention.** `evaluation` rows older than 90 days (configurable) are removed by a
      scheduled task. Nothing else is deleted.
- [x] **ST5 — Size.** Storage after a first full run and after 30 simulated nights at Y4's scale
      is measured and recorded; growth is proportional to changes, not to nights.

### GH. Provider interface and GitHub

- [x] **GH1 — `ScmProvider`.** The interface of SPEC §8.2 in `core`, with capabilities, and the
      `AttributeSource` interface with its provider-metadata implementation (SPEC §8.11).
  - `core` and `server` import no GitHub code. A second, trivial provider used only in tests
    passes the same conformance suite (GH9).
  - The remediation methods are declared and unimplemented; calling one is a clear error.
- [x] **GH2 — Authentication.** GitHub App: app JWT, installation tokens, automatic renewal.
  - The private key is read from a mounted file or the environment and never stored or logged.
  - A configurable API base URL, so that GitHub Enterprise Server is not excluded by design.
- [x] **GH3 — Inventory.** `listRepositories()` over paged GraphQL: immutable ID, name, default
      branch and its head SHA, visibility, archived / disabled / empty / fork, languages,
      topics, timestamps.
  - Custom properties are fetched through the cheapest batch endpoint available, not per
    repository.
  - API cost is constant per page, not per repository (see SPEC §8.3 on GraphQL).
- [x] **GH4 — Settings.** `getSettings()` mapped to the normalized model (RC6), fetched in the
      inventory pages wherever the API allows, and per repository only for what it does not.
  - The number of requests per repository per run is measured and stated.
- [x] **GH5 — Directory.** `getDirectorySnapshot()`: members and teams with their members.
- [x] **GH6 — Content.** `materialize()` downloads the archive of an exact commit and extracts
      it in-process — no `git`, no `tar` binary.
  - Entries that would land outside the workspace, links pointing outside it, device files and
    archives over a size or entry-count limit are refused.
  - Streaming: memory use does not grow with the size of the archive.
  - Git LFS pointers and unexpanded submodules behave as SPEC §5.3 says, and this is tested.
- [x] **GH7 — Tokens.** `mintToken()` returns a short-lived token restricted to one repository
      and to read permissions.
- [x] **GH8 — Rate limits.** Requests respect the provider's back-off headers and retry
      transient failures with exponential backoff. A per-connection budget, shared by all
      processes through the database, pauses jobs of that connection when it is nearly
      exhausted instead of failing them. Octokit's throttling stays enabled.
  - *Done without Octokit (R16): the client itself obeys `retry-after` and the rate-limit headers, and paces fetches (R23).*
- [x] **GH9 — Fake provider and conformance suite.** A test double of the GitHub API that serves
      a configurable estate (number of repositories, change rate, failures, rate limits), and a
      suite every `ScmProvider` must pass.
  - It is what Y2–Y6 run against, and what the Azure DevOps provider will be held to in M4.
- [ ] **GH10 — Live verification.** The conformance suite and Y1 pass against a real
      organization, run on demand, not on every pull request.
  - *Open in part: a complete run passed against a real organization and a personal account (Y1). The conformance suite cannot be pointed at a real organization yet.*

### CB. Catalog build

- [x] **CB1 — Fetch the control repo.** Resolve the tracked branch to a commit and obtain its
      content through the provider, like any other repository.
- [ ] **CB2 — Build.** Install dependencies from the lockfile with scripts disabled, by running
      the server executable as Bun (validated in V2); bundle code recipes; compile declarative
      ones; validate the whole catalog with the checks of `lr validate`.
  - A control repo without a lockfile fails the build.
  - The build runs in a scratch directory that is removed afterwards, with only the package
    registry reachable.
  - *Open in part: everything but the last line. The install runs without scripts in a scratch directory, but its network access is not restricted to the registry.*
- [x] **CB3 — Store and distribute.** A catalog version — commit, recipe manifests, digests and
      bundles — is written to PostgreSQL once and never changed. Workers load it by ID and cache
      it on local disk by digest.
- [x] **CB4 — Failure is contained.** A catalog that fails to build never replaces the active
      one: the run aborts in stage 1, the previous results stand, and the run record carries
      the same messages `lr validate` would print.
- [x] **CB5 — Reuse.** A commit that was already built is not built again.

### INV. Inventory sync

- [x] **INV1 — Upsert.** Repositories are keyed by connection and immutable provider ID.
  - A rename or transfer keeps the repository's row and history; a deleted repository is
    soft-deleted and its results kept.
- [x] **INV2 — Scope.** Archived, disabled, empty and forked repositories are excluded by
      default, each exclusion configurable (SPEC §4.5). An excluded repository stays in the
      inventory with the reason.
- [x] **INV3 — Attributes** are resolved through `AttributeSource` and stored with the
      repository: the built-in ones of SPEC §4.4, topics and custom properties.
- [x] **INV4 — Versions of inputs.** Head SHA, settings hash and directory hash are captured in
      the same sync, so that a plan is computed from one consistent picture.
- [x] **INV5 — Partial failure.** A sync that cannot complete for a connection leaves that
      connection's previous inventory in place and the run continues for the others; a
      repository is never marked deleted because a page failed to load.

### PL. Planner

- [x] **PL1 — Pairs.** For every in-scope repository and every recipe of the catalog version
      whose `providers` allow it, compute the fingerprint and compare it with the stored one.
- [x] **PL2 — Decisions.** Unchanged and conclusive → carried forward, nothing written.
      Changed → stale. Last status `error` → stale.
- [x] **PL3 — Jobs.** One scan job per repository that has at least one stale pair, naming the
      commit, the catalog version and the stale recipes. Enqueued transactionally with the plan.
  - A repository whose stale recipes need no content is marked so, and its job downloads
    nothing.
- [x] **PL4 — Dependencies.** A job evaluates the dependency closure of its stale recipes (R5).
- [x] **PL5 — Full runs.** A run that ignores fingerprints, on a configurable cadence (default
      weekly) and on demand. A carried-forward result that differs from its re-evaluation is
      recorded as a cache inconsistency, naming the recipe.
- [x] **PL6 — Cost.** Planning does not load evidence, does one pass over `result_state`, and
      meets the bound in Y4.

### Q. Queue and workers

- [x] **Q1 — Queue.** PostgreSQL-backed (pg-boss, or the fallback chosen in PRE2): a job is
      claimed by exactly one worker, held under a lease, retried up to a limit when the lease
      expires, and dead-lettered after that.
  - A dead-lettered job produces `error` results for its stale pairs, with the cause.
  - *The fallback: a queue of our own (R15).*
- [x] **Q2 — Worker.** The `worker` role claims jobs, obtains a token from the broker (SCH5),
      materializes content once per job, runs the sandbox, and writes results (ST2).
  - Concurrency per worker is capped by configuration (default 4).
  - The workspace is created per job and destroyed afterwards, also when the job fails.
- [x] **Q3 — Joining and leaving.** Any number of workers may start or stop during a run without
      configuration. On `SIGTERM` a worker stops claiming, finishes the jobs in flight and
      exits. Each worker writes a heartbeat, which is informational only.
- [x] **Q4 — Provider failures are not recipe failures.** A repository whose content cannot be
      fetched after retries yields `error` for its pairs with a provider cause; it does not
      count toward the circuit breaker of SCH7.

### SB. Sandbox

- [x] **SB1 — The `sandbox` role.** The server executable re-invoked for one job: it loads the
      job's bundles, evaluates them in order, and exchanges only serializable messages with the
      worker.
  - It starts with an empty environment and receives no token. Provider and directory data
    reach it only as answers to context calls.
  - `ctx.http` is performed by the worker, which enforces the recipe's `network` list.
- [x] **SB2 — Level `process`.** A plain child process with the limits of RC2. Documented as not
      a security boundary.
- [ ] **SB3 — Level `sandbox`.** The mechanism chosen in PRE1: no network, the workspace as the
      only visible tree and read-only, process creation blocked.
  - The server refuses to start at this level where the mechanism is unavailable, and says
    what is missing. It never silently falls back to `process`.
  - *Open in part: built on bubblewrap (Linux) and `sandbox-exec` (macOS), both verified by the hostile-recipe suite; refuses to start where the mechanism does not work. Open: on Linux only other programs are out of reach — a process can still start a copy of itself — and the mechanism is untested from inside a container.*
- [x] **SB4 — Hostile recipes.** A test catalog of recipes that misbehave — each item of Y7,
      plus one that exhausts memory, one that never returns, one that prints megabytes, and one
      that returns a malformed result — is part of the suite at both levels.
- [x] **SB5 — Overhead.** Start-up cost of the sandbox per job is measured at both levels and
      recorded; it feeds the worker sizing in the documentation.
  - *Measured on macOS: about 58 ms at `process`, 64 ms at `sandbox`. Linux not measured.*

### SCH. Scheduler

- [x] **SCH1 — Schedule.** A cron expression with a time zone (default `0 1 * * *`).
  - Runs do not overlap: a run that is due while another is in progress is skipped, and the
    skip is recorded and logged as a warning.
- [x] **SCH2 — Leader.** One scheduler runs the pipeline, chosen by a PostgreSQL lock. A standby
      takes over when the leader disappears.
  - *By a lease row rather than a lock (R18).*
- [x] **SCH3 — The pipeline.** Stages 1–4 of SPEC §5.1 — sync configuration, sync inventory,
      plan, evaluate — and a closing stage that records run health: repositories planned,
      evaluated, carried forward and failed, duration per stage, API calls per connection.
- [x] **SCH4 — Resumable.** Each stage is idempotent and its completion is recorded. A scheduler
      that starts and finds an unfinished run continues it from the first incomplete stage.
- [x] **SCH5 — Token broker.** An internal, authenticated endpoint served by every scheduler
      replica, not exposed with the public API, from which a worker obtains the read token for
      the repository of the job it holds — and for no other.
- [x] **SCH6 — On-demand runs.** Rescan one repository (ignoring fingerprints), run one recipe
      everywhere, full run. Requested through the API, queued behind a run in progress.
- [x] **SCH7 — Circuit breaker.** A recipe that errors on more than a threshold (default 20%)
      of its evaluations in a run, past a minimum sample, is suspended for the rest of the run;
      its previous results are kept and the run record says so.

### API. REST API

- [x] **API1 — Skeleton.** `/api/v1` on Hono and `Bun.serve`, request and response schemas in
      Zod, the OpenAPI document generated from them. Consistent errors, cursor pagination,
      filtering by attribute.
- [x] **API2 — Authentication.** Bearer tokens configured at deployment (R6). Every handler
      passes through `AccessPolicy.can(subject, action, resource)`, with the allow-authenticated
      implementation (SPEC §8.9).
  - An unauthenticated request reaches no handler. Tokens are compared in constant time and
    never logged.
- [x] **API3 — Read endpoints.** Connections; repositories (with scope status and attributes);
      results by repository and by recipe, filterable by status; the transition history of a
      pair; recipes and catalog versions; runs with their health; the evaluation detail kept
      for debugging.
- [x] **API4 — Actions.** Trigger a run (incremental or full), rescan a repository, run one
      recipe everywhere. Each is recorded in the audit log with the token that requested it.
- [x] **API5 — Health.** Liveness and readiness endpoints for every role.
- [x] **API6 — The `api` role executes no jobs** and holds no provider credentials.

### SRV. Server executable and deployment

- [x] **SRV1 — `lanterna-rubra`.** One executable with the roles `api`, `scheduler`, `worker`,
      `sandbox`, `migrate` and `all`, compiled for `linux-x64` and `linux-arm64`, with the
      standard catalog embedded.
  - *CI compiles both Linux executables and runs the roles suite from each of them, on `linux-x64` and `linux-arm64`, without Bun's sources.*
- [x] **SRV2 — Configuration.** Bootstrap settings through the environment: database URL,
      control repo location, references to credentials, API tokens. Everything else from
      `lanterna-rubra.yml` in the control repo, whose M1 schema covers connections, schedule,
      scope exclusions, full-run cadence, isolation level and limits.
  - `lr validate` checks the same schema.
  - An invalid configuration stops the server at start-up, or the run in stage 1, with the
    message `lr validate` would give.
- [x] **SRV3 — Logs.** Structured JSON, correlated by run, job, repository and recipe. Tokens
      and keys never appear (Y12).
- [ ] **SRV4 — Image.** The executable on a minimal base image, non-root, for both
      architectures; published from the release workflow.
  - *Open in part: CI builds the image for its own architecture and checks that it runs as user 10001 and answers `version` and `openapi`. The two-architecture build and the publishing are in the release workflow, which has not run.*
- [ ] **SRV5 — Docker Compose.** An `all` container and PostgreSQL; a second file that runs the
      roles separately with `--scale worker=N`, which is what Y6 is tested on.
  - *Open: both files are validated by `docker compose config` in CI; neither has been started. Y6 was tested on the same roles as separate processes, without Compose.*
- [x] **SRV6 — Upgrades.** `migrate`, then restart. A run in progress when the server is
      upgraded resumes afterwards.

### CLI. Command line

- [x] **CLI1 — `lr run --repo <url>` and `lr fix --repo <url> --dry-run`.** Evaluate a single
      remote GitHub repository with the user's own token: content, settings and directory come
      from the provider, so nothing is skipped for missing inputs.
  - `--apply` is refused for a remote repository.
- [x] **CLI2 — Operations client.** `lr server status`, `lr server run [--full]`,
      `lr server rescan <repository>`, `lr server results <repository>`, over the API with a
      token.
  - Can slip to M2 without blocking M1's exit conditions; the API is the deliverable.

### DOC. Documentation

- [x] **DOC1 — Installation.** From nothing to a first completed run with Docker Compose. The
      document timed in Y13.
  - *Written; not yet timed (Y13), and its Compose steps have not been run (SRV5).*
- [x] **DOC2 — GitHub App.** Creating the App with the read-only permission set of SPEC §8.3,
      installing it, and supplying its credentials.
- [x] **DOC3 — Configuration reference.** Environment variables and `lanterna-rubra.yml`.
- [x] **DOC4 — Operations.** What a run does, how to read a run record, rescans and full runs,
      worker sizing from the measured numbers (SB5, Y4), what each isolation level guarantees,
      troubleshooting from logs.
- [x] **DOC5 — API.** The published OpenAPI document and a short guide to the common queries.
- [x] **DOC6 — Recipe reference.** `ttl`, the `setting` primitive, the settings model, and the
      difference between a local checkout and a commit (untracked files, LFS, submodules).

### VAL. New technical validations

Spikes, written up under `docs/validations/` like V1–V4.

- [x] **V5 — Archive extraction on Bun.** Streaming gzip and tar extraction in-process, with
      the limits of GH6, on repositories of several gigabytes.
  - Outcome: Bun's built-in support, or a named library.
- [ ] **V6 — Cost of inventory on the real API.** The GraphQL point cost and request count of
      the inventory query with settings, measured against a real organization and extrapolated
      to 10,000 repositories.
  - Outcome: the page size and query shape GH3 and GH4 use, and the arithmetic behind Y5.
  - *Open in part: measured with a GitHub App on 209 repositories — cost, time (90 ms per repository, which made the page size 50 rather than 100) and the hourly budget an installation reports. The extrapolation to 10,000 is arithmetic; a large organization was not available.*
- [x] **V7 — Planner at scale.** Two million (repository, recipe) pairs in PostgreSQL: time to
      plan, and to write a full run's results.
  - Outcome: the indexes and batch sizes ST2 and PL6 use, or a change to the storage model
    before it is built on.

## 4. Suggested order

1. **PRE1–PRE4.** The two validations decide the sandbox mechanism and the queue; publishing
   unblocks the catalog build; CI with PostgreSQL unblocks everything that follows.
2. **V5–V7** alongside, and **RC1–RC5**: the process boundary and fingerprints are needed by
   everything downstream and need no database.
3. **GH1, GH9**, then **GH2–GH8** against the fake provider. **CLI1** as soon as content,
   settings and directory work: it is the cheapest way to exercise the provider end to end.
4. **ST1–ST3**, **CB1–CB5**, **INV1–INV5**.
5. **PL1–PL6**, **Q1–Q4**, **SB1–SB2** — the first complete run, at the `process` level.
6. **SCH1–SCH7**, **SRV1–SRV5** — the first unattended night (Y1 against the fake provider).
7. **SB3–SB5**, **RC6–RC9**, **API1–API6**.
8. **GH10**, **ST4–ST5**, **SRV6**, **DOC1–DOC6**, **CLI2**.
9. Exit conditions **Y1–Y13**; **PRE5**, **PRE6** any time before.

## 5. Decisions this plan adds to the spec

R1–R14 were made to make M1 well-defined; R15–R28 while building it. Each should be confirmed
and then folded into SPEC.md.

| # | Decision | Reason |
|---|---|---|
| R1 | Publishing the SDK packages to npm is a prerequisite of M1 (PRE3). | The server installs a control repo's dependencies from a registry; nothing else can be resolved there. |
| R2 | Without policies, the server evaluates every recipe of the catalog on every in-scope repository with default parameters. A configuration switch leaves the standard catalog out. | Policies are M2. Continues M0's P3. |
| R3 | The schema of M1 leaves out `finding`, `exemption`, `fix_attempt` and the daily aggregate tables. They are created by the milestone that fills them; the aggregates are back-filled from `result_transition`. | A table nothing writes to is untested design. The transition log makes the back-fill exact. |
| R4 | "All result statuses" in M1 means the model: raw and effective status are both stored and `exempt` is a valid value. Nothing produces `exempt` until exemptions exist in M2. | SPEC §10 lists all statuses under M1 and exemptions under M2. |
| R5 | A scan job re-evaluates the dependency closure of its stale recipes instead of storing the `data` a dependency hands over. A dependency whose fingerprint was unchanged must reproduce its stored result; a difference is a cache inconsistency. | `data` can be large and is not otherwise worth storing; dependencies are cheap next to fetching content; and it checks carry-forward for free. |
| R6 | The API authenticates with tokens configured at deployment. There is no user sign-in and no token management in M1. | OIDC is M2; M1's clients are scripts and the CLI. |
| R7 | The M1 server has no `remediator` role and requests no write permission from GitHub. | Remediation is M3; an installation that cannot write cannot do damage while the engine is new. |
| R8 | `ctx.settings` and `ctx.org` answer from the snapshots taken at inventory sync, not from live calls. | The result must depend on exactly what the fingerprint covers; live calls would also multiply API use by the number of recipes. |
| R9 | A new package holds the persistence layer; `core` stays free of the database and of any provider. Proposed layout: `packages/store`, `packages/provider-github`, `packages/server`. | Keeps the M0 engine testable without PostgreSQL, and the provider seam honest. |
| R10 | The provider is tested against an in-repository fake of the GitHub API on every pull request, and against a real organization on demand. | Scale, failure and rate-limit scenarios cannot be produced on demand against the real API. |
| R11 | The `sandbox` level never degrades silently: where the mechanism is unavailable the server refuses to start at that level. | A weaker boundary than the one configured is worse than a refusal. |
| R12 | An `external` recipe must declare a `ttl` (RC3). | SPEC §5.2 derives the fingerprint from it and §3.1 does not define the field. |
| R13 | Skipped overlapping runs and suspended recipes are recorded and logged in M1; alerting on them waits for notifications in M4. | SPEC §5.1 and §5.5 say "an alert is raised"; there is no channel to raise it on yet. |
| R14 | Y4 is measured on a deployment that is written down with the result — machine size, worker count, PostgreSQL size — rather than on a number fixed in advance. | SPEC §9 says "a reasonable worker count"; the measurement is what makes it concrete. |

Made while building M1:

| # | Decision | Reason |
|---|---|---|
| R15 | The job queue is a table of our own, claimed with `SELECT … FOR UPDATE SKIP LOCKED`, not pg-boss. | A job here is one repository of one run, with a lease, a refund of the attempt when the provider says "later", and a pause per connection. That is a few dozen lines on a table that is enqueued in the planner's transaction; on a general queue it would have been configuration and workarounds. It is the fallback SPEC §11.3 names. |
| R16 | The GitHub client is a thin typed client over `fetch`, not Octokit. Task GH8's "Octokit's throttling stays enabled" does not apply. | The provider uses about ten endpoints. Its rate-limit handling has to share one budget between processes through the database and to tell a worker "come back at this time" instead of sleeping, which a client-side throttling plugin cannot do; V4 also found that Octokit's throttling spaces GraphQL requests a second apart. |
| R17 | A fingerprint also covers a hash of what the recipe sees as `ctx.repo` — name, visibility, default branch, topics, languages, attributes. | `appliesTo` and checks read them; a change of topic must re-evaluate. SPEC §5.2 did not list it. |
| R18 | The leading scheduler is chosen by a lease row with an expiry, not a PostgreSQL advisory lock. | A session lock is lost with its connection and cannot be seen by anyone else; a row can be read, tested and taken over at a known time. |
| R19 | A recipe's stored digest includes the engine's version. | A new engine may evaluate the same recipe differently; upgrading re-evaluates everything once. |
| R20 | `LR_CONTROL_REPO` may be a directory, which is then used as it is, without Git. | Tests, the scale measurement and trying the server out need no GitHub. |
| R21 | One sandbox process per job evaluates all of the job's recipes. A recipe that is stopped for time or memory takes the process with it; the worker starts another for the recipes that remain. | Start-up is paid once per repository, not once per pair: 60 ms instead of 12 seconds at 200 recipes. |
| R22 | The memory cap is enforced by the worker watching the sandbox process's size, not by the kernel. | No mechanism that needs no privileges limits memory on both platforms. It is a soft cap: a recipe can overshoot between two looks. |
| R23 | The token broker paces repository fetches per connection: `LR_PROVIDER_POINTS_PER_MINUTE`, default 700, against GitHub's limit of 900. | GitHub documents a per-minute limit that is far below what the engine can do, and every fetch begins at the broker, so pacing there paces all workers together. |
| R24 | `execution.isolation` in `lanterna-rubra.yml` is the least isolation a control repo accepts. A worker running below it refuses its jobs with an error; the level a worker runs at is a deployment setting (`LR_ISOLATION`). | Who writes recipes and who runs workers may differ; neither should be able to lower the other's bar silently. |
| R25 | The build of a control repo's dependencies is not confined to the package registry (CB2's last line). | Not achievable without the same OS mechanism as the sandbox; deferred to it. Scripts are disabled and the lockfile is frozen. |
| R26 | The schedule is read from the newest catalog version, and a run that failed in its first stage is retried after five minutes. | A schedule changed in the control repo must take effect without a successful run in between. |
| R27 | A full run writes an `evaluation` record for every pair, whether its result changed or not. | It is the record that the pair was looked at. It costs about 700 MB per full run at 10,000 × 200; whether a confirming evaluation should be recorded more cheaply is left to M2. |
| R28 | Tooling: Biome was removed. Formatting is `bun fmt`; unused code is reported by the TypeScript compiler; there is no separate linter. CI runs the whole suite on Linux only, and the `lr` tests and authoring loop also on macOS. | Fewer tools; and the server runs only where we choose, while `lr` runs on its users' machines. |

## 6. Needed from the project owner

| Item | Blocks |
|---|---|
| ~~A GitHub App with the read-only permissions of SPEC §8.3, installed on an organization that can be used for testing~~ — done. Its credentials are not CI secrets, so live verification stays a thing done by hand. | GH10, V6, Y1, Y12 |
| ~~The first publish of the six packages by hand, and `npm trust` for each~~ — done. A tag, to see CI publish by itself ([CONTRIBUTING.md](../../CONTRIBUTING.md#releasing)). | PRE3 |
| Where the container image is published (GitHub Container Registry under the organization is assumed) | SRV4 |
| Branch protection on `main` with the CI checks required | PRE4 |
| Confirmation of the scale target for Y4 (10,000 repositories × 200 recipes, from SPEC §9) and a machine or budget to run it on | Y4, Y5, V7 |
| Whether GitHub Enterprise Server has to be verified in M1, or only not excluded by design (assumed) | GH2 |
| Someone to do the two timed walkthroughs | PRE5, Y13 |
