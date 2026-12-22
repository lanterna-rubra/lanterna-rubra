# Policies, exemptions and scores

A recipe says how to check one thing. It does not say which repositories it is for, whether
failing it matters yet, or how much. That is what **policies** say. An **exemption** excuses a
repository from one recipe for a stated reason and a limited time. The **score** is what the two
leave: one number per repository, from 0 to 100.

All three live in the control repo, are reviewed like any other change to it, and are read the
same way by `lr` on a laptop and by the server at night.

- [Policies](#policies) · [How a repository's policies are resolved](#how-a-repositorys-policies-are-resolved) ·
  [Rolling out a standard](#rolling-out-a-standard) · [A control repo without policies](#a-control-repo-without-policies)
- [Exemptions](#exemptions)
- [Scores](#scores) · [Changing what counts](#changing-what-counts)
- [What a change costs](#what-a-change-costs) · [History](#history) ·
  [Limits of this version](#limits-of-this-version)

## Policies

A policy is a YAML document under `policies/`. Any file name, any depth of folders; one file may
hold several documents separated by `---`. `lr init` writes the first one:

```yaml title="policies/baseline.yml"
apiVersion: lanterna-rubra/v1
kind: Policy
metadata:
  name: baseline
  priority: 0
  description: What every repository is held to.
spec:
  recipes:
    - id: docs.readme-exists
      enforcement: enforced
    - id: contents.gitignore-exists
      enforcement: enforced
    - id: contents.ci-pipeline-exists
      enforcement: enforced
    - id: ownership.codeowners-exists
      enforcement: enforced
    - id: ownership.codeowners-syntax-valid
      enforcement: enforced
    - id: contents.no-large-files
      enforcement: enforced
    - id: docs.license-exists
      enforcement: enforced
```

A policy without a `selector` is about every repository. A second policy narrows down, and says
more:

```yaml title="policies/services.yml"
apiVersion: lanterna-rubra/v1
kind: Policy
metadata:
  name: services
  priority: 20
  description: Repositories that are deployed.
spec:
  selector:
    attributes:
      topics: [service, worker]
    exclude:
      - repo: "github:acme/sandbox-*"
  recipes:
    - id: docs.security-policy-exists
      enforcement: enforced
      weight: 10
    - id: docs.license-exists
      enforcement: advisory
    - id: contents.no-large-files
      enforcement: enforced
      params:
        maxSizeMb: 1
```

| Field | Meaning |
|---|---|
| `metadata.name` | Kebab-case, unique in the control repo. Results and scores name the policy that decided. |
| `metadata.priority` | A whole number, 0 or more; 0 when left out. Higher wins. |
| `spec.selector.attributes` | Every attribute listed must match. A list of values matches when the repository has any of them. |
| `spec.selector.exclude` | Repositories the policy is not about, even if the attributes match: `<provider>:<owner>/<name>`, with `*` as a wildcard. |
| `spec.recipes[].id` | A recipe of the catalog — yours or the standard one. |
| `spec.recipes[].enforcement` | `enforced`: counts in the score. `advisory`: evaluated and shown, outside the score. `off`: not evaluated here. |
| `spec.recipes[].params` | Parameter values for the recipe, checked against the recipe's own schema. Parameters left out keep their defaults. |
| `spec.recipes[].weight` | What the recipe weighs in the score, instead of the weight of its severity. |
| `spec.recipes[].fix.mode` | `disabled`, `manual` (the default) or `auto`. `disabled`: no [fix](fixes.md) can be asked for there, and an open pull request of ours is closed. `manual`: a person may ask. `auto`: every nightly run opens pull requests for repositories that fail the recipe, within limits ([Auto mode](fixes.md#auto-mode)). |

The attributes a selector can name are the ones a recipe's `appliesTo` can: `provider`, `name`,
`full_name`, `default_branch`, `visibility`, `topics`, `languages`, and every custom property the
repository has at its host (on GitHub: the organization's custom properties). Locally they come
from `--attr` and `--context`.

`lr policy new <name>` writes a policy for the recipes no policy mentions yet, or for the ones
named with `--recipe`. `lr recipe new` adds the new recipe to `policies/baseline.yml` as
advisory, where that file exists.

## How a repository's policies are resolved

1. The policies whose selector matches the repository are taken; the rest do not exist for it.
2. For each recipe, the entry of the matching policy with the **highest priority** decides —
   the whole entry: enforcement, parameters, weight. Entries are not merged, so that reading
   one policy is enough to know what a repository is held to.
3. An entry that says `off` removes the recipe, whatever policies of lower priority say.
4. A recipe that an applied recipe depends on, and that no policy applies, is still evaluated,
   because its dependant cannot be evaluated without it. It is shown as applied by no policy
   and counts nowhere.
5. A recipe no matching policy mentions is not evaluated on that repository.

With the two policies above, a repository with the topic `service`:

| Recipe | Decided by | Enforcement | Notes |
|---|---|---|---|
| `docs.readme-exists`, `contents.gitignore-exists`, `contents.ci-pipeline-exists`, `ownership.codeowners-exists`, `ownership.codeowners-syntax-valid` | `baseline` | enforced | `services` does not mention them |
| `docs.security-policy-exists` | `services` | enforced | weighs 10 instead of 2 |
| `docs.license-exists` | `services` | advisory | `baseline` enforces it; `services` has the higher priority |
| `contents.no-large-files` | `services` | enforced | with `maxSizeMb: 1` |

A repository without that topic gets `baseline` alone: seven enforced recipes with their
defaults, and no `docs.security-policy-exists` at all.

Two policies of the **same priority** may not mention the same recipe: nothing would say which
one decides. `lr validate` reports it as `priority_tie`, together with every other problem — a
recipe that does not exist, parameters the recipe does not accept, a recipe that is `off` while
a recipe in the same policy depends on it. On a server, a control repo that fails validation
fails the run at its first stage: nothing is evaluated, and results, scores and exemptions stay
as the last valid version left them.

To see what a repository gets: `lr run --repo <path|url>` prints the policies that matched and
marks every recipe that is advisory; on a server, `GET /repositories/{id}/policies`.

## Rolling out a standard

A new recipe that is enforced on its first night turns scores red for something nobody was
told about. The enforcement levels are there so that it does not have to:

1. **Preview.** Before the recipe is in the catalog at all: push it, and the policy entry
   that applies it, to a branch of the control repo and ask the server what it would find.

   ```console
   $ lr preview --recipe nvmrc-exists --ref add-nvmrc --fixes 20
   preview 7  nvmrc-exists at add-nvmrc (4c1d9e2): completed
     Node projects pin their Node version — severity medium, version 1.0.0 — new: the catalog does not have it yet
     applied to 412 of 980 repositories in scope; evaluated on 412
     pass 268, fail 131, not applicable 13
     would newly fail: 131   would newly pass: 0
       fail  your-organization/billing-api  No .nvmrc found.
       …
     fix: held on 20 of the 20 failures it was tried on
   Nothing was recorded.
   ```

   The server builds the catalog from that branch, evaluates the one recipe wherever the
   branch's policies apply it, and reports the split and which repositories would newly fail
   or newly pass against what is stored. No result, finding, score or snapshot changes, and
   the catalog the server runs with stays what it was. `--sample 50` tries it on fifty
   repositories spread over the estate; `--fixes` tries the recipe's fix on that many of the
   failures and says on how many it holds — nothing is delivered. A preview costs what
   evaluating one recipe everywhere costs. The same works for a recipe that changed: the
   report then says who would newly fail under the new version.
2. **Advisory.** Merge the branch with the recipe as `advisory`. It is evaluated everywhere
   the policy applies, its failures are listed with evidence, and no score moves.
   `GET /recipes/{id}/results?status=fail` is the list of repositories to talk to.
3. **A campaign,** where the recipe comes with a [fix](fixes.md): the repositories that fail
   get a pull request each, so many per run, instead of a request to do something
   ([Campaigns](fixes.md#campaigns)). What is merged passes from the next run on.
4. **Enforced, for some.** Give a policy of higher priority, with a selector, an `enforced`
   entry — for one team, or for the repositories that matter most.
5. **Enforced.** Change the entry in the wide policy. From the next run the recipe counts.
   With `fix: { mode: auto }` on the entry, a repository that fails it later gets the pull
   request without anybody asking ([Auto mode](fixes.md#auto-mode)).
6. **Off, where it does not belong.** A policy of higher priority with `enforcement: off` for
   the repositories the standard is not for. For a single repository with a reason and an end
   date, use an [exemption](#exemptions) instead: `off` is silent, an exemption is on record.

Each step after the first is one commit in the control repo. On the day it takes effect, the
trend of every score carries an annotation saying which policy changed and how, so that a drop
caused by a promotion can be told from a drop caused by repositories getting worse.

## A control repo without policies

A control repo with no `policies/` folder behaves as it did before policies existed: every
recipe of the control repo's own is evaluated on every repository, enforced, with its default
parameters. `lr validate` says so. The recipes of a
[package](configuration.md#recipes-from-packages) are the exception: they wait for a policy
to name them. The first policy file ends that: from then on a recipe no policy mentions is not
evaluated, and `lr validate` warns about each one (`recipe_not_applied`).

## Exemptions

An exemption is a YAML document under `exemptions/`:

```yaml title="exemptions/billing.yml"
apiVersion: lanterna-rubra/v1
kind: Exemption
metadata:
  name: billing-codeowners
spec:
  recipe: ownership.codeowners-exists
  repos:
    - "github:acme/billing-api"
    - "github:acme/billing-worker"
  reason: Ownership moves to the payments team with the reorganization.
  ticket: PLAT-482
  expires: 2027-03-31
---
apiVersion: lanterna-rubra/v1
kind: Exemption
spec:
  recipe: docs.license-exists
  repos:
    attributes:
      kind: fixture
  reason: Test data, never distributed.
  permanent: true
```

| Field | Meaning |
|---|---|
| `metadata.name` | Optional. The exemption's identity; without it, one is derived from the recipe and the repositories. |
| `spec.recipe` | The one recipe the exemption is about. |
| `spec.repos` | A list of `<provider>:<owner>/<name>`, with `*` as a wildcard — or a selector, as in a policy. |
| `spec.reason` | Required. Shown wherever the exemption is. |
| `spec.ticket` | Optional reference to wherever the decision was made. |
| `spec.expires` | The last day the exemption holds, `YYYY-MM-DD`, in the time zone of `schedule.timezone`. |
| `spec.permanent` | `true` instead of `expires`, for what will never apply. One or the other is required. |

An exemption that is in effect and matches no repository in scope — a name that was mistyped,
a repository that was renamed or archived — excuses nothing. It does not stop the catalog from
being built; every run says so in its log (`Exemption "…" of <recipe> matches no repository in
scope`), and counts such exemptions in its health as `exemptions.unmatched`.

What an exemption does, and does not:

- The recipe **is still evaluated**. An exempted repository's result is `exempt`, and next to
  it stands what the recipe itself says — whether it still fails or passes by now. An exemption
  that covers only passing results is one to delete.
- An `exempt` result is outside the score: it neither passes nor fails.
- Only `pass` and `fail` become `exempt`. An error stays an error.
- On the day after `expires`, the result is `fail` again, without anyone touching anything, and
  the trend carries an annotation saying that the exemption expired.
- An exemption may run for at most `exemptions.maxDays` days from today (180 unless
  [configured](configuration.md)); a longer one fails validation. Extending it is a new commit,
  and a new review. `permanent: true` is not limited — and is visible as such.
- An exemption that has expired, or names a recipe that no longer exists, is a warning: it
  does nothing, and should be removed.

The server keeps a register of every exemption it has seen: the commit of the control repo
that introduced it, when it was first and last in force, and how many results it covers today
(`GET /exemptions`).

## Scores

A repository's score is the weight of what it passes, out of the weight of what it passes or
fails:

```text
score = 100 × Σ weight(passed) ÷ Σ weight(passed + failed)
```

over its **enforced** recipes only. A recipe's weight comes from its severity — critical 10,
high 5, medium 2, low 1 — unless the policy entry gives it one.

A repository with the topic `service`, under the two policies above, with an exemption for
`ownership.codeowners-exists`:

<!-- score-example: 21.1 F -->
| Recipe | Severity | Enforcement | Weight | Result | Passed | Failed |
|---|---|---|---|---|---|---|
| `docs.readme-exists` | medium | enforced | | pass | 2 | |
| `contents.gitignore-exists` | low | enforced | | pass | 1 | |
| `contents.no-large-files` | low | enforced | | pass | 1 | |
| `contents.ci-pipeline-exists` | high | enforced | | fail | | 5 |
| `docs.security-policy-exists` | medium | enforced | 10 | fail | | 10 |
| `docs.license-exists` | medium | advisory | | fail | — | — |
| `ownership.codeowners-exists` | high | enforced | | exempt | — | — |
| `ownership.codeowners-syntax-valid` | medium | enforced | | blocked | — | — |

100 × 4 ÷ (4 + 15) = **21.1**, grade **F**.

What stays out, and why:

- **Advisory** results — that is what advisory means.
- **Exempt** results — the organization decided not to hold the repository to it.
- **Blocked** results — the recipe it waits for already counts as the failure.
- **Not applicable** results — the recipe is not about this repository.
- **Errors** — a recipe that could not be evaluated says nothing about the repository. Errors
  are counted and shown on their own.

A repository where nothing counts — no enforced recipe has passed or failed — is **unscored**.
It is not a zero and not a hundred, and it is left out of every average.

Grades are bands of the score: **A** from 90, **B** from 75, **C** from 60, **D** from 40,
**F** below. One rule sits on top: while an enforced recipe of severity **critical** fails, the
grade is at most **C**, whatever the number says. A repository passing two hundred small checks
and committing its credentials is not an A. The score itself is not changed by the cap, and a
capped grade is marked as capped wherever it is shown.

The score of a group — the organization, a connection, a topic — is the plain average of the
scores of its scored repositories. A repository with three recipes weighs as much as one with
thirty: the question a group score answers is how the repositories are doing, not the checks.

## Changing what counts

Weights, bands and the cap are in the `scoring` section of
[`lanterna-rubra.yml`](configuration.md); a single recipe's weight, in the policy entry that
applies it. Both are read by `lr run` as well, so the score on a laptop is the score the server
stores.

A change to any of them changes every score at once, in the next run. The day it happens
carries an annotation (`scoring_changed`, or the policy that changed), because a score that
moved by decree should not be read as work done or neglected.

## What a change costs

| Change | What the next run does |
|---|---|
| Any commit to the control repo | Builds the catalog again, and evaluates every recipe written as code everywhere it applies: a new catalog is taken as new code. The rows below come on top of it, and are all that a recipe written as a document costs. |
| Enforcement, weight, priority or selector of a policy; an exemption added, extended or removed; anything in `scoring` | Evaluates nothing more. Effective statuses, findings and scores are derived again from the stored results. |
| Parameters of a recipe in a policy | Evaluates that recipe again, on the repositories whose resolved parameters changed. |
| A policy starts applying a recipe to repositories it was not evaluated on | Evaluates it there. |
| A recipe stops applying to a repository | Removes its result there; the history keeps a transition to `retired`. |

Promoting a recipe from advisory to enforced across ten thousand repositories is therefore
derived in seconds. What makes the run after a commit a longer one is the recipes written as
code, which it evaluates again — so a control repo that changes many times a day costs many
such runs, and one that gathers its changes into a commit a day costs one.

## History

Every run ends by storing the day's figures: each repository's score, each group's, each
recipe's compliance. A second run on the same day replaces the first. From these the API serves
trends (`/repositories/{id}/trend`, `/rollups/{dimension}/trend`, `/recipes/{id}/trend`), the
repositories that moved most (`/movers`) and the annotations that explain steps in a line
(`/annotations`).

A **finding** is one period during which a repository failed one recipe a policy applies to
it: opened when the failure is first seen, closed when it is fixed, exempted, or no longer
applies. A finding that opens again after having been fixed is a regression. Findings of
advisory recipes are listed too, marked as advisory; the daily figures — open, opened, fixed,
regressions, time to resolve — count the enforced ones. `GET /findings` lists them across the
whole estate — by age, severity, recipe or attribute — and as CSV with `?format=csv`. See
[the API](api.md).

## Limits of this version

- **Policies and exemptions are files.** There is no way to create either through the API or a
  UI; an exemption is requested with a pull request to the control repo.
- **Who approved an exemption is not recorded** beyond the commit that introduced it. The
  commit is recorded; its author and reviewers are to be read at the Git host.
- **History from before policies existed is derived.** An installation upgraded from a version
  without them gets its findings and trends derived from the record of status changes, with
  today's attributes and scoring rules ([Upgrading](upgrading.md)).
