# M2 — Policies, scoring and UI: tasks and completion conditions

| | |
|---|---|
| **Milestone** | M2 of [SPEC.md](SPEC.md) §10 |
| **Spec version** | Draft v0.4 |
| **Date** | 2026-12-16 |
| **Builds on** | [M1](m1-tasks.md) |
| **Status** | Not started |

Task and condition IDs in this document do not collide with those of M0 and M1: exit conditions
are **Z**, decisions are **S**, task groups have their own prefixes, and validations continue
the numbering of V1–V7.

## 1. What M2 is

> *Deliverable:* Policies and enforcement levels, exemptions, attributes, scoring, daily
> snapshots, web UI (overview, repository, recipe, runs), OIDC sign-in, the `AccessPolicy` and
> `OwnershipResolver` interfaces with their default implementations.
> *Proves:* the product is usable by repository owners and leadership.

M1 ends with a server that knows, for every repository, which recipes pass. M2 ends when a
person who has never seen the control repo can open a browser, sign in with the company's
account, and see how the organization is doing, which repositories drag it down, what exactly
is wrong in one of them and since when — and when the platform team can decide, in reviewed
YAML, which standards apply to which repositories, how much each one weighs, and who is excused
until when.

### In scope

- What M1 left open and M2 cannot be called done without (§3, group CO).
- Policies: selectors, enforcement levels, parameters and weights per policy, resolution by
  priority.
- Exemptions: synced from the control repo, with expiry, producing the `exempt` status.
- Effective status as something distinct from raw status, and the stage of a run that derives
  it.
- Findings: the lifecycle of a failure, with regressions and time to resolve.
- Scores and grades per repository; roll-ups by attribute; compliance rate per recipe.
- Daily snapshots, trends read from them, and annotations for policy and catalog changes.
- The web UI, embedded in the server executable.
- OIDC sign-in, sessions, managed API tokens, and `AccessPolicy` at every operation.
- The `OwnershipResolver` interface and its null implementation.
- `lr run` and `lr validate` with policies and exemptions; the score on the command line.
- The API for everything above. The UI has no endpoint of its own.

### Out of scope (and where it lands)

| Not in M2 | Milestone |
|---|---|
| Pull requests, fix modes taking effect, the **Propose fix** action, campaigns, the fix funnel, `lr preview` | M3 |
| Notifications of any kind, including "exemption expires in 14 days" and routing rules | M4 |
| Azure DevOps, Helm chart, Prometheus metrics and tracing, the `container` isolation level | M4 |
| Roles, per-repository visibility, a real `OwnershipResolver`, team roll-ups, "my repositories" | Roadmap |
| Requesting an exemption from the UI (SPEC §11.2 Q5) | Roadmap |
| Event-driven rescans through webhooks | Roadmap |

`fix.mode` is accepted in a policy and stored, so that policies written now stay valid; nothing
reads it until M3.

## 2. Milestone exit conditions

M2 is complete when **all** of the following hold. "Fake provider" is the in-repository
stand-in for the GitHub API; "live" means a real GitHub organization.

- [ ] **Z1 — Policies decide what is evaluated.** For every repository, the recipes evaluated
      are exactly those its matching policies select, with the parameters of the entry that
      wins; a recipe no matching policy mentions is not evaluated there. Against the fake
      provider:
  - changing a recipe's `params` in a policy re-evaluates that recipe on the repositories the
    policy matches, and nothing else;
  - changing `enforcement` or `weight` evaluates **nothing** and changes scores;
  - a repository whose attributes change so that a policy stops matching loses those recipes
    at the next run; their history is kept.
- [ ] **Z2 — Exemptions.** While an exemption is active the pair's effective status is `exempt`
      and its raw status keeps being evaluated and shown. An exemption that expires stops
      applying at the first run after its date, without any evaluation. One that exceeds the
      maximum duration, or lacks a reason, never reaches production: `lr validate` and the
      catalog build reject it.
- [ ] **Z3 — The score is right.** For every repository of a generated estate, the stored score
      and grade equal those of an independent reference computation from the stored results:
      enforced and conclusive results only, weights by severity or by policy, the critical
      cap, and *unscored* for a repository with nothing that counts. Weights, grade bands and
      the cap follow `lanterna-rubra.yml`.
- [ ] **Z4 — Local equals production, with policies.** For the same commit and catalog version,
      `lr run --repo <url>` and the server agree on which recipes apply, on raw and effective
      status of each, on enforcement, and on the score and grade. (Extends M1 Y8.)
- [ ] **Z5 — Trends.** After every completed run there is a snapshot for every in-scope
      repository, every value of every roll-up dimension and every recipe. A trend over any
      period is answered from snapshots alone. Thirty simulated nights give thirty points; a
      policy promotion and a catalog change in between appear as annotations on the right day.
- [ ] **Z6 — Findings.** Every failure of an applied recipe has one open finding from the run
      in which it began to the run in which it ended, with the reason it ended. A failure that
      returns is a regression. Mean time to resolve and the age distribution are derived from
      findings and match a reference computation.
- [ ] **Z7 — The UI answers the questions it exists for.** A signed-in user gets from the
      organization overview to the message, evidence and "since" date of a failing recipe in
      one repository in at most three clicks. Overview (also scoped to any attribute value),
      repository, recipe, findings, exemptions and runs views exist. Everything the UI shows
      comes from operations of the published OpenAPI document; a test fails if the UI calls
      anything else.
- [ ] **Z8 — Sign-in.** A user signs in through OIDC and nothing else; there are no local
      passwords. Verified in CI against a test identity provider, and live against one real
      provider (Microsoft Entra ID or Okta). Without a session or a token no request reaches a
      handler. Sessions expire, sign-out ends them, and an action cannot be triggered from
      another site.
- [ ] **Z9 — The authorization seam is real.** Every API operation asks
      `AccessPolicy.can(subject, action, resource)` with a named permission and the repository,
      recipe or installation concerned. With a test policy that denies one repository to one
      user, that repository is absent from every list and answers "not found" everywhere,
      without a change outside the policy.
- [ ] **Z10 — The ownership seam is real.** Repositories carry owners in the API, supplied by
      an `OwnershipResolver`. With the default resolver every repository has none; with a test
      resolver owners appear, without a change to the schema or to any handler.
- [ ] **Z11 — Scale.** At 10,000 repositories × 200 recipes, with 50 policies and 1,000
      exemptions, on a deployment recorded with the result: planning stays under the bound of
      M1 Y4; deriving effective statuses, findings, scores and snapshots for a whole run takes
      under 5 minutes; the overview and a repository page are answered in under 500 ms at the
      95th percentile while a full run is in progress. Storage per year of snapshots is
      measured and stated.
- [ ] **Z12 — Upgrade.** A database of an M1 installation migrates in place. Its results and
      their history are intact, scores and snapshots exist for the days before the upgrade,
      and a control repo without a `policies/` directory is evaluated exactly as before.
- [ ] **Z13 — Audit.** Every sign-in, token creation and revocation, operational action, and
      every change of policies or exemptions that a catalog version brings is in the audit
      log, attributed to a user, a token or a commit.
- [ ] **Z14 — First scored dashboard in under an hour.** Following the installation guide, a
      person who has not seen the project goes from nothing to an overview with scores, signed
      in. (SPEC §9. Manual.)

## 3. Tasks

### CO. Carried over from M1

What M1 built and nothing has yet touched ([M1 §0](m1-tasks.md#0-status-2026-12-16)). CO1–CO3
gate M2: a product meant to be looked at by people needs real data behind it.

- [ ] **CO1 — A live run.** A GitHub App with the read-only permission set, installed on a real
      organization; a complete run; the conformance suite against it. Closes M1 Y1, Y12 and
      GH10.
  - Records what a real installation's rate-limit headers say, and whether creating a token
    per repository at volume meets a limit GitHub does not document (the open half of V6).
  - *Done in part on 2026-12-16: a complete run with a GitHub App on 209 repositories, which
    closed M1 Y12 and found two defects, both fixed
    ([V6](validations/v6-inventory-cost.md#what-a-github-app-showed)). Left: a large
    organization, and a way to point the conformance suite at a real one.*
- [ ] **CO2 — The packages are on npm.** The first version of the six published packages by
      hand, `npm trust` for each, then one release from a tag that publishes by itself
      ([CONTRIBUTING.md](../CONTRIBUTING.md#releasing)). Closes M1 PRE3.
  - After it, the example control repo runs on a server (the open part of M1 Y3).
  - *Done in part on 2026-12-16: version 0.1.0 of the six packages is on npm and npm trusts
    the release workflow. Left: a release from a tag, and the example control repo on a
    server.*
- [ ] **CO3 — A Compose deployment, started.** `docker compose up` to a completed run, from the
      published image, following the installation guide. Closes M1 SRV5 and the Compose half
      of Y1.
- [ ] **CO4 — V1 from inside a container.** Whether bubblewrap can create its namespaces in the
      image under Docker's and Kubernetes' default settings, and what has to be relaxed if not.
      Decides the default of `LR_ISOLATION` in the Compose files.
- [ ] **CO5 — A recipe cannot start a copy of itself on Linux.** A seccomp filter or a process
      limit inside the sandbox, so that the last exception of M1 Y7 is closed — or a recorded
      decision that the `container` level of M4 is where it closes.
- [ ] **CO6 — What a full run stores.** Decide and implement M1 R27: a full run confirms 1.9
      million results at the scale target and writes a row for each. See S16.
- [ ] **CO7 — The decisions of M1 are in the spec.** R1–R28 are confirmed or changed, and
      SPEC.md says what was built.
- [ ] **CO8 — The walkthroughs.** M0 X2 and M1 Y13 are done by a person and recorded; Z14
      replaces neither.
- [ ] **CO9 — CI is required.** The checks of the CI workflow are required on `main`.

### POL. Policies

- [ ] **POL1 — The `Policy` kind.** `policies/**/*.yml` in the control repo, with the schema of
      SPEC §4.2: `metadata.name`, `metadata.priority`, `spec.selector`, `spec.recipes[]` with
      `id`, `enforcement`, `params`, `weight`, `fix.mode`. A JSON Schema is published next to
      the recipe schema.
- [ ] **POL2 — Selectors.** One implementation, used by policies, exemptions, roll-ups and the
      API's filters (S6): attribute equality, membership for list-valued attributes, a list of
      accepted values, and `exclude` by repository reference with globs.
  - A selector is a pure function of what the inventory stores about a repository.
- [ ] **POL3 — Validation.** `lr validate` and the catalog build report, all at once: unknown
      recipe ids; parameters that the recipe's schema rejects; two policies with the same
      name; two policies of equal priority that both mention a recipe (a tie has no winner); a
      recipe enabled while a recipe it depends on is switched `off` by the same policy.
- [ ] **POL4 — Resolution.** For a repository: the matching policies in ascending priority; per
      recipe, the entry of the highest priority wins as a whole. The outcome is, per recipe:
      enforcement, parameters, weight, and the name of the policy that decided.
  - `enforcement: off` removes a recipe that a lower policy enabled.
  - Recipes that an applied recipe depends on are evaluated even if no policy mentions them
    (S2).
- [ ] **POL5 — Policies in the catalog version.** Policies and exemptions are built into the
      catalog version with the recipes: immutable, identified by the control repo's commit,
      and what every stage of a run reads (S3).
- [ ] **POL6 — The planner applies them.** Pairs are planned only where a policy applies the
      recipe; the resolved parameters enter the fingerprint, as they already do. Enforcement,
      weight and the deciding policy do not (S4).
  - A pair that is no longer applied is retired: its state is closed with a transition, kept
    in history, and absent from current results.
  - Resolution is computed once per distinct set of matching policies, not once per
    repository.
- [ ] **POL7 — No policies at all.** A control repo without a `policies/` directory behaves as
      in M1, through an implicit policy (S1). `lr validate` says so. `lr init` writes an
      explicit `policies/baseline.yml`.

### EXM. Exemptions

- [ ] **EXM1 — The `Exemption` kind.** `exemptions/**/*.yml`, one or several documents per file,
      with the schema of SPEC §4.3: `recipe`, `repos` (a list or a selector), `reason`,
      `ticket`, `expires`, `permanent`.
- [ ] **EXM2 — Validation.** `reason` is mandatory; so is `expires` unless `permanent: true`.
      A duration beyond the maximum (default 180 days, configurable) is an error. An exemption
      that has already expired, names an unknown recipe or matches no repository is a warning.
- [ ] **EXM3 — Sync.** The `exemption` table follows the catalog version: an identity that is
      stable across edits of reason and date, the catalog version in which it first appeared
      and the one in which it disappeared.
  - Who approved it is recorded as far as S7 allows.
- [ ] **EXM4 — Reports.** Active, expiring within 14 days, expired, and permanent exemptions,
      each with age, reason, ticket, and whether the exempted recipe would pass today.

### RSV. Effective status

- [ ] **RSV1 — A stage of its own.** After evaluation, a run derives, for every applied pair,
      its enforcement, weight and effective status from the raw status, the policies, the
      exemptions and the run's date. It needs no repository content and no provider call, and
      it runs in every run, also when nothing was evaluated (S4).
  - Idempotent and resumable like the other stages.
- [ ] **RSV2 — `exempt`.** A conclusive raw status under an active exemption becomes `exempt`;
      `not_applicable`, `blocked` and `error` stay what they are (S5).
- [ ] **RSV3 — Transitions.** A change of effective status that no evaluation caused — an
      exemption beginning or ending, a pair retired — is a transition like any other, naming
      its cause. M1 Y9 holds for effective status too: the status of a pair at any past moment
      can be reconstructed, with why.
- [ ] **RSV4 — Cost.** The stage is set-based: it touches only pairs whose inputs changed since
      the last run, and meets the bound in Z11.

### FND. Findings

- [ ] **FND1 — Lifecycle.** A `finding` opens when the effective status of an applied pair
      becomes `fail` and closes when it stops being `fail`, with the reason: fixed, exempted,
      no longer applicable, no longer applied, repository out of scope.
  - Enforced and advisory findings are both recorded, and distinguishable.
  - `error` and `blocked` do not close a finding: nothing is known to have been fixed.
- [ ] **FND2 — Regressions.** A finding that opens on a pair whose last finding was fixed is
      flagged as a regression.
- [ ] **FND3 — Metrics.** Mean time to resolve, regression count, age distribution of open
      findings, exemption count and age — per repository, per recipe and per roll-up value,
      derived from findings and stored with the daily snapshots.
- [ ] **FND4 — Back-fill.** Findings for the time before M2 are derived from
      `result_transition` by the migration (S10).

### SCR. Scoring

- [ ] **SCR1 — Configuration.** A `scoring` section in `lanterna-rubra.yml`: weight per
      severity, grade bands, the critical cap. Defaults are those of SPEC §7.1.
- [ ] **SCR2 — Repository score.** A pure function in `core`, from a repository's results to
      score, grade, and the counts by status that are shown next to them.
  - Only `enforced` results with an effective status of `pass` or `fail` take part.
  - No participating result: *unscored*, which is neither 0 nor 100.
  - The grade is taken from the unrounded score; the cap is applied last.
- [ ] **SCR3 — Stored.** The current score of every repository is stored by the stage of RSV1
      and never computed while answering a request.
- [ ] **SCR4 — The same function everywhere.** `lr run` prints the score it computes with the
      function of SCR2; the server stores what the same function returns. Z3 and Z4 rest on
      this.
- [ ] **SCR5 — Roll-ups.** Group score — the mean of the scores of the group's scored
      repositories — repository count, unscored count and grade distribution, for every value
      of every roll-up dimension (S9).
- [ ] **SCR6 — Recipe compliance.** Per recipe: passing ÷ (passing + failing) over the
      repositories where it is applied and applicable, with the counts of every status.

### SNP. Snapshots and trends

- [ ] **SNP1 — Tables.** `repo_score_daily`, `rollup_daily`, `recipe_daily`, written by the
      closing stage of a run, one row per subject and day (S8).
- [ ] **SNP2 — Annotations.** A catalog version that differs from its predecessor leaves
      annotations on the day it took effect: recipes added and removed, entries promoted or
      demoted, weights changed, exemptions begun and ended.
- [ ] **SNP3 — Back-fill.** The migration computes snapshots for the days before M2 from
      `result_transition` (M1 R3, S10).
- [ ] **SNP4 — Movers.** The repositories whose score rose and fell most over a period, from
      snapshots.
- [ ] **SNP5 — Size.** Storage after 30 simulated nights at the scale target is measured, and a
      year extrapolated and stated in the operations guide.

### OWN. Ownership

- [ ] **OWN1 — `OwnershipResolver`.** An interface in `core` that answers "who owns this
      repository?" with zero or more owners, each a team or a person. The default returns none.
- [ ] **OWN2 — Call sites.** Owners are resolved during inventory sync and stored with the
      repository; the API returns them. Nothing else depends on them yet.
- [ ] **OWN3 — Proof.** A resolver that exists only in tests makes owners appear end to end
      (Z10).

### AUT. Sign-in and authorization

- [ ] **AUT1 — OIDC.** Authorization code flow with PKCE against any compliant provider,
      configured through the environment: issuer, client id, client secret (also from a
      file), redirect URL, scopes, and the claim that carries groups. Discovery, signature and
      nonce validation by the library chosen in V9.
- [ ] **AUT2 — Sessions.** A server-side session per sign-in, stored in PostgreSQL, referred to
      by a cookie that scripts cannot read and other sites cannot send. An idle and an
      absolute lifetime. Sign-out. The identity token itself is not kept.
- [ ] **AUT3 — Requests that change something** are refused unless they come from the UI's own
      origin.
- [ ] **AUT4 — The subject.** What `AccessPolicy` is asked about: a user with subject, name,
      e-mail and groups, or a token with its name and permissions.
- [ ] **AUT5 — Permissions.** Every operation has a named permission (`results:read`,
      `scan:trigger`, `tokens:manage`, …) and names its resource. The list is part of the
      OpenAPI document. A test walks every operation and fails for one that does not ask.
  - Lists ask per item, so that a policy that hides one repository hides it everywhere (Z9).
- [ ] **AUT6 — Managed API tokens.** Created and revoked by a signed-in user, stored only as a
      hash, with a name, a set of permissions, an expiry and a last-used time. Shown once.
  - Tokens configured at deployment (`LR_API_TOKENS`) keep working (S14).
- [ ] **AUT7 — Without an identity provider.** The UI accepts an API token as sign-in when
      OIDC is not configured (S12).
- [ ] **AUT8 — Audit.** Sign-in, sign-out, token creation and revocation are in the audit log.

### HTTP. API additions

The UI is a client of this API and has no private endpoints (SPEC §7.5).

- [ ] **HTTP1 — Policies and exemptions.** The policies of the active catalog version; for a
      repository, the policies that match it and what they resolve to; the exemption reports
      of EXM4.
- [ ] **HTTP2 — Results, as applied.** Results carry raw and effective status, enforcement,
      weight, the deciding policy and the exemption, and can be filtered by each.
- [ ] **HTTP3 — Scores and trends.** Current score of a repository; snapshots over a period for
      a repository, a roll-up value and a recipe; annotations; movers.
- [ ] **HTTP4 — Roll-ups and attributes.** The dimensions, their values, and the repositories
      of a value ranked by score. The attribute names and values that exist, for filters.
- [ ] **HTTP5 — Findings.** Listed across the estate, filterable by severity, age, attribute,
      recipe, enforcement and state.
- [ ] **HTTP6 — Session and tokens.** Who am I and what may I do; the token operations of AUT6.
- [ ] **HTTP7 — CSV.** Every list is also available as CSV, through the same operation.
- [ ] **HTTP8 — Score badge.** An SVG per repository, embeddable in a README (S15).
- [ ] **HTTP9 — Contract.** The contract test of M1 Y10 covers every new operation.

### UI. Web UI

- [ ] **UI1 — Skeleton.** A single-page application in React, bundled by Bun, embedded in the
      server executable and served by the `api` role (V8). No separate front-end server, no
      request to any other host.
- [ ] **UI2 — Organization overview.** Score and trend with annotations, grade distribution,
      top failing recipes, biggest movers, open findings by severity.
  - The same view scoped to one value of any roll-up dimension is the group page, with the
    ranked list of its repositories.
- [ ] **UI3 — Repository.** Score, grade and history; every applied recipe with raw and
      effective status, enforcement, message, evidence and "since"; active exemptions; which
      policies apply; the **Rescan** action.
- [ ] **UI4 — Recipe.** Description and documentation link; compliance rate and trend; failing
      repositories; health — error rate and duration — from the evaluation records.
- [ ] **UI5 — Findings.** A filterable list across the estate.
- [ ] **UI6 — Exemptions.** The reports of EXM4.
- [ ] **UI7 — Runs.** History with stage timings, counts and errors; the run in progress.
- [ ] **UI8 — Every state has a face.** Nothing evaluated yet, a run in progress, a failed run
      (the last good data, and a notice), an unscored repository, a suspended recipe, a list
      with no rows, a request that failed.
- [ ] **UI9 — Usable by everyone.** Every view works with a keyboard alone and with a screen
      reader, meets WCAG 2.1 AA for contrast, follows the system's light or dark appearance,
      and is readable on a phone.
- [ ] **UI10 — Fast at scale.** Lists are paged by the API's cursors. No view loads the estate.
      The size of the bundle is measured and held by a test.
- [ ] **UI11 — Tested.** View logic by `bun test`; one browser test per view against a server
      with a generated estate (V10); the rule of Z7 that the UI calls only documented
      operations.

### LR. Command line

- [ ] **LR1 — `lr run` applies policies.** With policies in the control repo, `lr run`
      evaluates what applies to the repository — its attributes come from the provider with
      `--repo <url>`, from `--attr` and `--context` locally — and prints enforcement, effective
      status, active exemptions, score and grade.
  - `--all-recipes` evaluates the whole catalog, as before.
  - The JSON output gains the same fields; its `schemaVersion` changes.
- [ ] **LR2 — `lr validate`** covers POL3 and EXM2, for all files at once.
- [ ] **LR3 — `lr init` and `lr policy new`.** A baseline policy in a new control repo; a
      command that writes a policy file to start from.
- [ ] **LR4 — `lr server`** shows scores: `lr server results` prints what the repository page
      shows.

### UPG. Upgrade and deployment

- [ ] **UPG1 — Migrations.** The tables of M2 — `exemption`, `finding`, the three daily tables,
      annotations, sessions, tokens — and the new columns of `result_state`, forward-only.
- [ ] **UPG2 — Back-fill at upgrade.** FND4 and SNP3 run as part of `migrate`, are resumable,
      and report progress; at the scale target they finish in minutes.
- [ ] **UPG3 — Settings.** The environment variables of AUT1, with files for secrets, checked
      at start-up like the others. The redirect URL is derived from one public base URL.
- [ ] **UPG4 — Compose.** The Compose files carry the new settings; the `api` role is the only
      one that needs them.
- [ ] **UPG5 — Scale script.** `bun run scale` generates policies and exemptions, measures the
      stage of RSV1 and the read paths of the UI, and records Z11.

### GD. Documentation

- [ ] **GD1 — Policies and exemptions.** How a standard is rolled out: advisory first, then
      enforced; how resolution works, with worked examples; how to excuse a repository.
- [ ] **GD2 — Scoring.** What enters the score and what does not, with the arithmetic of an
      example repository; how to change weights and bands.
- [ ] **GD3 — Signing in.** Setting up OIDC, with the exact steps for Microsoft Entra ID and
      for Okta; tokens for automation.
- [ ] **GD4 — The UI,** by question: how are we doing, what is wrong with my repository, who
      still fails this recipe.
- [ ] **GD5 — Upgrading from M1.** What `migrate` does, how long it takes, what changes for a
      control repo without policies.
- [ ] **GD6 — Reference and API.** The `Policy` and `Exemption` kinds, `scoring`, the new
      `lr` output and the new operations. Samples are executed by the documentation tests.

### VAL. New technical validations

Written up under `docs/validations/` like V1–V7.

- [ ] **V8 — A web UI inside the compiled executable.** Bundling React with Bun, embedding the
      result in `bun build --compile`, serving it with the right caching — on both Linux
      targets.
  - Outcome: the build step, the size it adds, and whether anything beyond Bun is needed.
- [ ] **V9 — OIDC on Bun.** A library for discovery and token validation that runs on Bun
      without a Node-specific HTTP stack, against Microsoft Entra ID and Okta.
  - Outcome: the library, or the decision to write the flow on `fetch` with a JOSE library
    for signatures only.
- [ ] **V10 — Browser tests.** Driving a real browser from `bun test` in CI, without a second
      test runner.
  - Outcome: the tool, and what a view's test costs in CI time.
- [ ] **V11 — Derivation at scale.** Deriving effective statuses, findings, scores and three
      kinds of snapshots for two million pairs in PostgreSQL, set-based.
  - Outcome: the statements and indexes RSV1 and SNP1 use, or a change to the plan before it
    is built on.

## 4. Suggested order

1. **CO1–CO3**, and **V8–V11** alongside: a live run gives the data everything else is judged
   on, and the four validations decide tools that later tasks are built with.
2. **POL1–POL5**, **EXM1–EXM2**, **LR2**: the two kinds, their validation, the catalog version.
   Nothing here needs a database.
3. **SCR1–SCR2**, **LR1**: the score as a pure function, visible on the command line before
   the server knows about it.
4. **UPG1**, **POL6–POL7**, **RSV1–RSV4**, **EXM3**: the server applies policies and derives
   effective status.
5. **FND1–FND3**, **SCR3–SCR6**, **SNP1–SNP2**, **SNP4**: what a run leaves behind.
6. **HTTP1–HTTP5**, **HTTP7**, **OWN1–OWN3**: the API for it.
7. **AUT1–AUT8**, **HTTP6**: sign-in. Until here the UI can be built against tokens.
8. **UI1–UI11**, **HTTP8**.
9. **UPG2–UPG5**, **FND4**, **SNP3**, **SNP5**, **LR3–LR4**, **GD1–GD6**, **HTTP9**.
10. Exit conditions **Z1–Z14**; **CO4–CO9** any time before.

## 5. Decisions this plan adds to the spec

Made here to make M2 well-defined. Each should be confirmed and then folded into SPEC.md.

| # | Decision | Reason |
|---|---|---|
| S1 | A control repo without a `policies/` directory is evaluated under an implicit policy: every recipe of the catalog, `enforced`, on every in-scope repository, with default parameters. As soon as one policy file exists, only policies apply. | An M1 installation keeps working when it is upgraded, and a new one shows scores before anyone has written a policy (Z14). |
| S2 | A recipe that an applied recipe depends on is evaluated on that repository even if no policy mentions it, with its default parameters. It is stored as *implied*: not scored, not shown among the repository's results unless asked for. | A dependent cannot be evaluated without it, and whether a policy mentions the dependency cannot be checked ahead of time: selectors differ per repository. |
| S3 | Policies and exemptions are part of the immutable catalog version. | A run uses one consistent picture of recipes, policies and exemptions; a past score can be explained by the commit it came from. |
| S4 | Enforcement, weight and exemptions never enter a fingerprint. Effective status, findings and scores are derived in a stage of their own after evaluation, in every run. | Promoting a recipe from `advisory` to `enforced`, or an exemption expiring, must not download a single repository. |
| S5 | An active exemption turns a raw `pass` or `fail` into `exempt`; other raw statuses are left as they are. | SPEC §3.6 wants "exempt, but already passing" to be visible. An exemption says nothing about a recipe that could not be evaluated. |
| S6 | A selector is `attributes` — each given as a value or a list of accepted values, matching a list-valued attribute when it contains one of them — and `exclude`, a list of repository references `<provider>:<owner>/<name>` with globs. All given attributes must match. | One meaning for policies, exemptions, roll-ups and API filters. SPEC §4.2 shows the form without defining it. |
| S7 | For an exemption, M2 records the catalog version — the control repo's commit — in which it first appeared, and that commit's author. Looking up who approved the pull request is left out. | The server reads the control repo as an archive, without history. Approvers need the pull-request API and one more permission on the App. See §6. |
| S8 | A snapshot belongs to the calendar day of the run's clock in the schedule's time zone. A later run on the same day replaces it. A day without a completed run has no snapshot, and a chart shows the gap. | "Daily" needs a definition, and a failed night should be visible rather than interpolated. |
| S9 | Roll-up dimensions are `connection`, `organization` and `visibility`, plus the attribute names listed under `rollups.dimensions` in `lanterna-rubra.yml`. A repository with a list-valued attribute counts in each of its values. | "Any attribute" (SPEC §7.2) would snapshot every topic of every repository every day without anyone having asked. |
| S10 | For back-filling scores, snapshots and findings, results from before M2 are treated as `enforced` with default weights. | It is what S1 would have applied had it existed. |
| S11 | M2 builds the Findings and Exemptions views and the group page as well as the four views SPEC §10 lists. The fix funnel, campaign status and **Propose fix** wait for M3. | Their data is produced in M2 and has no other surface; the group page is the overview with a filter. |
| S12 | OIDC is optional. Without it the UI is entered with an API token. | The hour of Z14 should not be spent in an identity provider's console, and a trial has no need for one. |
| S13 | "OIDC" means the standard. GitHub's own sign-in is OAuth without identity tokens and would need an adapter of its own; it is not part of M2. | SPEC §8.9 lists GitHub among the providers. See §6. |
| S14 | There are two kinds of API token: those configured at deployment, as in M1, with every permission; and those created in the UI, with a chosen set of permissions and an expiry. | The first bootstraps an installation and its automation; the second is what SPEC §7.5 calls scoped tokens. |
| S15 | The score badge is off by default. Switched on, a badge is served without sign-in at an address that contains a key which cannot be guessed, one per repository. | A README is fetched by GitHub's image proxy, which cannot sign in; and a grade is information about a private repository. |
| S16 | A full run writes an `evaluation` record only for a result that changed, erred, or whose recipe logged something. A result it merely confirms gets its "last verified" time updated on `result_state`. | M1 R27: 700 MB per full run at the scale target, 9 GB with the default retention, for records that say only "still the same". |
| S17 | `blocked` does not lower a score (SPEC §11.2 Q2 stays as assumed), and it is not a configuration switch in M2. | The root cause is already counted once. |
| S18 | "Exemption expiring soon" is a report in M2 and becomes a notification in M4. | There is no channel to notify on yet. |
| S19 | `fix.mode` is validated and stored in M2 and has no effect. | Policies written in M2 must not have to be rewritten for M3. |

## 6. Needed from the project owner

| Item | Blocks |
|---|---|
| An organization with thousands of repositories to run against, if one can be had. The App exists and is installed on a small one. | CO1 |
| A tag, to try the release workflow | CO2 |
| A tenant of Microsoft Entra ID or Okta for testing sign-in, and a client registered in it | AUT1, V9, Z8 |
| Whether sign-in with GitHub is needed in M2 (S13). It is a separate piece of work, not a setting. | AUT1 |
| Whether approvers of exemptions must be recorded in M2 (S7). It adds the *Pull requests: read* permission to the App. | EXM3 |
| Confirmation of S1: that a control repo without policies is scored as "everything enforced" | POL7, Z12 |
| A name and a mark for the UI's header, if there is to be one beyond the project's name | UI1 |
| Which browsers must work. Assumed: the current versions of Chrome, Edge, Firefox and Safari. | UI9, V10 |
| Someone to do the timed walkthroughs | CO8, Z14 |
