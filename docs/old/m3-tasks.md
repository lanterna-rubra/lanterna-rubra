# M3 — Remediation: tasks and completion conditions

> **Superseded.** Kept for history. The contract is the [specification](../SPEC.md); what is
> not built is in the [roadmap](../ROADMAP.md). Section numbers of "SPEC" in this document are
> those of the [first specification](SPEC.old.md).

| | |
|---|---|
| **Milestone** | M3 of [SPEC.md](SPEC.old.md) §10 |
| **Spec version** | Draft v0.4 |
| **Date** | 2026-12-17 |
| **Builds on** | [M2](m2-tasks.md) |
| **Status** | Built and tested. The first half is released as 0.2.0; the second — auto mode, campaigns, the figures, `lr preview` — is not released yet. Open: the rest of the live run (W12), a walkthrough of the guides by a newcomer (W17), and what M2 left with the owner. See §0 |

Task and condition IDs in this document do not collide with those of M0, M1 and M2: exit
conditions are **W**, decisions are **T**, task groups have their own prefixes, and validations
continue the numbering of V1–V11.

## 0. Status (2026-12-17)

M3 is written. A person, a policy or a campaign asks for the fix of a failing recipe; the
server generates the change in the sandbox, checks on its trusted side that the recipe and
everything it depends on pass with it, and has the `remediator` deliver it as one pull request
with one verified commit. Every run reads what became of its pull requests and follows it —
merged, declined, taken over by a person, no longer needed, to be updated in place, abandoned
— and then opens what `auto` and the campaigns ask for, in a fixed order, within the limits.
A recipe can be tried on the whole estate from a branch of the control repo without anything
being recorded. Nothing is written by an installation that does not say it may.

**Released:** the first half — one fix, asked for by a person, and followed afterwards — as
version 0.2.0: a tag, the six packages on npm (staged by the workflow, approved by the owner),
the executables and the image. **Not released:** everything else of this document — auto mode,
campaigns, the figures, `lr preview`, their pages in the web UI, the remediator in the Compose
file by roles.

A checked box below means what it meant in M1 and M2: built, and held by a test. The code
passes type-check, the formatter's check and 716 tests on the machine it was built on
(macOS, arm64), the command line's end-to-end script, and the build of the server's
executable. **CI has not run the second half**, and its two macOS jobs are switched off until
the next release.

**Open exit conditions:**

- **W12, live.** Against GitHub itself the first half ran once, with the real App, on the
  repository the owner named: a pull request opened by the engine with a verified commit,
  updated in place, and closed by the engine — and the write side of the conformance suite
  passed there too ([the record](../validations/v12-writing-to-github.md#the-engine-itself-live-m3-w12)).
  Not tried live: a pull request closed by a person, a person's commit on a branch, a night of
  auto mode, a campaign.
- **W17, documentation.** The guides are written (GU1–GU6) and their samples are held by the
  documentation tests. Nobody who had not seen the project has followed them (CF6).

**Measured:** W13, on one machine and against the fake provider
([the record](../validations/m3-scale.md)). With 2,000 pull requests open at 10,000 repositories
× 200 recipes, a night on which nothing happened to any of them spends 1.5 seconds and 23
requests on remediation; a paced run that opens the 50 of the default limit takes about three
minutes and makes 200 requests that create content, 56 in its busiest minute. GitHub's own
limits were not there to be met.

**Built otherwise than written below** — each for the owner to confirm or turn back:

| | Written | Built | Why |
|---|---|---|---|
| WR2 | What the provider grants is found out at every inventory sync. | The remediator asks, when it starts, at once for a connection nothing is known about, and every minute. | T2: only the remediator holds credentials that may be asked about writing. A grant is then also seen without waiting for a night. |
| WR7, W1, VW7 | Every fix operation on a read-only connection answers `409`, and the UI shows none of the controls. | **Show the change first** works on a read-only connection; everything that would write answers `409 read_only`. Where the controls would be, the UI says once that fixes need write access and why this installation has none. A campaign can be begun on a read-only installation; it waits and opens nothing. | Showing a change needs nothing but reading, and is what an installation wants to see before it turns writing on. |
| RCN7 | A deleted branch ends the attempt as abandoned. | As declined, with a cool-down. | V15: GitHub closes the pull request of a deleted branch as the person who deleted it. It is a person saying no. |
| FX1 | A fix job for one or more recipes. | One recipe per job. | Nothing asks for more until a pull request holds several recipes (T12). |
| FX5 | A recipe whose fix is rejected repeatedly within a run is not tried again in that run. | A run tries the fix of a recipe on three repositories before it asks for more; three rejections with none that held stop the recipe for that run. A candidate that waits for those three keeps its place in the order. The recipe's page counts the rejections; their reasons are on the fixes page. | So that a fix that does not hold costs three attempts, not the limit of a run — and what a run opens when nothing is rejected is still exactly what was said beforehand. |
| DLV2, VW2 | Moves in a commit and in a diff. | A move is a deletion and an addition. | A change set records paths and contents, not where content came from. |
| DLV5 | Labels where permissions allow. | Only labels the repository already has; none is created. | V14. A label nobody made is noise in every repository. |
| DLV4 | The footer names the installation. | Recipe, version, the hash of the change, and the number of the fix. | An installation has no name of its own yet. |
| DLV7 | The pace of requests that create content. | Also a setting of the deployment: `LR_WRITE_REQUESTS_PER_MINUTE` (60) and `LR_WRITE_REQUESTS_PER_HOUR` (400). | A GitHub Enterprise Server has limits of its own, and the scale measurement has to set its scene without waiting a day. |
| ATT4 | Pull requests merged and declined, per day. | Counted on the day the engine learned of them — the run after the person decided. | A day's snapshot is written by that day's run. A merge after it would otherwise be on no day at all. |
| ATT5 | Migration `0007`. | Two: `0007`, released with 0.2.0, and `0008` for campaigns, previews, and what the second half adds to fixes. | A migration that was released is never edited. |
| GRD1 | New pull requests per run. | Counted by the run that first asked for the fix. A pull request of an earlier night that tonight's run learns was merged, or generates again, takes nothing from tonight. | Found by a browser test: the second night of a campaign opened one where its rate was two. |
| GRD2 | The oldest finding first. | By the run that opened the finding, then by repository. | Findings a run opened together are equally old; their timestamps within the run are an accident of scheduling. |
| GRD3 | Who is a candidate. | Also not: a pair whose last fix was rejected and neither the repository's head nor the recipe changed since, and a pair whose pull request was merged and the recipe still fails. | The same fix on the same content gives the same rejection every night; a second pull request after a merged one that did nothing would do nothing either. A person may still ask. |
| CMP2 | A campaign is complete when no candidate is left. | When no failing repository it covers is left to open a pull request for and none is on its way. One whose pull request was declined is not waited for. | A campaign that waited out every cool-down would never end, and would ask again those who said no. |
| PRV1, V16 | A catalog version from a ref, beside the active one. | Stored as a catalog version marked as a preview's: left out of every list, never the active or the newest one, and its recipes are not added to the catalog's history. A preview without `--ref` is of the control repo as the server tracks it. | One way of building and storing a catalog; the mark is what keeps it apart. |
| PRV4 | How many of the failures the fix verifies on. | `--fixes <n>`, at most 50, on the first failures by repository. | Each is a fix job; a preview should cost about what running one recipe costs. |
| EP5 | A recipe gains its funnel and its campaigns. | An operation of its own, `GET /recipes/{id}/fixes`; and `GET /status` says whether remediation is paused or in dry-run mode. | A recipe's page asks for it only where the recipe has a fix and the caller may read fixes. |
| VW5 | The overview gains the fix funnel. | Six figures over the period shown, with the share of decided pull requests that were merged. No chart. | Six numbers are read faster as numbers. |
| T10 | A person who overrides a cool-down is asked twice. | The override is in the API and `lr server fix --override`, audited; the UI has no button for it. | Not built. |
| W13 | 2,000 open pull requests, and a night that opens the limit. | The 2,000 were opened by four campaigns of 500 within two minutes, through a remediator whose pace was lifted for it; the run that opens the limit is a campaign with a rate of 50. | A month of nights is not what is measured. A campaign's run and a night's remediation choose and deliver in the same way. |
| W7 | Thirty simulated nights. | The simulation lies in the past, and resumes a suspended recipe by calling the engine with the simulated time, not through the API. | The API stamps by the system clock; queues and leases must follow it too. Resuming through the API is held by a test of its own. |

**Not built, of what M3 says:** a button in the UI to override a cool-down (T10); one pull
request for several recipes (T12). **Not started:** the Compose files in a container — they
are checked for their shape only, as before (CF3).

This is what M3 started from:

| Exists | Where | What M3 does with it |
|---|---|---|
| A recipe's `fix`, change sets, and verification — a fix is returned only when the check and everything it depends on pass with the change set laid over the content | `packages/core` (`generateFix`), since M0 | Runs it on the server, in the sandbox, as a job. |
| `lr fix --dry-run` and `--apply`, on a checkout or on one remote repository | `packages/cli`, since M0 | The diff a server would deliver must equal it (W11). |
| `fix.mode` in a policy entry — `disabled`, `manual`, `auto` — validated, resolved by priority, stored, returned by the API | M2 (S19) | Starts to mean something. |
| Findings, with why each one closed | M2 | Gain "a fix was declined" and "fixed by a pull request of ours". |
| The provider interface, with `openPullRequest` declared and not implemented | `packages/core/src/provider.ts` | Replaced by the operations of group DLV. |
| Tokens for workers that are minted for one repository with `contents: read` only, whatever the App may do | `packages/provider-github`, since M1 | What keeps a worker unable to write once the App can (W9). |
| A queue of jobs, a run of resumable stages, a circuit breaker for recipes | M1 | A job kind, a stage and a second breaker are added. |
| A server that never writes to a repository, and an App with read permissions only (M1 R7) | everywhere | Stays the default (T1). |

Open from M2 and carried here: §3, group CF.

## 1. What M3 is

> *Deliverable:* Change sets, fix verification, PR delivery and reconciliation, guardrails,
> manual fixes, campaigns, auto mode, `lr preview`.
> *Proves:* closing the loop from detection to fix.

M2 ends with a server that can say what is wrong, where, and since when. M3 ends when it can
also do something about it, and be trusted to: a person presses **Propose fix** on a failing
recipe and gets a pull request that provably fixes it; a platform team rolls a fix out to four
hundred repositories at twenty a night and watches how many were merged; a recipe set to `auto`
opens its pull requests by itself, within limits nobody has to remember — and the installation
never opens a pull request that does not fix what it claims to, never opens two for the same
thing, never argues with a person who closed one, and can be stopped with one switch.

Change sets and fix verification were moved to M0 (M0 P8) and exist. What M3 builds is
everything between a verified change set and a merged pull request.

### In scope

- What M2 left open (§3, group CF).
- Write access as something an installation opts into, per connection, and the `remediator`
  role that alone holds it.
- Generating and verifying a fix on the server: a job like a scan job, in the same sandbox.
- Delivering a verified change set to GitHub: a branch, commits made as the App, a pull request
  that follows the conventions of SPEC §6.3.
- The record of every fix from request to outcome, and reconciling it with what happened to
  the pull request.
- Every guardrail of SPEC §6.4, the kill switch and dry-run mode.
- The three fix modes taking effect; **Propose fix**; campaigns; auto mode as a stage of the
  nightly run.
- `fixed_by_lanterna_rubra`: findings that a pull request of ours closed, and the figures that
  follow — the funnel, merge rate, time to merge.
- `lr preview`.
- The API, the `lr server` commands and the web UI for all of the above.

### Out of scope (and where it lands)

| Not in M3 | Where |
|---|---|
| Merging, approving or auto-merging a pull request; pushing to a default branch | Never. The engine proposes; people and the provider's own rules merge. |
| Changing a repository's settings — branch protection, visibility — as a fix (SPEC §11.2 Q6) | Roadmap |
| One pull request per repository for several recipes (`groupBy: repository`, SPEC §6.3) | Roadmap — see T12 |
| Opening an issue for a failure that has no fix (SPEC §11.2 Q4) | Roadmap |
| Notifications: "a fix PR has been open for N days", the alert when the breaker trips | M4. In M3 both are shown in the UI and in a run's health. |
| Azure DevOps | M4. The provider operations are written against the interface; only GitHub implements them. |
| Learning of a merge or a close the moment it happens, through webhooks | Roadmap. M3 asks, in every run and on demand (T9). |
| Evaluating a pull request before it is merged, as a status check | Roadmap |

## 2. Milestone exit conditions

M3 is complete when **all** of the following hold. "Fake provider" is the in-repository
stand-in for the GitHub API, which M3 extends with everything a pull request needs; "live"
means github.com, on a repository the owner names for the purpose (§6).

- [x] **W1 — Nothing is written unless asked.** An installation upgraded from M2 with no change
      to its configuration makes **no** request to the provider that can change anything — in
      whole runs, counted by the fake provider — and every fix operation answers that the
      connection is read-only. The same holds for a connection declared read-write whose App
      lacks the permissions.
- [x] **W2 — From a failing recipe to a merged pull request.** Against the fake provider:
      **Propose fix** on a finding produces one pull request, on the branch
      `lanterna-rubra/<recipe-id>`, based on the commit the fix was verified on, with the title,
      body, footer and labels of SPEC §6.3. When it is merged, the next run finds the recipe
      passing, closes the finding as fixed by that pull request, and records how long it took.
- [x] **W3 — Never a pull request that does not fix.** A fix that throws, produces an empty or
      invalid change set, touches a path outside the repository, exceeds the size limits, or
      does not make its check and the checks it depends on pass, results in **no write request
      at all**. Each is recorded against the recipe with its reason.
- [x] **W4 — Exactly one.** For a (repository, recipe) pair there is at most one open pull
      request and one branch, whatever happens: the same fix asked for twice, two requests at
      once, two `remediator` processes, and a crash after each single request of a delivery —
      injected one by one — followed by a restart. Delivering a change set that is already
      delivered makes no write request.
- [x] **W5 — The engine follows what happened.** Each of these, against the fake provider, ends
      in the state SPEC §6.4 and §6.5 say, held by a test of its own:
  - merged; merged, and the recipe still fails afterwards;
  - closed by a person without merging: the finding is marked declined, and no pull request is
    opened for the pair until the cool-down ends — then one is;
  - commits by a person on the branch: the engine never overwrites them, whatever changes;
  - the finding is resolved another way — fixed by hand, exempted, the recipe no longer
    applied, removed or its fix mode set to `disabled`: the pull request is closed with a
    comment that says why;
  - the fix changes — a new version of the recipe, new parameters — or the pull request can no
    longer be merged: it is updated in place;
  - the branch is deleted; the repository is archived, deleted, renamed, or leaves the scope.
- [x] **W6 — The guardrails hold when pressed.** With more candidates than every limit allows:
      a run opens exactly as many pull requests as the limits of SPEC §6.4 allow — per
      repository, per recipe, per run — in an order that is the same every time, and the
      following runs open the rest. The kill switch stops every write request at once, also
      for work already under way. In dry-run mode fixes are generated, verified and stored for
      inspection, and no write request is made. A recipe whose pull requests are declined
      beyond the threshold stops opening them by itself, and no other recipe is affected.
- [x] **W7 — Thirty nights of auto mode.** A generated estate through thirty simulated nights,
      with recipes in `auto`, a campaign, and simulated people who merge, decline, push to a
      branch and fix by hand. Every night, the state of every fix, every limit and every figure
      of the funnel is compared with a computation the test makes itself, sharing no code with
      the engine — as M2 Z3 does for scores.
- [x] **W8 — Campaigns.** A campaign over a recipe and a selector opens pull requests at its
      rate until every failing repository it covers has one or has decided otherwise; it can
      be paused, resumed and cancelled; and its figures — opened, merged, declined, open,
      remaining, rejected — are what an independent count gives.
- [x] **W9 — Only the remediator can write.** The hostile-recipe suite, extended to fixes: a
      fix cannot write outside the repository, plant a link, exhaust memory or disk with a
      change set, or reach a credential. No worker and no sandbox ever holds a token that can
      write — every write request the fake receives carries a token minted by the
      `remediator`, for that one repository. A change set that touches a workflow file is
      refused unless the connection allows it (T6).
- [x] **W10 — `lr preview` records nothing.** A recipe on a branch of the control repo is
      evaluated across the estate and the split is reported — pass, fail, not applicable,
      error, and which repositories would newly fail. Afterwards every stored result,
      transition, finding, score and snapshot is what it was before, row for row.
- [x] **W11 — The same fix everywhere.** For the same repository and catalog, the diff of the
      pull request the server opens equals the diff `lr fix --dry-run` prints.
- [ ] **W12 — Live.** On github.com, with a real App, on the repository named in §6: a pull
      request is opened, its commit is shown as verified and made by the App, it is updated in
      place, closed by the engine and closed by a person — and each is reconciled as in W5.
      The write side of the fake provider is held to the same conformance suite as the real
      one.
- [x] **W13 — Scale.** At 10,000 repositories × 200 recipes with 2,000 open pull requests, on a
      deployment recorded with the result: a night on which nothing happened to any of them
      spends under 2 minutes and a stated number of provider requests on remediation; a
      night that opens the limit of new pull requests stays within the provider's limits for
      requests that create content (V13). Measured against the fake provider, and said so.
- [x] **W14 — The API and the UI.** Every new operation has a named permission and a contract
      test, like every other (M2 Z9). In a browser: proposing a fix, reading its diff, starting
      and pausing a campaign, pausing everything. On a read-only installation none of these
      controls exist, and the operations refuse.
- [x] **W15 — Audit.** Every fix asked for, every campaign begun, paused, resumed or cancelled,
      every use of the kill switch and every override of a cool-down is in the audit log,
      attributed to a person, a token, a policy or a campaign.
- [x] **W16 — Upgrade.** A database of an M2 installation migrates in place. Policies that say
      `fix.mode: auto` since M2 open nothing until the connection is made read-write — and the
      guide says, before that step, what they will then open.
- [ ] **W17 — Documentation.** A platform engineer can go from a read-only installation to a
      first merged fix, and to a first campaign, by following the guides (group GU).

## 3. Tasks

### CF. Carried over from M2

What M2 left open, with the reason each is open ([M2 tasks](m2-tasks.md), §0). None of them
blocks M3 from starting; CF3 and CF4 decide the defaults M3 ships with.

- [ ] **CF1 — A release from a tag.** One release that publishes the six packages, the
      executables and the image by itself; then the example control repo on a server. Closes
      M2 CO2 and M1 PRE3.
  - 0.2.0 was released from a tag: the workflow built the executables and the image and
    staged the six packages, which the owner approved; installing from npm and running the
    image were checked afterwards. Open: the example control repo on a server.
- [ ] **CF2 — CI is required on `main`.** Closes M2 CO9.
- [ ] **CF3 — A Compose deployment, started.** Both Compose files, from the published image,
      following the installation guide — now including the `remediator`. Closes M2 CO3 and
      UPG4, and M1 SRV5.
- [ ] **CF4 — The sandbox from inside a container,** and a recipe that cannot start copies of
      itself on Linux. Closes M2 CO4 and CO5 (V1). A fix runs in the same sandbox as a check:
      nothing new is asked of it.
- [ ] **CF5 — The decisions of M1 and M2 are in the spec.** R1–R28 and S1–S20 confirmed or
      changed by the owner, and SPEC.md says what was built. Closes M2 CO7.
- [ ] **CF6 — The walkthroughs,** by a person who has not seen the project: M0 X2, M1 Y13,
      M2 Z14 — and W17. Closes M2 CO8.
- [ ] **CF7 — The UI with a screen reader.** Closes M2 UI9.
- [ ] **CF8 — OIDC.** Deferred by the owner in M2 (AUT1, UPG3, V9, half of Z8 and GD3), and
      deferred still: listed so that it is not lost.

### WR. Write access

- [x] **WR1 — A connection is read-only unless it says otherwise.** `mode: read-write` on a
      connection in `lanterna-rubra.yml`; the default is `read-only` (T1). The mode in effect
      is the lesser of what is declared and what the provider grants.
- [x] **WR2 — What the provider grants is found out,** at every inventory sync: the
      permissions of the App's installation. A connection declared read-write without them is
      treated as read-only, and `/status`, the UI and the log say which permission is missing.
- [x] **WR3 — The `remediator` role.** One active instance, chosen by a database lock as the
      scheduler is; part of `all`. It makes every request that concerns a pull request,
      reading included (T2). It talks to the other roles through the database only.
- [x] **WR4 — Write tokens.** Minted by the remediator, for one repository, with the
      permissions one delivery needs, used for that delivery and dropped. Never stored, never
      logged, never given to another process. The token broker of the scheduler keeps minting
      read-only tokens and cannot be asked for another kind.
- [x] **WR5 — A second App for writing, optionally.** `LR_GITHUB_WRITE_APP_ID` and its key,
      read by the remediator alone: an installation that wants the write key on one machine
      and nowhere else can have that. Without them the one App serves both (T3).
- [x] **WR6 — A token in place of an App stays read-only** (`LR_GITHUB_TOKEN`, T4).
- [x] **WR7 — Read-only is refused the same way everywhere.** Every fix operation on a
      read-only connection answers `409` with a code of its own; the UI shows no control for
      it; a run's remediation stage does nothing and says so.

### FX. Generating a fix on the server

- [x] **FX1 — The fix job.** A job kind beside the scan job: for one repository and one or
      more recipes, at the current head of the default branch — download the content, run the
      check with what it depends on, and only if it still fails run `fix` and verify
      (SPEC §6.2). It is the code `lr fix` runs (W11). Its outcome is one of: verified, not
      failing any more, no fix, rejected with a reason.
- [x] **FX2 — The change set is stored,** by the worker's trusted half, with a hash of its net
      effect — paths and contents, independent of the commit it was made on. Stored content is
      kept while the fix is under way and for a stated time after; the hash for good.
- [x] **FX3 — Limits.** Files and bytes per change set (`remediation.maxFiles`,
      `remediation.maxChangeSetMb`), enforced where the sandbox's output is received. Beyond
      them the fix is rejected.
- [x] **FX4 — What a fix may not touch.** `remediation.forbiddenPaths`, globs; and workflow
      files unless the connection allows them (T6). A change set that touches one is rejected
      before anything is delivered, with the path named.
- [x] **FX5 — A fix that is rejected counts against the recipe.** Recorded with its reason and
      shown on the recipe's page. A recipe whose fix is rejected repeatedly within a run is
      not tried again in that run — the mechanism of M1's circuit breaker, for fixes.
- [x] **FX6 — Declarative fixes** (`createFile`, `deleteFile`, `setJsonPath`, `setYamlPath` and
      the rest of SPEC §3.2) and templates from the control repo work in a fix job as they do
      in `lr fix`: the catalog version carries the templates.

### DLV. Delivery to the provider

- [x] **DLV1 — The interface.** `openPullRequest(request: unknown)` is replaced by what
      delivery and reconciliation need, each a single request or a small fixed number of them:
      read a branch; create or move a branch to a new commit made of a change set on a given
      base; find, open, update and close a pull request; comment; label; read the state of
      many pull requests at once. `capabilities` says what a provider supports.
- [x] **DLV2 — A commit made of a change set,** on GitHub: writes, deletions and moves in one
      commit, on top of the exact commit the fix was verified on (T7), made as the App so that
      GitHub shows it as verified — by the API that V12 finds does this.
- [x] **DLV3 — Delivery is a sequence of steps that can each be repeated.** Branch, commit,
      pull request, labels: each step first looks at what is there. The branch is recognised
      by its name, the commit by the hash of the change set in its message, the pull request by
      its branch and footer. Held by W4.
- [x] **DLV4 — The pull request,** as SPEC §6.3: the branch `lanterna-rubra/<recipe-id>`; the
      title from the recipe, behind `remediation.titlePrefix`; a body that says what is wrong
      (the message and evidence of the result), why the standard exists (`description`,
      `docsUrl`), what the pull request changes, and how to ask for an exemption
      (`remediation.exemptionHelp`, text of the installation's own); a footer that a machine
      can read — recipe, version, change-set hash, the installation.
  - Everything in the body that a recipe or a repository supplied is escaped for where it
    stands. A body is bounded in length; evidence is cut, and says so.
- [x] **DLV5 — Labels:** `lanterna-rubra` and the recipe's category, where the permissions of
      the App allow labelling (V14); otherwise none, and it is not an error.
- [x] **DLV6 — Failures.** A request the provider refuses for good — a ruleset that forbids
      the branch, a repository that became read-only — ends the attempt with the provider's
      reason and is not retried until something changes. A transient one is retried with the
      back-off the read side uses. Neither leaves half a delivery that the next attempt does
      not complete or remove.
- [x] **DLV7 — Pace.** Requests that create content are paced per connection, under the limit
      V13 finds, apart from the pace of reading.
- [x] **DLV8 — The fake provider** serves all of it: branches, commits, pull requests, labels,
      comments, the permissions of a token, and what people do — merge, close, push, delete a
      branch — as calls a test makes. It counts write requests by kind and by the token that
      made them.
- [x] **DLV9 — Conformance.** The suite that holds the fake to GitHub's behaviour gains the
      write side, and can be pointed at a real repository (W12).

### ATT. The record of a fix

- [x] **ATT1 — `fix_attempt`.** One row per fix asked for: the pair, the finding, who or what
      asked (a person, a token, a policy in `auto`, a campaign), the commit it was verified
      on, the change-set hash, the branch, the pull request's number and address, the last
      commit the engine pushed, the state, the reason for the state, and the times of each
      step. Never deleted.
- [x] **ATT2 — States.** Requested, generating, verified, delivering, open — and the ends:
      merged, declined, closed as obsolete, rejected, not needed, failed, abandoned, and
      verified-and-not-delivered in dry-run mode. Every change of state is one transaction
      that names its cause; a state is never inferred from a pull request alone.
- [x] **ATT3 — Findings know their fixes.** A finding carries its open attempt, "declined
      until" while a cool-down runs, and — when it closes as fixed after a pull request of
      ours was merged — that this is what fixed it (`fixed_by_lanterna_rubra`, SPEC §6.5).
- [x] **ATT4 — The figures.** Per recipe, per roll-up value and for everything, in the daily
      snapshots: pull requests opened, merged, declined and open; merge rate; time to merge;
      findings fixed by a pull request of ours against findings fixed otherwise.
- [x] **ATT5 — Migration** `0007`, forward-only, for ATT1, the new columns of `finding`,
      campaigns (CMP1), previews (PRV3) and the switches (GRD7).

### RCN. Reconciliation

- [x] **RCN1 — Asking.** The state of every open pull request of ours is read in every run and
      when a repository is rescanned: open, merged or closed; by whom; the head of its branch;
      whether it can be merged. In batches, at a cost that W13 states.
- [x] **RCN2 — Merged.** The attempt ends as merged. The repository's head has moved, so the
      run evaluates it anyway; when the finding closes, it is attributed (ATT3). Merged, and
      the recipe still fails: the finding stays open, the attempt is counted as merged
      without effect, and a new fix may be proposed.
- [x] **RCN3 — Declined.** Closed without merging, by anyone but the engine: the attempt ends
      as declined and the finding is marked for `remediation.declineCooldownDays` (default
      30). Neither `auto` nor a campaign opens another before then. A person may (T10).
- [x] **RCN4 — A person's commits.** When the head of the branch is not the commit the engine
      last pushed, the branch is a person's from then on: never moved, never deleted by the
      engine. The pull request stays; if the finding is resolved otherwise it is commented on
      and left open.
- [x] **RCN5 — Obsolete.** The pair no longer fails, is exempt, is no longer applied, or its
      fix mode is `disabled`: the pull request is closed with a comment that says which, and
      the branch — if it is still the engine's own — is deleted.
- [x] **RCN6 — Update in place.** When the fix that would be generated now differs from the
      one delivered — the recipe's version or parameters changed — or the provider reports
      that the pull request cannot be merged, the fix is generated again on the current head
      and the branch moved to it. A base that moved without either is left alone (T8).
- [x] **RCN7 — Gone.** The branch was deleted, or the repository was archived, deleted or left
      the scope: the attempt ends as abandoned, and nothing is written.

### GRD. Guardrails

All of them in a `remediation` section of `lanterna-rubra.yml`, with the defaults of SPEC §6.4,
validated by `lr validate`.

- [x] **GRD1 — Limits:** open pull requests of ours per repository (3); new pull requests per
      run (50); new pull requests per run for one recipe (20). An update of an existing pull
      request is not a new one.
- [x] **GRD2 — Order.** When there are more candidates than a limit allows, they are taken by
      severity, then enforced before advisory, then the oldest finding first, then by
      repository — the same order every time, so that what a run will do can be said before
      it does it.
- [x] **GRD3 — Who is a candidate.** A pair whose effective status is `fail`, whose recipe has
      a fix, whose fix mode allows it, on a read-write connection, with no open attempt, not
      in a cool-down, not suspended. Never `exempt`, `blocked` or `error`.
- [x] **GRD4 — The breaker for auto mode.** When more than `remediation.declineThreshold`
      (30%) of a recipe's decided pull requests of the last 30 days were declined — and at
      least ten were decided — `auto` is suspended for that recipe. A run's health and the UI
      say so; an operator resumes it, and a new version of the recipe resumes it by itself.
- [x] **GRD5 — The kill switch.** `remediation.paused: true` in the control repo, and a switch
      in the server that an operator sets through the API, the UI or `lr server` — either one
      stops every write request. Work under way stops before its next request; nothing is
      left half-delivered that the first run after the pause does not complete.
- [x] **GRD6 — Dry-run mode.** `remediation.dryRun: true`: candidates are chosen, fixes
      generated and verified, the diffs stored and shown — and nothing delivered. It is what a
      first week with write access should look like, and the guide says so.
- [x] **GRD7 — The switches are state, and audited.** The operator's pause, a suspended
      recipe, a resumed one: who, when, why.

### MOD. Fix modes: manual, campaigns, auto

- [x] **MOD1 — `disabled`, `manual`, `auto`** as policies resolve them (M2 S19). The implicit
      policy of a control repo without policies gives every recipe `manual`.
- [x] **MOD2 — Propose fix.** One finding, on demand: a fix job, then delivery, as a run of
      its own kind that a person can follow. Subject to the limit per repository and to the
      switches; not to the limits per run. The answer says at once when it cannot be done —
      read-only, no fix, disabled, a pull request is already open, declined until a date.
- [x] **MOD3 — Show the change first.** The same, stopping at the verified change set: the
      diff, for one finding, with nothing delivered.
- [x] **CMP1 — A campaign** is a recipe, an optional selector — the selector of policies
      (M2 POL2) — and a rate: new pull requests per run. Begun, paused, resumed and cancelled
      by an operator; stored in the database, not in the control repo (T11).
- [x] **CMP2 — What a campaign does.** In every run, and at once when it begins, it opens up
      to its rate of pull requests for candidates it covers, within GRD1. It is complete when
      no candidate is left. Cancelling it opens nothing more and closes nothing.
- [x] **CMP3 — Progress:** covered, opened, merged, declined, open, rejected, remaining — and
      the same per day.
- [x] **AUTO1 — The `remediate` stage** of a run, after statuses are derived: reconcile
      (RCN), close what is obsolete, choose candidates — `auto` pairs and campaigns — under
      the guardrails, generate, deliver. Resumable like every stage; its counts are in the
      run's health.
- [x] **AUTO2 — A run does not wait for people.** The stage ends when what it started is
      delivered or has failed; pull requests stay open across runs.

### PRV. `lr preview`

- [x] **PRV1 — A catalog from a ref.** The server builds a catalog version from a branch or a
      commit of the control repo, beside the active one, and does not activate it (T13).
- [x] **PRV2 — A preview run.** One recipe of that catalog, with what it depends on, on every
      repository its policies — those of the ref — apply it to; or on a sample
      (`--sample <n>`), or a selector. It downloads as a run of one recipe does and costs the
      same.
- [x] **PRV3 — Nothing is recorded** where results live. The outcomes are stored with the
      preview alone, kept for `retention.previewDays` (default 7), and never read by a score,
      a finding or a snapshot (W10).
- [x] **PRV4 — The report:** the split by status; the repositories that would newly fail,
      against what is stored now; those that would newly pass; and, for a recipe with a fix,
      on request, how many of the failures its fix verifies on.
- [x] **PRV5 — `lr preview --recipe <id> [--ref <branch>]`** starts it, follows it, prints
      the report, and gives it as JSON.

### EP. API

- [x] **EP1 — Fixes.** List and read attempts, with filters by state, recipe, repository,
      campaign and age; the diff of one; propose a fix for a finding; show the change first.
- [x] **EP2 — Campaigns.** List, read with progress, begin, pause, resume, cancel.
- [x] **EP3 — Control.** The state of remediation — per connection the mode in effect and
      why, the switches, the limits and what is used of them, suspended recipes; pause and
      resume; resume a recipe.
- [x] **EP4 — Previews.** Begin, read, list.
- [x] **EP5 — Existing operations gain what they need:** a finding its fix and whether one can
      be proposed; a recipe whether it has a fix, its funnel and its campaigns; a repository
      its open pull requests; a run the remediation in its health; roll-ups and trends the
      figures of ATT4. Findings can be filtered by "a fix is available" and "declined".
- [x] **EP6 — Permissions.** `fixes:read` — a diff is content of a repository — `fix:propose`,
      `campaigns:manage`, `remediation:control`, `preview:run`. Each asked of `AccessPolicy`
      with its resource; proposing a fix asks about the repository.
- [x] **EP7 — Contract and audit** tests cover every new operation (M2 HTTP9, Z13).

### VW. Web UI

- [x] **VW1 — A repository.** On a failing recipe that can be fixed: **Propose fix** and
      **Show the change first**; the state of a fix under way; the open pull requests of
      ours; why a fix cannot be proposed when it cannot.
- [x] **VW2 — A diff,** readable: files added, changed, removed and moved.
- [x] **VW3 — A recipe.** Its funnel; its campaigns with their progress; **Start a
      campaign** — with how many repositories it covers shown before it begins; whether its
      auto mode is suspended, and **Resume**.
- [x] **VW4 — Fixes.** Every attempt, by state, recipe, repository and age — including pull
      requests that have been open longest.
- [x] **VW5 — The overview** gains the fix funnel and what share of fixed findings a pull
      request of ours fixed.
- [x] **VW6 — Remediation.** One page for its state: the mode of each connection, the limits
      and their use, the switches. **Pause everything** asks twice. A line above every page
      while remediation is paused or in dry-run mode.
- [x] **VW7 — Read-only installations** show none of the controls, and say once, where the
      controls would be, that fixes need write access.
- [x] **VW8 — Browser tests** for all of it, with the contrast and keyboard checks every view
      has (M2 UI9, UI11).

### CMD. Command line

- [x] **CMD1 — `lr server fix`:** propose, show the change, list, read.
- [x] **CMD2 — `lr server campaign`:** start, list, show, pause, resume, cancel.
- [x] **CMD3 — `lr server remediation`:** status, pause, resume.
- [x] **CMD4 — `lr validate`** knows the `remediation` section and warns about a policy that
      sets `auto` for a recipe without a fix.
- [x] **CMD5 — `lr preview`** (PRV5).

### DEP. Deployment and upgrade

- [x] **DEP1 — The role** in the executable, the image and both Compose files; `all` includes
      it. An installation without a `remediator` running is read-only, and says so.
- [x] **DEP2 — Settings:** those of WR5, checked at start-up like the others, with files for
      secrets.
- [x] **DEP3 — The scale script** generates recipes with fixes and simulated people, and
      measures W13.
- [x] **DEP4 — Upgrade from M2:** the migration, and the test that an upgraded installation
      writes nothing (W1, W16).

### GU. Documentation

- [x] **GU1 — Turning fixes on.** The permissions to add to the App and what approving them
      involves; read-write on a connection; dry-run first, what to look at, then the switch.
      What `auto` in policies written since M2 will do the moment writing is on.
- [x] **GU2 — Fixes for recipe authors.** What makes a fix that the engine will deliver;
      what gets one rejected; how its pull request reads; testing it.
- [x] **GU3 — Rolling a standard out:** `lr preview`, advisory, a campaign, enforced —
      the sequence of SPEC §4.2, now whole.
- [x] **GU4 — Operations:** the guardrails and their defaults, the kill switch, what a
      declined pull request means, reading the remediation of a run, the breaker.
- [x] **GU5 — What the engine will never do** with write access, stated in one place: merge,
      approve, push to a default branch, overwrite a person's commits, open a second pull
      request for the same thing.
- [x] **GU6 — Reference and API** for everything new; samples executed by the documentation
      tests.

### VAL. New technical validations

- [x] **V12 — A commit made as the App.** Which API produces a commit that GitHub shows as
      verified and made by the App, from a set of writes, deletions and moves, on top of a
      given commit, refusing when the branch has moved — and what it does with executable
      files, large files and many files.
  - Outcome: the API DLV2 uses, and the limits FX3 must enforce. Fallback: commits that are
    not shown as verified, and a guide that says so.
- [x] **V13 — The cost and the limits of writing.** What GitHub counts as a request that
      creates content, what limits it documents for them and what it enforces; how many
      requests a delivery is; what reading the state of 2,000 pull requests costs.
  - Outcome: the pace of DLV7, the batches of RCN1, and whether the defaults of GRD1 fit.
- [x] **V14 — Narrow tokens.** That a token minted for one repository with read permissions
      cannot write although the App can; that a write token cannot reach another repository;
      which permission labelling needs; how a change to a workflow file is refused without the
      permission for it.
  - Outcome: confirmation of WR4 and T6, or a second App becomes the default (WR5).
- [x] **V15 — Who did it.** How to tell, from what the API returns, that a pull request was
      closed by a person and not by the engine, and that a branch received a commit that is
      not ours — including a commit made through GitHub's own "update branch".
  - Outcome: the rules of RCN3 and RCN4. "Update branch" must not count as a person taking
    the branch over, or every such pull request is lost to the engine.
- [x] **V16 — A second catalog version, not activated.** Building and holding a catalog from a
      ref beside the active one, and evaluating with it, without disturbing the cache of
      fingerprints or the active version.
  - Outcome: the shape of PRV1, or a preview that runs in a process of its own.

## 4. Suggested order

1. **V12–V15** first, on the repository of §6: they decide the shape of DLV and RCN. **CF3,
   CF4** alongside, since they need a container and nothing of M3.
2. **WR1–WR7**, **ATT1–ATT2**, **ATT5**: the mode, the role, the record. Nothing is written
   yet.
3. **FX1–FX6**: fixes generated on the server, stored, shown. With **GRD6** this is already a
   usable dry-run.
4. **DLV1–DLV9**: delivery, against the fake provider; then W4.
5. **RCN1–RCN7**, **ATT3**: the lifecycle; then W5.
6. **MOD1–MOD3**, **EP1**, **EP3**, **VW1–VW2**, **CMD1**: one fix, proposed by a person.
7. **GRD1–GRD5**, **GRD7**, **AUTO1–AUTO2**: auto mode under its limits; then W6.
8. **CMP1–CMP3**, **EP2**, **VW3–VW6**, **CMD2–CMD3**; **ATT4**; then W7 and W8.
9. **PRV1–PRV5**, **V16**, **EP4**.
10. **DEP**, **GU**, **EP5–EP7**, **VW7–VW8**; exit conditions **W1–W17**. **W12** as soon as
    DLV exists and the owner has named a repository.

## 5. Decisions this plan adds to the spec

| # | Decision | Reason |
|---|---|---|
| T1 | Writing is opted into twice: the App is given the permissions, and the connection is declared `read-write`. Without both, an installation behaves as M2 did. | Upgrading must not hand an engine write access to every repository. Either half can be taken back alone. |
| T2 | The `remediator` makes every request about a pull request, reading included. | Reading a pull request needs a permission the read-only App does not have. One role with it is simpler to reason about than two with parts of it. |
| T3 | One App by default. Workers are kept from writing by the permissions their tokens are minted with, not by a different App; a second App for writing is supported for installations that want the key itself apart. | Two Apps to install and approve is a cost every installation would pay for a separation most get from narrow tokens. V14 confirms it or changes the default. |
| T4 | A personal token in place of an App never writes. | Its commits would be a person's, unverifiable as the engine's, and every job would hold a token that can write. |
| T5 | A fix is a job of its own, after the run has derived statuses — not part of the scan job. | Whether a pair is a candidate depends on policies, exemptions and limits, which are known only after evaluation. The cost is a second download for at most the pull requests a run may open. |
| T6 | A change set that touches a workflow file is refused unless the connection says `allowWorkflows: true` and the App has the permission for it. | A workflow runs with the repository's secrets. Changing one is a different order of trust from changing a README, and the provider treats it so. |
| T7 | A pull request's branch starts at the commit the fix was verified on, not at whatever the default branch points to at delivery. | What is delivered is then exactly what was verified. If the base has moved in between, the provider says whether it still merges. |
| T8 | An open pull request is updated only when its fix would now be different or it can no longer be merged — not whenever the base moves. *This narrows SPEC §6.4, which says "or the base moves".* | An active repository's base moves daily. A push to every open pull request every night re-runs CI and notifies reviewers for nothing. |
| T9 | The state of pull requests is asked for, in every run and on rescan. | It needs no address the provider can reach, which a self-hosted installation may not have. Webhooks stay a change of trigger, as for scans. |
| T10 | A cool-down after a declined pull request binds `auto` and campaigns. A person who presses **Propose fix** may override it, is asked twice, and is audited. | The cool-down protects people from an engine that does not take no for an answer. It should not stop a person who has since agreed with the owner. |
| T11 | Campaigns are begun through the API, the UI and `lr server`, and stored in the database. They are not files in the control repo. | SPEC §4.1 keeps configuration in the control repo and leaves operational actions to the UI; a campaign is an action with a beginning and an end. Every one is audited. |
| T12 | `groupBy: repository` — one pull request for several recipes — is not built in M3. *This defers part of SPEC §6.3.* | Every guardrail and every outcome is defined per (repository, recipe). A grouped pull request that is declined, or half-fixed by hand, has no defined meaning yet. |
| T13 | `lr preview` takes a ref of the control repo — a branch that was pushed. What exists only on a laptop is tried with `lr run`. | The server evaluates what it can build; building needs the control repo's dependencies, which a ref carries and an upload would not. Recipe code from an unreviewed branch runs in the same sandbox as any recipe, without a network, and needs a permission of its own (`preview:run`). |
| T14 | Fixes are proposed for advisory failures as for enforced ones, when the fix mode allows. | Fix mode and enforcement are separate settings of a policy entry (SPEC §4.2); a standard is often fixed across the estate while it is still advisory. |
| T15 | The engine never merges, approves or enables auto-merge, in any mode. | `auto` means the engine opens pull requests by itself. What is merged stays a decision of people and of the provider's rules. |
| T16 | A change set's content is kept while its fix is under way and for 30 days after it ends; its hash is kept for good. | A diff is a copy of repository content in the database. It is needed to inspect a fix and to answer "what did the engine propose" — not forever. |
| T17 | A run tries the fix of a recipe on three repositories before it asks for more, and stops asking when all three are rejected. | A fix that does not hold should cost three attempts. Trying first changes nothing in what a run opens when the fix does hold. |
| T18 | What a run may open is counted by the fixes it asked for first — not by the pull requests it touched. | Following a merge and updating a pull request are not opening one. |
| T19 | A fix that was rejected is not asked for again by itself until the repository or the recipe changes; a merged pull request that did not make the check pass is not followed by another by itself. | The engine would otherwise repeat every night what it already knows the outcome of. |
| T20 | A campaign does not wait for repositories whose pull request was declined, and ends without them. | A campaign has an end. Those who said no are a list on its page, not a reason to keep asking. |
| T21 | The figures of a day count a merge and a decline on the day the engine learned of them. | A day's snapshot is written once, by that day's run. |
| T22 | The catalog of a preview is stored like any catalog version and marked; nothing reads a marked version except its preview. A preview tries a fix on at most fifty failures. | One mechanism for building catalogs. The mark is one condition in a handful of queries, each held by the test of W10. |

## 6. Needed from the project owner

| | For |
|---|---|
| ~~**A repository, or an organization, where the engine may write**: one where pull requests opened by the App disturb nobody. And the permissions the App needs for it.~~ | **Answered 2026-12-17:** the owner named an organization of their own for it, and gave the App read and write access to pull requests. Whether the installation there also has *Contents: write*, which a branch and a commit need, is the first thing V14 looks at. Nothing is written anywhere else. |
| Confirmation of **T8**: an open pull request is not updated just because its base moved. It narrows the spec. | RCN6 |
| Confirmation of **T12**: one pull request per repository for several recipes waits. It defers part of the spec. | DLV4 |
| Confirmation of **T11**: campaigns are operational, not files in the control repo. | CMP1 |
| Confirmation of **T10**: a person may override a cool-down. | RCN3, MOD2 |
| The text a pull request should carry on **how to ask for an exemption** in the default installation — or that it is left empty until an installation sets it. | DLV4 |
| Confirmation of **T6**: a fix may not touch a workflow file unless the connection allows it. No recipe of the standard catalog does today. | FX4 |
| What M2 left with the owner: a release from a tag (CF1), CI required on `main` (CF2), the decisions of M1 and M2 (CF5), someone for the walkthroughs (CF6). | CF |
