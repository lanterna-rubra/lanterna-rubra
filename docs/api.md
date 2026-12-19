# The API

The server's REST API is how results leave it: for dashboards, for scripts, and for the
`lr server` commands. Its contract is an OpenAPI 3.1 document generated from the code that
serves it:

- from a running server, without a token: `GET /api/v1/openapi.json`;
- from the image, without a server: `docker run --rm ghcr.io/lanterna-rubra/lanterna-rubra openapi`;
- attached to every release as `openapi.json`.

## Conventions

- Everything is under `/api/v1`. Requests and responses are JSON; lists are also served as CSV.
- **Authentication:** `Authorization: Bearer <token>`, with a token made for the purpose
  ([Tokens for automation](sign-in.md#tokens-for-automation)) or one from `LR_API_TOKENS`.
  A missing, wrong, revoked or expired token is answered with `401`. The server's own pages use the session of
  whoever is [signed in](sign-in.md) instead; a request with a session that changes something
  must come from those pages.
- **Errors** have one shape: `{"error": {"code": "...", "message": "..."}}`, with the HTTP
  status saying which kind — `400` invalid input, `401`, `403`, `404`, `409`.
- **Permissions:** every operation needs one named permission, listed below and, in the
  OpenAPI document, as `x-permission` on the operation and `x-permissions` at the top.
- **Lists** return `{"items": [...], "nextCursor": "..." | null}`. Pass `limit` (1–500, default
  100) and the `cursor` of the previous page. A cursor stays valid while the list changes.
- **CSV:** any list is returned as a table with `?format=csv`, or with `Accept: text/csv` — the
  same operation, the same filters, the same page size. The first line names the columns;
  values that are objects or lists are written as JSON in their cell. The cursor of the next
  page is in the `x-next-cursor` response header, absent on the last page. Cells that a
  spreadsheet would read as a formula are prefixed with an apostrophe.
- **Days** are calendar days, `YYYY-MM-DD`, in the time zone of `schedule.timezone`.
- **Times** are ISO 8601 in UTC.
- **Actions** (`POST`) are answered with `202` and the run they created; the work happens
  afterwards. Each is written to the audit log with the name of the token, or the login and
  id of the person, that asked.

## Endpoints

| | |
|---|---|
| `GET /status` | What the installation is doing: the run in progress, the last finished run, workers, queue, inventory counts. |
| `GET /connections` | The connected organizations, when each was last synced, its rate-limit state. |
| `GET /repositories` | The inventory, each repository with its score and owners. Filters: `connection`, `inScope`, `q` (part of the name), `topic`, `attribute=name:value`, `visibility`, `grade`, `policy`. `sort=score` lists the lowest score first, `sort=-score` the highest; unscored repositories come last either way. |
| `GET /repositories/{id}` | One repository: its settings as recipes see them, its score, and its results by status. |
| `GET /repositories/{id}/results` | The current result of every recipe for the repository. Filters: `status`, `rawStatus`, `enforcement` (`enforced`, `advisory`, `none`), `policy`, `exemption`. |
| `GET /repositories/{id}/results/{recipeId}/history` | Every change of status of that pair: when, at which commit, in which run, and why. |
| `GET /repositories/{id}/policies` | What the policies make of the repository: which match, which recipe each applies and how, which recipes are evaluated only as dependencies. |
| `GET /repositories/{id}/trend` | The repository's score per day. `from`, `to`. |
| `POST /repositories/{id}/rescan` | Evaluate every recipe on the repository again, ignoring what is cached. |
| `GET /recipes` | The recipes of the active catalog version, each with its figures on the latest day that has a snapshot (`latest`): compliance and the counts by status. |
| `GET /recipes/{id}` | One recipe: its manifest, and its results by status. |
| `GET /recipes/{id}/results` | The current result of the recipe on every repository. Filters as for a repository's results. |
| `GET /recipes/{id}/trend` | The recipe's compliance per day: of the repositories it is applied to — enforced or advisory — the share that pass, with the counts of each apart. `from`, `to`. |
| `POST /recipes/{id}/run` | Evaluate the recipe, and the recipes that depend on it, on every repository. |
| `GET /repositories/{id}/recipes/{recipeId}/fix` | Whether a [fix](fixes.md) can be asked for there now, why not when it cannot, the fix under way, and the latest one that ended. |
| `POST /repositories/{id}/recipes/{recipeId}/fix` | Ask for the fix: one pull request. Body, optional: `{"preview": true}` stops at the checked change and delivers nothing; `{"override": true}` asks although a pull request for the finding was declined and its cool-down still runs. Answered with `202` and the fix; `409` with a code that says why when it cannot be done. |
| `GET /fixes`, `GET /fixes/{id}` | Fixes and what became of each: state, reason, pull request, who asked — a person, a policy (`auto`) or a campaign — and, for one, its files and history. Filters: `state`, `recipe`, `repositoryId`, `olderThanDays`; `order=oldest` lists the oldest first. |
| `GET /fixes/{id}/diff` | The change of a fix as a unified diff, while its content is stored (`retention.changeSetDays` after it ended). |
| `GET /remediation` | What may be written: per connection the mode in effect and why, whether writing is paused and by whom, dry-run mode, the limits, fixes by state, the recipes whose auto mode is suspended, the campaigns — and `next`: what the next nightly run would open by itself, which of them first, and what each limit would hold back. |
| `POST /remediation/pause`, `POST /remediation/resume` | Stop every write to every repository at once, and let it go on. Body of a pause, optional: `{"reason": "…"}`. |
| `POST /remediation/recipes/{id}/resume` | Let a recipe open pull requests by itself again, after [too many were declined](fixes.md#when-people-keep-saying-no). |
| `GET /recipes/{id}/fixes` | What became of a recipe's fixes: opened, merged, declined, open, rejected, by state; the merge rate and the mean time to merge; findings fixed by a pull request and otherwise; whether auto mode is suspended; its campaigns. |
| `GET /campaigns`, `GET /campaigns/{id}` | [Campaigns](fixes.md#campaigns), newest first, each with what became of its pull requests; one with what it covers, what remains, and the same day by day. Filters: `state`, `recipe`. |
| `POST /campaigns/coverage` | What a campaign would cover, without beginning one: `{"recipeId": "…", "selector": {…}}` gives the repositories covered, those failing now, and those a pull request could be opened for. |
| `POST /campaigns` | Begin one: `{"recipeId": "…", "rate": 10, "selector": {"attributes": {"tier": "1"}, "exclude": [{"repo": "github:acme/legacy-*"}]}, "name": "…"}`. Answered with `201`, the campaign, and the run in which it opens its first pull requests. |
| `POST /campaigns/{id}/pause`, `…/resume`, `…/cancel` | Body, optional: `{"reason": "…"}`. `409` when the campaign is not in a state from which that can be done. |
| `GET /previews`, `GET /previews/{id}` | Previews of a recipe and their reports. Filter: `recipe`. |
| `POST /previews` | Evaluate one recipe from a ref of the control repo across the estate and record nothing: `{"recipeId": "…", "ref": "branch", "sample": 50, "fixes": 20, "selector": {…}}`; all but the first are optional. Answered with `202`; the report is on the preview once its run has ended. |
| `GET /previews/{id}/results` | A preview's result per repository, beside the status that is stored: `status`, `storedStatus`, `change` (`newly_failing`, `newly_passing`), and whether the fix held there. Filters: `status`, `change`. |
| `GET /policies` | The policies of the active catalog version, in the order they are applied. |
| `GET /exemptions` | Every exemption the server has seen: reason, ticket, end, state, the commit that introduced it, and how many results it covers now. Filters: `state` (`active`, `expiring`, `expired`, `permanent`, `removed`), `recipe`. |
| `GET /findings` | Periods of failure, across all repositories — each with whether its recipe has a fix, the fix under way or the latest one, until when nothing is proposed again after a declined pull request, and the pull request that fixed it. Filters: `state` (`open` — the default — `closed`, `all`), `recipe`, `repositoryId`, `severity`, `enforcement`, `regression`, `minAgeDays`, `maxAgeDays`, `fixAvailable`, `declined`, `attribute=name:value`. |
| `GET /findings/summary` | How many findings the same filters select: in all, by severity, by enforcement, how many are regressions, and the age of the oldest. |
| `GET /rollups` | The scores of groups on one day: everything (`all`), and per `connection`, `organization`, `visibility` and each attribute in `rollups.dimensions`. Filters: `dimension`, `day`. |
| `GET /rollups/{dimension}/trend?value=…` | One group's score per day, with its grades and finding figures. `from`, `to`. |
| `GET /movers` | The repositories whose score rose and fell most between two days. `from`, `to`, `limit`. |
| `GET /annotations` | What changed in the control repo, by day: recipes, policies, scoring, exemptions begun, extended, ended and expired. `from`, `to`. |
| `GET /attributes` | The attribute names repositories have, with their most common values — what `attribute=` and a selector can name. |
| `GET /repositories/{id}/badge` | Whether score badges are switched on, and the address of this repository's badge ([the score badge](ui.md#the-score-badge)). |
| `GET /catalog-versions`, `GET /catalog-versions/{id}` | What was built from the control repo, and when; per version, its configuration and each recipe's digest. |
| `GET /runs`, `GET /runs/{id}` | Runs, with their stages and health. Filters: `status`, `kind` — `incremental`, `full`, `rescan`, `recipe`, `fix`, `campaign`, `preview`. |
| `POST /runs` | Start a run. Body: `{"kind": "incremental"}` or `{"kind": "full"}`. |
| `GET /evaluations` | Evaluation records — duration, logs, errors — for debugging. Filters: `runId`, `repositoryId`, `recipeId`, `status`, `inconsistent`. A full run leaves no record for a result it found as it was stored ([what is kept](operations.md#storage)). |
| `GET /audit-log` | Who asked for which action. |
| `GET /tokens` | The managed API tokens: name, the last characters, permissions, who made each, when it was last used, when it ends, and its state. Never the token. |
| `POST /tokens` | Make a token: `{"name": "…", "permissions": ["results:read", …], "expiresInDays": 90}`. Answered with `201` and — this once — the token. |
| `POST /tokens/{id}/revoke` | End a token now. Revoking one that is already revoked changes nothing. |

`GET /session` says who the caller is and what it may do: the subject, how it came in, its
permissions, and when its session ends. It needs no permission of its own.

**`attribute=name:value` means what a [selector](policies.md) means.** `name` is an attribute
the inventory read — a custom property — or one of the built-in ones: `provider`, `name`,
`full_name`, `default_branch`, `visibility`, `topics`, `languages`. A list matches when it
contains the value. `GET /repositories?attribute=team:payments` is therefore exactly the
repositories a policy with `attributes: { team: payments }` applies to; a test holds the two
together.

Outside `/api/v1`, and without a token: `GET /healthz` says the process is up, `GET /readyz`
that it can reach a database with a current schema. `GET /badges/<key>.svg` is a repository's
score badge, where badges are switched on.

Signing in and out is outside `/api/v1` too, and is described in the same OpenAPI document:

| | |
|---|---|
| `GET /auth/methods` | The ways to sign in that the installation offers. |
| `GET /auth/{provider}/start?returnTo=/…` | Begin signing in: a redirect to the provider. |
| `GET /auth/{provider}/callback` | Where the provider sends the browser back. |
| `POST /auth/token` | Sign in with an API token: `{"token": "…"}`. |
| `POST /auth/sign-out` | End the session. |

## Common questions

```bash
api() { curl -s -H "Authorization: Bearer $LR_API_TOKEN" "$LR_SERVER_URL/api/v1$1"; }
```

**Which repositories fail a recipe?**

```bash
api '/recipes/default-branch-protected/results?status=fail&limit=500' | jq -r '.items[].repository'
```

**What is wrong with one repository?**

```bash
id=$(api '/repositories?q=billing-api' | jq '.items[0].id')
api "/repositories/$id/results?status=fail&status=error" | jq '.items[] | {recipeId, message, evidence}'
```

**Since when, and what changed it?**

```bash
api "/repositories/$id/results/readme-exists/history" | jq '.items[] | {at, from, to, headSha, runId}'
```

**Did last night's run go well?**

```bash
api '/status' | jq '.lastFinishedRun | {status, kind, error, health}'
```

`health` holds what the run did: repositories planned, evaluated, carried forward and failed;
evaluations by status; errors by kind; recipes suspended; cache inconsistencies; and the API
calls made to each connection.

**Which recipes error, and why?**

```bash
api '/evaluations?status=error&limit=50' | jq '.items[] | {recipeId, repositoryId, error}'
```

**All tier-1 repositories:** `api '/repositories?attribute=tier:1'`.

**Which repositories are doing worst?**

```bash
api '/repositories?inScope=true&sort=score&limit=20' | jq -r '.items[] | "\(.score.grade // "-")\t\(.score.score // "unscored")\t\(.fullName)"'
```

**What is a repository held to, and by which policy?**

```bash
api "/repositories/$id/policies" | jq -r '.applied[] | "\(.enforcement)\t\(.policy)\t\(.recipeId)"'
```

**Everything that has been failing for more than a month, as a spreadsheet:**

```bash
api '/findings?minAgeDays=30&enforcement=enforced&limit=500&format=csv' > findings.csv
```

**Which exemptions end soon, and which no longer excuse anything?**

```bash
api '/exemptions?state=expiring' | jq '.items[] | {id, recipeId, expires, daysLeft, reason}'
api '/exemptions?state=active&state=permanent' | jq '.items[] | select(.covered.failing == 0) | .id'
```

**How has the organization done over the last quarter, and why did it step?**

```bash
api "/rollups/all/trend?value=all&from=2027-01-01&to=2027-03-31" | jq '.items[] | {day, score, open: .metrics.open}'
api "/annotations?from=2027-01-01&to=2027-03-31" | jq '.items[] | {day, kind, subject, detail}'
```

## Statuses

A result's `status` is one of `pass`, `fail`, `not_applicable`, `blocked` (a recipe it depends
on did not pass), `error` (the evaluation itself failed; `error.kind` says how) and `exempt`
(an [exemption](policies.md#exemptions) in force covers it). `rawStatus` is what the evaluation
produced: for an exempt result, whether the recipe itself still fails. `status` is the one
that counts — in scores, findings and history.

A result also says how it is applied: `enforcement` is `enforced`, `advisory`, or `null` for a
recipe that is evaluated only because another depends on it; `policy` names the policy that
decided, `weight` what the result weighs in the score, `exemptionId` the exemption behind an
`exempt` status. In a history, `to: "retired"` marks the point where policies stopped applying
the recipe to the repository.

| `error.kind` | Meaning |
|---|---|
| `exception` | The recipe threw, or was stopped for exceeding its memory limit. |
| `timeout` | The recipe exceeded `execution.recipeTimeoutSeconds`. |
| `invalid_result` | The recipe returned something that is not a result. |
| `invalid_params` | The recipe's parameters do not satisfy its schema. |
| `provider` | The repository's content could not be fetched, after retries. |
| `infrastructure` | The evaluation could not be carried out: the sandbox failed, or the job's limits were reached. |

Only the first four count against a recipe in the circuit breaker.

## Permissions

| Permission | Allows |
|---|---|
| `status:read` | `GET /status` |
| `inventory:read` | Connections, repositories, attributes |
| `catalog:read` | Recipes, catalog versions, policies, exemptions |
| `results:read` | Results, their history, findings, evaluation records |
| `scores:read` | Trends, roll-ups, movers, annotations, a repository's badge address |
| `runs:read` | Runs |
| `scan:trigger` | Start a run, rescan a repository, run a recipe |
| `fixes:read` | Fixes and their diffs — a diff is content of a repository — and whether one can be proposed |
| `fix:propose` | Ask for a fix, or for its change only |
| `remediation:control` | Pause and resume everything that writes, and resume a recipe's auto mode. Reading the state of remediation is `status:read` |
| `campaigns:manage` | Begin, pause, resume and cancel campaigns. Reading them, and asking what one would cover, is `fixes:read` |
| `preview:run` | Start a preview. Reading previews is `results:read` |
| `audit:read` | The audit log |
| `tokens:manage` | Listing, making and revoking API tokens. No managed token can have it. |

Before an operation does anything, the installation's access policy is asked whether the caller
has the permission — and, for an operation about one repository, recipe or run, whether it has
it for that one. A refusal of the first kind is `403`. A refusal of the second is `404`, the
same answer as for something that does not exist, so that it says nothing about what is there.
A list is asked about item by item: a repository the caller may not see is left out of
`/repositories`, and of every list whose items are about a repository — results, findings,
evaluations, movers, runs and audit entries.

The policy that ships allows a caller everything, unless the caller carries a list of
permissions, in which case it allows those. A managed token carries the list it was made with.
Tokens from `LR_API_TOKENS` and people who signed in carry none, so they can do everything. A different policy is code: an implementation of `AccessPolicy` from
`@lanterna-rubra/core`, given to the server where it is assembled.

What a policy cannot hide in this version: **counts and averages**. A repository hidden from a
caller is still counted in `/status`, in a recipe's results by status, and in every roll-up and
trend; and an exemption that names it in `repos` still shows that name.

## What the API does not do yet

The [web UI](ui.md) is a client of this API and nothing more: everything it shows is an
operation described here.

A caller is a token or a person who signed in; without an access policy of the installation's
own, a person can read everything, start runs and make tokens, and a token can do what it was
made for. Policies and exemptions are read from the control
repo and cannot be created through the API. `owners` of a repository is an empty list until an
installation supplies a way to resolve them. The figures of the pull requests of a day are
in `metrics.fixes` of every trend and roll-up: `opened`, `merged`, `declined`, `open`,
`mergeSeconds` and `fixedByPullRequest`.
