# The API

The server's REST API is how results leave it: for dashboards, for scripts, and for the
`lr server` commands. Its contract is an OpenAPI 3.1 document generated from the code that
serves it:

- from a running server, without a token: `GET /api/v1/openapi.json`;
- from the executable: `lanterna-rubra openapi`;
- attached to every release as `openapi.json`.

## Conventions

- Everything is under `/api/v1`. All requests and responses are JSON.
- **Authentication:** `Authorization: Bearer <token>`, with a token from `LR_API_TOKENS`.
  A missing or wrong token is answered with `401`.
- **Errors** have one shape: `{"error": {"code": "...", "message": "..."}}`, with the HTTP
  status saying which kind — `400` invalid input, `401`, `404`, `409`.
- **Lists** return `{"items": [...], "nextCursor": "..." | null}`. Pass `limit` (1–500, default
  100) and the `cursor` of the previous page. A cursor stays valid while the list changes.
- **Times** are ISO 8601 in UTC.
- **Actions** (`POST`) are answered with `202` and the run they created; the work happens
  afterwards. Each is written to the audit log with the name of the token that asked.

## Endpoints

| | |
|---|---|
| `GET /status` | What the installation is doing: the run in progress, the last finished run, workers, queue, inventory counts. |
| `GET /connections` | The connected organizations, when each was last synced, its rate-limit state. |
| `GET /repositories` | The inventory. Filters: `connection`, `inScope`, `q` (part of the name), `topic`, `attribute=name:value`. |
| `GET /repositories/{id}` | One repository: its settings as recipes see them, and its results by status. |
| `GET /repositories/{id}/results` | The current result of every recipe for the repository. Filter: `status`. |
| `GET /repositories/{id}/results/{recipeId}/history` | Every change of status of that pair: when, at which commit, in which run. |
| `POST /repositories/{id}/rescan` | Evaluate every recipe on the repository again, ignoring what is cached. |
| `GET /recipes` | The recipes of the active catalog version. |
| `GET /recipes/{id}` | One recipe: its manifest, and its results by status. |
| `GET /recipes/{id}/results` | The current result of the recipe on every repository. Filter: `status`. |
| `POST /recipes/{id}/run` | Evaluate the recipe, and the recipes that depend on it, on every repository. |
| `GET /catalog-versions`, `GET /catalog-versions/{id}` | What was built from the control repo, and when; per version, its configuration and each recipe's digest. |
| `GET /runs`, `GET /runs/{id}` | Runs, with their stages and health. Filters: `status`, `kind`. |
| `POST /runs` | Start a run. Body: `{"kind": "incremental"}` or `{"kind": "full"}`. |
| `GET /evaluations` | Evaluation records — duration, logs, errors — for debugging. Filters: `runId`, `repositoryId`, `recipeId`, `status`, `inconsistent`. |
| `GET /audit-log` | Who asked for which action. |

Outside `/api/v1`, and without a token: `GET /healthz` says the process is up, `GET /readyz`
that it can reach a database with a current schema.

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

## Statuses

A result's `status` is one of `pass`, `fail`, `not_applicable`, `blocked` (a recipe it depends
on did not pass), `error` (the evaluation itself failed; `error.kind` says how) and `exempt`
(reserved for policies, which arrive in a later version). `rawStatus` is what the evaluation
produced before exemptions; until policies exist the two are equal.

| `error.kind` | Meaning |
|---|---|
| `exception` | The recipe threw, or was stopped for exceeding its memory limit. |
| `timeout` | The recipe exceeded `execution.recipeTimeoutSeconds`. |
| `invalid_result` | The recipe returned something that is not a result. |
| `invalid_params` | The recipe's parameters do not satisfy its schema. |
| `provider` | The repository's content could not be fetched, after retries. |
| `infrastructure` | The evaluation could not be carried out: the sandbox failed, or the job's limits were reached. |

Only the first four count against a recipe in the circuit breaker.

## What the API does not do yet

There are no per-user permissions: every token can read everything and start runs. Tokens are
configured at deployment. Scores, policies, exemptions and pull requests arrive with later
milestones ([specification](SPEC.md)).
