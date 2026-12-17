# M2 — Policies, scoring and UI: tasks and completion conditions

> **Superseded.** Kept for history. The contract is the [specification](../SPEC.md); what is
> not built is in the [roadmap](../ROADMAP.md). Section numbers of "SPEC" in this document are
> those of the [first specification](SPEC.old.md).

| | |
|---|---|
| **Milestone** | M2 of [SPEC.md](SPEC.old.md) §10 |
| **Spec version** | Draft v0.4 |
| **Date** | 2026-12-16 |
| **Builds on** | [M1](m1-tasks.md) |
| **Status** | In progress: everything that can be built and measured without the owner, a Docker daemon or a large organization is built, tested and measured. Open: what needs a person, a container, a release, or was deferred (OIDC) — carried to [M3](m3-tasks.md), group CF. See §0 |

Task and condition IDs in this document do not collide with those of M0 and M1: exit conditions
are **Z**, decisions are **S**, task groups have their own prefixes, and validations continue
the numbering of V1–V7.

## 0. Status (2026-12-16)

The half of M2 that decides *what counts* is written: policies, exemptions, effective status,
findings, scores, daily snapshots, the ownership seam, and the API and `lr` output for all of
them, and the authorization seam every operation goes through. Of the half that people *look
at*, sign-in through GitHub, sessions, the web UI, managed API tokens and the score badge are
written. An installation from before M2 gets its history derived when it is upgraded, and the
whole has been measured at the scale target against the stand-in for GitHub
([the record](../validations/m2-scale.md)). Nothing of M2 has been released. Against GitHub itself it has run once, on the
owner's machine with a real App: a full run over two connections, 136 repositories in scope,
none failed, scored under the implicit policy, and every page of the web UI opened over the
result without an error. The owner signed in to it through GitHub.

A checked box below means what it meant in M1: built, and held by a test. The code passes
type-check, the formatter's check and 647 tests on the machine it was built on (macOS, arm64).
CI has run it as well: the same 647 tests on Linux, the browser tests among them
([V10](../validations/v10-browser-tests.md)), the executables, the image and the smoke tests. The
tests that carry the exit conditions:

| Condition | Held by |
|---|---|
| Z1, Z2 | `packages/server/test/governance.test.ts`: whole runs over the in-memory provider — a parameter change re-evaluates one recipe, a change of enforcement or weight evaluates nothing, a repository that stops matching loses its recipes and keeps their history; an exemption begins, is extended and expires without an evaluation; an invalid one fails the catalog build. |
| Z3, Z5, Z6 | `packages/server/test/estate.test.ts`: 65 generated repositories through thirty simulated nights, with a promotion on the tenth, a new recipe on the twentieth and an exemption that runs out in between. Every night, every stored pair, score, grade, group score, recipe compliance and finding is compared with a computation the test makes itself, sharing no code with the engine. Trends are then read through the API with the result tables taken away. |
| Z4 | `packages/server/test/parity-policies.test.ts`: `lr run --repo <url>` against the stand-in for GitHub, and the server, agree per repository on the recipes that apply, raw and effective status, enforcement, weight, deciding policy, exemption, score and grade. |
| Z9 | `governance.test.ts`: every operation is refused with `403` by a policy that denies everything, having asked for exactly its own permission and run no handler; a policy that denies one repository to one subject removes it from every list and makes every operation on it answer "not found", while another subject sees what it saw without any policy. |
| Z10 | `governance.test.ts`: owners are empty with the default resolver and appear in the API with a test resolver, with no evaluation caused. |
| Z7 | `packages/server/test/ui.test.ts`, in a real browser over an estate with nine days of history: every view, from the overview to the evidence of a failing recipe in two clicks, and every state a view can be in. `packages/ui/test`: every operation the UI names is in the OpenAPI document, and nothing in the UI reaches the network except through that list. |
| Z8, as changed by S13 | `packages/server/test/signin.test.ts`, against a stand-in that plays GitHub's side: the whole flow, who may sign in, session lifetimes, sign-out, the refusal of requests from other sites, and token sign-in. Live: the owner signed in through GitHub at a browser, against their own App, on a local server. |

**What is built and not what the task says, or not proven:**

| | |
|---|---|
| The estate of Z3 is 65 repositories | It has every grade, a capped one, unscored ones, both kinds of exemption. Correctness is held there; cost is measured apart, at the scale target, where nothing compares the figures with a second computation (Z11). |
| Who approved an exemption (S7) | The commit of the control repo that introduced it is recorded. Its author and reviewers are not; `approvedBy` is always null. |
| An exemption that matches no repository (EXM2) | Reported by the server, in every run: a warning in the log and a count in the run's health. `lr validate` cannot report it — it reads the control repo and knows no inventory. |
| One selector implementation (POL2, S6) | Policies, exemptions and `appliesTo` share one. The API's `attribute=` filter is SQL, because it selects in the database; `packages/server/test/selectors.test.ts` holds it to the one implementation over 32 filters. Roll-ups group by an attribute's values and select nothing. |
| The `resolve` stage after an interruption (RSV1) | Written to continue from a checkpoint like the other stages; no test interrupts it. |
| Daily figures count enforced findings | Open, opened, fixed, regressions, time to resolve and ages are of enforced findings. Advisory findings are recorded and listed, and counted nowhere per day. |
| History before M2 (FND4, SNP3, UPG2, Z12) | Derived by `migrate` from the log of changes: a finding for every stretch of failure, and a snapshot for every day since the first result. `packages/server/test/backfill.test.ts` holds that what is derived equals what runs on those days wrote, with the derivation interrupted after every second piece and resumed, and started three times at once. The limits are in the nature of the log and stated in [Upgrading](../upgrading.md): attributes, severities and scoring rules are today's, and a repository that left scope without being deleted is counted until the upgrade. The tests start from the state the migration leaves of an M1 database, built by the tests — no database written by the released 0.1.0 has been upgraded. |
| What a full run stores (CO6, S16) | Built. A recipe's health in the UI (UI4) is computed from evaluation records, so a full run no longer adds to it for results that did not change. |
| Sign-in against GitHub itself (AUT9, Z8) | Against github.com with the real App, without a browser: GitHub recognises the client, refuses a wrong secret and a wrong code the way the code expects, and the revocation endpoint authenticates as expected. A whole sign-in by a person was done once, by the owner, on a local server. Membership is decided from the directory the inventory last read, so someone who joined an organization since the last run is refused until the next one. |
| The UI's states (UI8) | All are shown in a browser test. Two of them — a suspended recipe, an in-scope repository without a score — are set up by writing to the database what the API would report, not reached through a run. |
| The UI for everyone (UI9) | Held by tests: one heading and one main landmark per page, a name for every control and picture, focus moving with the page, a keyboard path through the charts, no sideways overflow at 375 pixels, and a contrast of at least 4.5:1 for every piece of text in the light appearance on every page. The same contrast is held in the dark appearance on six pages. Not held by a test: any screen reader, and any browser engine but WebKit on macOS. |
| The UI at scale (UI10) | Lists of repositories, results, findings, exemptions and runs are paged. The recipes list, the groups table and a trend are asked for whole — a catalog, the values of the roll-up dimensions, up to 500 days. At the scale target the requests of the overview and of a repository page were timed during runs ([the record](../validations/m2-scale.md)); the measurement found the findings summary slow, and it was reshaped. No browser was pointed at an estate of that size. |
| A recipe's health (UI4) | From the most recent 200 evaluation records, not all of them. |
| A group that is an organization read through several connections (UI2) | Its figures are shown; its list of repositories is not. |
| What a policy hides (Z9, AUT5) | A repository denied to a subject is absent from every list and "not found" by id. It is still counted: in `/status`, in a recipe's results by status, in roll-ups and trends. An exemption that names it in `repos` still shows the name. "User" in the test is a token: no user exists until sign-in does. |
| The derivation is not set-based SQL (RSV4, V11) | It runs in the server's process, over the repositories whose inputs changed, and writes in batches — so that the rules exist once, in the code `lr` shares. Measured at the scale target: 8 seconds for everything, 0.4 on a quiet night. |
| Audit (Z13) | Held by tests in three places rather than one: changes of policies, exemptions and scoring attributed to the commit (`governance.test.ts`); sign-in, refused sign-in and sign-out attributed to the person (`signin.test.ts`); tokens made and revoked, and actions asked for, attributed to the person or the token (`tokens.test.ts`, `server.test.ts`). |
| The guides (GD) | [Policies, exemptions and scores](../policies.md) is written and its samples are executed by the documentation tests. The `bash` samples of the [API guide](../api.md) are not executed by anything. |

**Open, and why:** Z14 and CO8 are walkthroughs by a person who has not seen the project. CO3
and CO4 need a Docker daemon, which the machine this was built on does not have; CO5 is a
Linux mechanism that cannot be tried on it; UPG4 is written and waits for CO3 to be started.
CO2 waits for a release from a tag and CO9 is a setting of the repository — both the owner's.
CO7 needs the owner's word on the decisions of M1. UI9 is held by tests except for what only a
person with a screen reader can say. **Deferred out of M2 by the owner:** AUT1, UPG3, V9 and the OIDC halves of Z8 and GD3.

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

- [x] **Z1 — Policies decide what is evaluated.** For every repository, the recipes evaluated
      are exactly those its matching policies select, with the parameters of the entry that
      wins; a recipe no matching policy mentions is not evaluated there. Against the fake
      provider:
  - changing a recipe's `params` in a policy re-evaluates that recipe on the repositories the
    policy matches, and nothing else;
  - changing `enforcement` or `weight` evaluates **nothing** and changes scores;
  - a repository whose attributes change so that a policy stops matching loses those recipes
    at the next run; their history is kept.
- [x] **Z2 — Exemptions.** While an exemption is active the pair's effective status is `exempt`
      and its raw status keeps being evaluated and shown. An exemption that expires stops
      applying at the first run after its date, without any evaluation. One that exceeds the
      maximum duration, or lacks a reason, never reaches production: `lr validate` and the
      catalog build reject it.
- [x] **Z3 — The score is right.** For every repository of a generated estate, the stored score
      and grade equal those of an independent reference computation from the stored results:
      enforced and conclusive results only, weights by severity or by policy, the critical
      cap, and *unscored* for a repository with nothing that counts. Weights, grade bands and
      the cap follow `lanterna-rubra.yml`.
  - *Held for a generated estate of 65 repositories over thirty nights; not at the scale target (Z11).*
- [x] **Z4 — Local equals production, with policies.** For the same commit and catalog version,
      `lr run --repo <url>` and the server agree on which recipes apply, on raw and effective
      status of each, on enforcement, and on the score and grade. (Extends M1 Y8.)
  - *Against the stand-in for GitHub. Not live.*
- [x] **Z5 — Trends.** After every completed run there is a snapshot for every in-scope
      repository, every value of every roll-up dimension and every recipe. A trend over any
      period is answered from snapshots alone. Thirty simulated nights give thirty points; a
      policy promotion and a catalog change in between appear as annotations on the right day.
- [x] **Z6 — Findings.** Every failure of an applied recipe has one open finding from the run
      in which it began to the run in which it ended, with the reason it ended. A failure that
      returns is a regression. Mean time to resolve and the age distribution are derived from
      findings and match a reference computation.
- [x] **Z7 — The UI answers the questions it exists for.** A signed-in user gets from the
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
  - *Changed by S13: in M2 the way in is GitHub, verified against the stand-in and live against
    the owner's App; OIDC is deferred.*
  - *Live: the owner signed in through GitHub at a browser against their own App, on a local
    server, on 2026-12-16. Still open: the suite has not been through CI.*
- [x] **Z9 — The authorization seam is real.** Every API operation asks
      `AccessPolicy.can(subject, action, resource)` with a named permission and the repository,
      recipe or installation concerned. With a test policy that denies one repository to one
      user, that repository is absent from every list and answers "not found" everywhere,
      without a change outside the policy.
  - *Held by `governance.test.ts`, with tokens standing in for users until sign-in exists: one rule in a test policy, and the repository is gone from every list and answers "not found" on every operation, for that subject only. Counts and averages still include it (§0).*
- [x] **Z10 — The ownership seam is real.** Repositories carry owners in the API, supplied by
      an `OwnershipResolver`. With the default resolver every repository has none; with a test
      resolver owners appear, without a change to the schema or to any handler.
- [x] **Z11 — Scale.** At 10,000 repositories × 200 recipes, with 50 policies and 1,000
      exemptions, on a deployment recorded with the result: planning stays under the bound of
      M1 Y4; deriving effective statuses, findings, scores and snapshots for a whole run takes
      under 5 minutes; the overview and a repository page are answered in under 500 ms at the
      95th percentile while a full run is in progress. Storage per year of snapshots is
      measured and stated.
  - *[Measured](../validations/m2-scale.md) against the stand-in for GitHub, on one laptop that ran everything: planning 2.8 s at most; deriving and snapshotting a whole first run 9.1 s; during a full run the overview's requests 105 ms and a repository page's 22 ms at the 95th percentile; snapshots 1.3 GB a year. Not against a real organization of that size — there is none (§6).*
- [x] **Z12 — Upgrade.** A database of an M1 installation migrates in place. Its results and
      their history are intact, scores and snapshots exist for the days before the upgrade,
      and a control repo without a `policies/` directory is evaluated exactly as before.
  - *Held by `packages/server/test/upgrade.test.ts` and `backfill.test.ts`, from the state the
    migration leaves of an M1 database: no result and no history is lost, nothing is
    evaluated, every recipe is treated as enforced, and findings and daily snapshots exist
    from the first day on. The M1 state is built by the tests; a database written by the
    released 0.1.0 has not been upgraded (§0).*
- [x] **Z13 — Audit.** Every sign-in, token creation and revocation, operational action, and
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
    ([V6](../validations/v6-inventory-cost.md#what-a-github-app-showed)). Left: a large
    organization, and a way to point the conformance suite at a real one.*
- [ ] **CO2 — The packages are on npm.** The first version of the six published packages by
      hand, `npm trust` for each, then one release from a tag that publishes by itself
      ([CONTRIBUTING.md](../../CONTRIBUTING.md#releasing)). Closes M1 PRE3.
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
- [x] **CO6 — What a full run stores.** Decide and implement M1 R27: a full run confirms 1.9
      million results at the scale target and writes a row for each. See S16.
  - *Built as S16 says, held by `pipeline.test.ts`: a full run that finds everything as stored writes no evaluation record, moves every result's "last verified" time, and reports the count as `confirmed`; a result it finds otherwise is recorded.*
- [ ] **CO7 — The decisions of M1 are in the spec.** R1–R28 are confirmed or changed, and
      SPEC.md says what was built.
- [ ] **CO8 — The walkthroughs.** M0 X2 and M1 Y13 are done by a person and recorded; Z14
      replaces neither.
- [ ] **CO9 — CI is required.** The checks of the CI workflow are required on `main`.

### POL. Policies

- [x] **POL1 — The `Policy` kind.** `policies/**/*.yml` in the control repo, with the schema of
      SPEC §4.2: `metadata.name`, `metadata.priority`, `spec.selector`, `spec.recipes[]` with
      `id`, `enforcement`, `params`, `weight`, `fix.mode`. A JSON Schema is published next to
      the recipe schema.
- [x] **POL2 — Selectors.** One implementation, used by policies, exemptions, roll-ups and the
      API's filters (S6): attribute equality, membership for list-valued attributes, a list of
      accepted values, and `exclude` by repository reference with globs.
  - A selector is a pure function of what the inventory stores about a repository.
  - *One implementation for policies, exemptions and `appliesTo`. The API's filter is SQL, held to it by a test (§0).*
- [x] **POL3 — Validation.** `lr validate` and the catalog build report, all at once: unknown
      recipe ids; parameters that the recipe's schema rejects; two policies with the same
      name; two policies of equal priority that both mention a recipe (a tie has no winner); a
      recipe enabled while a recipe it depends on is switched `off` by the same policy.
- [x] **POL4 — Resolution.** For a repository: the matching policies in ascending priority; per
      recipe, the entry of the highest priority wins as a whole. The outcome is, per recipe:
      enforcement, parameters, weight, and the name of the policy that decided.
  - `enforcement: off` removes a recipe that a lower policy enabled.
  - Recipes that an applied recipe depends on are evaluated even if no policy mentions them
    (S2).
- [x] **POL5 — Policies in the catalog version.** Policies and exemptions are built into the
      catalog version with the recipes: immutable, identified by the control repo's commit,
      and what every stage of a run reads (S3).
- [x] **POL6 — The planner applies them.** Pairs are planned only where a policy applies the
      recipe; the resolved parameters enter the fingerprint, as they already do. Enforcement,
      weight and the deciding policy do not (S4).
  - A pair that is no longer applied is retired: its state is closed with a transition, kept
    in history, and absent from current results.
  - Resolution is computed once per distinct set of matching policies, not once per
    repository.
- [x] **POL7 — No policies at all.** A control repo without a `policies/` directory behaves as
      in M1, through an implicit policy (S1). `lr validate` says so. `lr init` writes an
      explicit `policies/baseline.yml`.

### EXM. Exemptions

- [x] **EXM1 — The `Exemption` kind.** `exemptions/**/*.yml`, one or several documents per file,
      with the schema of SPEC §4.3: `recipe`, `repos` (a list or a selector), `reason`,
      `ticket`, `expires`, `permanent`.
- [x] **EXM2 — Validation.** `reason` is mandatory; so is `expires` unless `permanent: true`.
      A duration beyond the maximum (default 180 days, configurable) is an error. An exemption
      that has already expired, names an unknown recipe or matches no repository is a warning.
  - *An exemption that matches no repository is a warning of every run, not of `lr validate`, which has no inventory (§0).*
- [x] **EXM3 — Sync.** The `exemption` table follows the catalog version: an identity that is
      stable across edits of reason and date, the catalog version in which it first appeared
      and the one in which it disappeared.
  - Who approved it is recorded as far as S7 allows.
  - *Who approved it: the introducing commit only; `approvedBy` is null (§0).*
- [x] **EXM4 — Reports.** Active, expiring within 14 days, expired, and permanent exemptions,
      each with age, reason, ticket, and whether the exempted recipe would pass today.
  - *Through `GET /exemptions`. The view is UI6.*

### RSV. Effective status

- [x] **RSV1 — A stage of its own.** After evaluation, a run derives, for every applied pair,
      its enforcement, weight and effective status from the raw status, the policies, the
      exemptions and the run's date. It needs no repository content and no provider call, and
      it runs in every run, also when nothing was evaluated (S4).
  - Idempotent and resumable like the other stages.
  - *Continuing after an interruption has no test of its own (§0).*
- [x] **RSV2 — `exempt`.** A conclusive raw status under an active exemption becomes `exempt`;
      `not_applicable`, `blocked` and `error` stay what they are (S5).
- [x] **RSV3 — Transitions.** A change of effective status that no evaluation caused — an
      exemption beginning or ending, a pair retired — is a transition like any other, naming
      its cause. M1 Y9 holds for effective status too: the status of a pair at any past moment
      can be reconstructed, with why.
- [x] **RSV4 — Cost.** The stage is set-based: it touches only pairs whose inputs changed since
      the last run, and meets the bound in Z11.
  - *It touches only repositories whose inputs changed, and meets the bound: 0.4 s where 1% changed, 8 s for everything. It is not set-based SQL (§0, V11).*

### FND. Findings

- [x] **FND1 — Lifecycle.** A `finding` opens when the effective status of an applied pair
      becomes `fail` and closes when it stops being `fail`, with the reason: fixed, exempted,
      no longer applicable, no longer applied, repository out of scope.
  - Enforced and advisory findings are both recorded, and distinguishable.
  - `error` and `blocked` do not close a finding: nothing is known to have been fixed.
- [x] **FND2 — Regressions.** A finding that opens on a pair whose last finding was fixed is
      flagged as a regression.
- [x] **FND3 — Metrics.** Mean time to resolve, regression count, age distribution of open
      findings, exemption count and age — per repository, per recipe and per roll-up value,
      derived from findings and stored with the daily snapshots.
  - *Per repository, recipe and roll-up value, for enforced findings (§0).*
- [x] **FND4 — Back-fill.** Findings for the time before M2 are derived from
      `result_transition` by the migration (S10).
  - *By `migrate`, after the schema is brought up to date (UPG2) — and by the `all` role at start-up.*

### SCR. Scoring

- [x] **SCR1 — Configuration.** A `scoring` section in `lanterna-rubra.yml`: weight per
      severity, grade bands, the critical cap. Defaults are those of SPEC §7.1.
- [x] **SCR2 — Repository score.** A pure function in `core`, from a repository's results to
      score, grade, and the counts by status that are shown next to them.
  - Only `enforced` results with an effective status of `pass` or `fail` take part.
  - No participating result: *unscored*, which is neither 0 nor 100.
  - The grade is taken from the unrounded score; the cap is applied last.
- [x] **SCR3 — Stored.** The current score of every repository is stored by the stage of RSV1
      and never computed while answering a request.
- [x] **SCR4 — The same function everywhere.** `lr run` prints the score it computes with the
      function of SCR2; the server stores what the same function returns. Z3 and Z4 rest on
      this.
- [x] **SCR5 — Roll-ups.** Group score — the mean of the scores of the group's scored
      repositories — repository count, unscored count and grade distribution, for every value
      of every roll-up dimension (S9).
- [x] **SCR6 — Recipe compliance.** Per recipe: passing ÷ (passing + failing) over the
      repositories where it is applied and applicable, with the counts of every status.

### SNP. Snapshots and trends

- [x] **SNP1 — Tables.** `repo_score_daily`, `rollup_daily`, `recipe_daily`, written by the
      closing stage of a run, one row per subject and day (S8).
- [x] **SNP2 — Annotations.** A catalog version that differs from its predecessor leaves
      annotations on the day it took effect: recipes added and removed, entries promoted or
      demoted, weights changed, exemptions begun and ended.
- [x] **SNP3 — Back-fill.** The migration computes snapshots for the days before M2 from
      `result_transition` (M1 R3, S10).
  - *For every day since the installation's first result, quiet days included. With today's attributes, severities and scoring rules, which is all there is to go by ([Upgrading](../upgrading.md)).*
- [x] **SNP4 — Movers.** The repositories whose score rose and fell most over a period, from
      snapshots.
- [x] **SNP5 — Size.** Storage after 30 simulated nights at the scale target is measured, and a
      year extrapolated and stated in the operations guide.
  - *3.5 MB a day at 10,000 repositories, 1.3 GB a year ([Storage](../operations.md#storage)). The thirty days are one day's snapshot written thirty-one times: the simulated nights fall on one calendar day.*

### OWN. Ownership

- [x] **OWN1 — `OwnershipResolver`.** An interface in `core` that answers "who owns this
      repository?" with zero or more owners, each a team or a person. The default returns none.
- [x] **OWN2 — Call sites.** Owners are resolved during inventory sync and stored with the
      repository; the API returns them. Nothing else depends on them yet.
- [x] **OWN3 — Proof.** A resolver that exists only in tests makes owners appear end to end
      (Z10).

### AUT. Sign-in and authorization

- [ ] **AUT1 — OIDC.** Authorization code flow with PKCE against any compliant provider,
      configured through the environment: issuer, client id, client secret (also from a
      file), redirect URL, scopes, and the claim that carries groups. Discovery, signature and
      nonce validation by the library chosen in V9.
  - *Deferred out of M2 by the owner (§6), with V9 and the OIDC half of Z8.*
- [x] **AUT9 — Sign-in through GitHub (S13).** The web application flow of the installation's
      own GitHub App, with PKCE and `state`; the user's token is used once, to ask who it is,
      and revoked. Who may sign in: members of the connected organizations and the logins named
      in `LR_SIGNIN_USERS`; a member's teams become the subject's groups.
  - *Held against a stand-in for GitHub. Live, see §0.* [Signing in](../sign-in.md).
- [x] **AUT2 — Sessions.** A server-side session per sign-in, stored in PostgreSQL, referred to
      by a cookie that scripts cannot read and other sites cannot send. An idle and an
      absolute lifetime. Sign-out. The identity token itself is not kept.
- [x] **AUT3 — Requests that change something** are refused unless they come from the UI's own
      origin.
- [x] **AUT4 — The subject.** What `AccessPolicy` is asked about: a user with subject, name,
      e-mail and groups, or a token with its name and permissions.
  - *A signed-in person is a user with subject, login, name, e-mail and groups; a managed token is a token with its id, name and the permissions it was made with. `groups` is always empty: nothing supplies them until OIDC (AUT1).*
- [x] **AUT5 — Permissions.** Every operation has a named permission (`results:read`,
      `scan:trigger`, `tokens:manage`, …) and names its resource. The list is part of the
      OpenAPI document. A test walks every operation and fails for one that does not ask.
  - Lists ask per item, so that a policy that hides one repository hides it everywhere (Z9).
  - *Counts and averages are not asked about per item: a hidden repository is still counted (§0).*
- [x] **AUT6 — Managed API tokens.** Created and revoked by a signed-in user, stored only as a
      hash, with a name, a set of permissions, an expiry and a last-used time. Shown once.
  - Tokens configured at deployment (`LR_API_TOKENS`) keep working (S14).
  - *`packages/server/test/tokens.test.ts`; and in a browser, `ui.test.ts`: made on its page, shown once, used, revoked after being asked twice. Nobody can give a token a permission they lack, and no managed token can manage tokens. A token lives a year at most.*
- [x] **AUT7 — Without an identity provider.** The UI accepts an API token as sign-in when
      OIDC is not configured (S12).
  - *Always, also where GitHub sign-in is configured.*
- [x] **AUT8 — Audit.** Sign-in, sign-out, token creation and revocation are in the audit log.

### HTTP. API additions

The UI is a client of this API and has no private endpoints (SPEC §7.5).

- [x] **HTTP1 — Policies and exemptions.** The policies of the active catalog version; for a
      repository, the policies that match it and what they resolve to; the exemption reports
      of EXM4.
- [x] **HTTP2 — Results, as applied.** Results carry raw and effective status, enforcement,
      weight, the deciding policy and the exemption, and can be filtered by each.
- [x] **HTTP3 — Scores and trends.** Current score of a repository; snapshots over a period for
      a repository, a roll-up value and a recipe; annotations; movers.
- [x] **HTTP4 — Roll-ups and attributes.** The dimensions, their values, and the repositories
      of a value ranked by score. The attribute names and values that exist, for filters.
  - *The repositories of a value, ranked: `GET /repositories?attribute=<name>:<value>&sort=score`.*
- [x] **HTTP5 — Findings.** Listed across the estate, filterable by severity, age, attribute,
      recipe, enforcement and state.
- [x] **HTTP6 — Session and tokens.** Who am I and what may I do; the token operations of AUT6.
- [x] **HTTP7 — CSV.** Every list is also available as CSV, through the same operation.
- [x] **HTTP8 — Score badge.** An SVG per repository, embeddable in a README (S15).
  - *`packages/server/test/badge.test.ts`: off by default, and then every address answers "not found"; an address cannot be derived from anything else the API returns; the picture carries a grade and a number and nothing a repository or a person wrote. Not tried: how GitHub's image proxy caches it.*
- [x] **HTTP9 — Contract.** The contract test of M1 Y10 covers every new operation.

### UI. Web UI

- [x] **UI1 — Skeleton.** A single-page application in SolidJS (S20), bundled by Bun, embedded in the
      server executable and served by the `api` role (V8). No separate front-end server, no
      request to any other host.
  - [The web UI](../ui.md). `bun run ui:demo` shows it over a made-up estate.
- [x] **UI2 — Organization overview.** Score and trend with annotations, grade distribution,
      top failing recipes, biggest movers, open findings by severity.
  - The same view scoped to one value of any roll-up dimension is the group page, with the
    ranked list of its repositories.
- [x] **UI3 — Repository.** Score, grade and history; every applied recipe with raw and
      effective status, enforcement, message, evidence and "since"; active exemptions; which
      policies apply; the **Rescan** action.
- [x] **UI4 — Recipe.** Description and documentation link; compliance rate and trend; failing
      repositories; health — error rate and duration — from the evaluation records.
- [x] **UI5 — Findings.** A filterable list across the estate.
- [x] **UI6 — Exemptions.** The reports of EXM4.
- [x] **UI7 — Runs.** History with stage timings, counts and errors; the run in progress.
- [x] **UI8 — Every state has a face.** Nothing evaluated yet, a run in progress, a failed run
      (the last good data, and a notice), an unscored repository, a suspended recipe, a list
      with no rows, a request that failed.
  - *Two of the states are set up in the test rather than reached (§0).*
- [ ] **UI9 — Usable by everyone.** Every view works with a keyboard alone and with a screen
      reader, meets WCAG 2.1 AA for contrast, follows the system's light or dark appearance,
      and is readable on a phone.
  - *In part: what the tests hold and what they do not is in §0. No one has used it with a screen reader.*
- [x] **UI10 — Fast at scale.** Lists are paged by the API's cursors. No view loads the estate.
      The size of the bundle is measured and held by a test.
- [x] **UI11 — Tested.** View logic by `bun test`; one browser test per view against a server
      with a generated estate (V10); the rule of Z7 that the UI calls only documented
      operations.

### LR. Command line

- [x] **LR1 — `lr run` applies policies.** With policies in the control repo, `lr run`
      evaluates what applies to the repository — its attributes come from the provider with
      `--repo <url>`, from `--attr` and `--context` locally — and prints enforcement, effective
      status, active exemptions, score and grade.
  - `--all-recipes` evaluates the whole catalog, as before.
  - The JSON output gains the same fields; its `schemaVersion` changes.
- [x] **LR2 — `lr validate`** covers POL3 and EXM2, for all files at once.
- [x] **LR3 — `lr init` and `lr policy new`.** A baseline policy in a new control repo; a
      command that writes a policy file to start from.
- [x] **LR4 — `lr server`** shows scores: `lr server results` prints what the repository page
      shows.

### UPG. Upgrade and deployment

- [x] **UPG1 — Migrations.** The tables of M2 — `exemption`, `finding`, the three daily tables,
      annotations, sessions, tokens — and the new columns of `result_state`, forward-only.
  - *`0002_governance`, `0003_sessions`, `0004_tokens`, `0005_badges` (a key per repository) and `0006_backfill` (where the derivation of history keeps its place).*
- [x] **UPG2 — Back-fill at upgrade.** FND4 and SNP3 run as part of `migrate`, are resumable,
      and report progress; at the scale target they finish in minutes.
  - *18 seconds for 34 days of history at the scale target; a year is three to four minutes by that rate, which is an extrapolation ([the record](../validations/m2-scale.md#deriving-the-history-at-upgrade-upg2)). Processes started together derive one after the other.*
- [ ] **UPG3 — Settings.** The environment variables of AUT1, with files for secrets, checked
      at start-up like the others. The redirect URL is derived from one public base URL.
- [ ] **UPG4 — Compose.** The Compose files carry the new settings; the `api` role is the only
      one that needs them.
  - *Written: the settings of sign-in and `LR_BADGES` are on the `api` service of `compose.roles.yml` and on the one service of `compose.yml`, and `migrate` runs before the others. Open with CO3: neither file has been started.*
- [x] **UPG5 — Scale script.** `bun run scale` generates policies and exemptions, measures the
      stage of RSV1 and the read paths of the UI, and records Z11.

### GD. Documentation

- [x] **GD1 — Policies and exemptions.** How a standard is rolled out: advisory first, then
      enforced; how resolution works, with worked examples; how to excuse a repository.
- [x] **GD2 — Scoring.** What enters the score and what does not, with the arithmetic of an
      example repository; how to change weights and bands.
- [ ] **GD3 — Signing in.** Setting up OIDC, with the exact steps for Microsoft Entra ID and
      for Okta; tokens for automation.
  - *In part: [Signing in](../sign-in.md) covers GitHub, sessions and tokens for automation. OIDC is deferred with AUT1.*
- [x] **GD4 — The UI,** by question: how are we doing, what is wrong with my repository, who
      still fails this recipe.
  - *[The web UI](../ui.md#finding-an-answer). Nothing executes it: the labels it names were checked against the pages by hand.*
- [x] **GD5 — Upgrading from M1.** What `migrate` does, how long it takes, what changes for a
      control repo without policies.
  - *[Upgrading](../upgrading.md).*
- [x] **GD6 — Reference and API.** The `Policy` and `Exemption` kinds, `scoring`, the new
      `lr` output and the new operations. Samples are executed by the documentation tests.
  - *The `bash` samples of the API guide are not executed (§0).*

### VAL. New technical validations

Written up under `docs/validations/` like V1–V7.

- [x] **V8 — A web UI inside the compiled executable.** Bundling SolidJS (S20) with Bun, embedding the
      result in `bun build --compile`, serving it with the right caching — on both Linux
      targets.
  - Outcome: the build step, the size it adds, and whether anything beyond Bun is needed.
  - *[Passed](../validations/v8-ui-in-executable.md): Bun and Solid's compiler as a plugin; about 150 KB on a 100 MB executable. The Linux executables are built on macOS and first run in CI.*
- [ ] **V9 — OIDC on Bun.** A library for discovery and token validation that runs on Bun
      without a Node-specific HTTP stack, against Microsoft Entra ID and Okta.
  - Outcome: the library, or the decision to write the flow on `fetch` with a JOSE library
    for signatures only.
- [x] **V10 — Browser tests.** Driving a real browser from `bun test` in CI, without a second
      test runner.
  - Outcome: the tool, and what a view's test costs in CI time.
  - *[`Bun.WebView`](../validations/v10-browser-tests.md): WebKit on macOS, Chrome in CI on Linux, where the whole suite with the browser tests takes about two and a half minutes.*
- [x] **V11 — Derivation at scale.** Deriving effective statuses, findings, scores and three
      kinds of snapshots for two million pairs in PostgreSQL, set-based.
  - Outcome: the statements and indexes RSV1 and SNP1 use, or a change to the plan before it
    is built on.
  - *[A change to the plan](../validations/m2-scale.md#v11-how-the-derivation-is-done), found sufficient after the fact: derived in the process, not in SQL.*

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
| S12 | OIDC is optional. Without it the UI is entered through GitHub (S13) where that is configured, and with an API token always. | The hour of Z14 should not be spent in an identity provider's console, and a trial has no need for one. |
| S13 | "OIDC" means the standard. GitHub's own sign-in is OAuth without identity tokens and needs an adapter of its own. **Changed by the owner on 2026-12-16: sign-in through GitHub is built in M2, and first** — with the GitHub App the installation already reads through, so that no second registration is needed. Who may sign in: the members of the connected organizations, as the nightly inventory already reads them, and logins named in the settings. OIDC (AUT1) is deferred. | The project's own installation lives on GitHub and has no other identity provider. SPEC §8.9 lists GitHub among the providers. |
| S20 | The web UI is written with SolidJS, not React (owner, 2026-12-16). | The owner's choice. V8 is about bundling it with Bun and embedding it in the executable. |
| S14 | There are two kinds of API token: those configured at deployment, as in M1, with every permission; and those created in the UI, with a chosen set of permissions and an expiry. | The first bootstraps an installation and its automation; the second is what SPEC §7.5 calls scoped tokens. |
| S15 | The score badge is off by default. Switched on, a badge is served without sign-in at an address that contains a key which cannot be guessed, one per repository. | A README is fetched by GitHub's image proxy, which cannot sign in; and a grade is information about a private repository. |
| S16 | A full run writes an `evaluation` record only for a result that changed, erred, or whose recipe logged something. A result it merely confirms gets its "last verified" time updated on `result_state`. | M1 R27: 700 MB per full run at the scale target, 9 GB with the default retention, for records that say only "still the same". |
| S17 | `blocked` does not lower a score (SPEC §11.2 Q2 stays as assumed), and it is not a configuration switch in M2. | The root cause is already counted once. |
| S18 | "Exemption expiring soon" is a report in M2 and becomes a notification in M4. | There is no channel to notify on yet. |
| S19 | `fix.mode` is validated and stored in M2 and has no effect. | Policies written in M2 must not have to be rewritten for M3. |

## 6. Needed from the project owner

Answered on 2026-12-16:

| Item | Answer | Effect |
|---|---|---|
| An organization with thousands of repositories to run against | There will be none. What exists is the owner's own: an organization and a personal account, 209 repositories. | CO1 is closed at that size. Nothing in M2 will be measured against a large real organization; Z11 is measured against the stand-in only, and says so. |
| A tag, to try the release workflow | Will come; not urgent. | CO2 stays open and blocks nothing. |
| A tenant of Microsoft Entra ID or Okta, and a client registered in it | Not at this stage. | AUT1, V9 and Z8's OIDC half are deferred out of M2. |
| Whether sign-in with GitHub is needed in M2 (S13) | Yes, now. The App has a callback URL and a client secret. | AUT2, AUT3, AUT7 and AUT8 are built with GitHub as the first way in (AUT9). |
| A UI framework | SolidJS (S20). | UI1, V8. |

Still open:

| Item | Blocks |
|---|---|
| Whether approvers of exemptions must be recorded in M2 (S7). It adds the *Pull requests: read* permission to the App. | EXM3 |
| Confirmation of S1: that a control repo without policies is scored as "everything enforced" | POL7, Z12 |
| A name and a mark for the UI's header, if there is to be one beyond the project's name | UI1 |
| Which browsers must work. Assumed: the current versions of Chrome, Edge, Firefox and Safari. | UI9, V10 |
| Someone to do the timed walkthroughs | CO8, Z14 |
