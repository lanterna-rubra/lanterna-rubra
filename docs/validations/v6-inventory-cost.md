# V6 — Cost of inventory and of a full run on the GitHub API

**Status: measured for the inventory query; the rest is arithmetic from GitHub's published
limits. Not yet confirmed with a GitHub App on a large organization** — that needs the App and
the test organization listed under "Needed from the project owner" in
[the M1 task list](../m1-tasks.md).

## Question

What does it cost, in GitHub's rate-limit budgets, to list an organization's repositories with
their settings, and to evaluate all of them — and does a full run of 10,000 repositories fit in
what one App installation is allowed (exit condition Y5)?

## What was measured

The inventory query of `packages/provider-github/src/inventory.ts` — one GraphQL query that
returns, per repository, its identity, visibility, state, topics, languages, merge settings,
default branch, classic branch protection and rulesets — was sent to the real API
(`api.github.com`, 16 December 2026, a user token on a small organization) at three page sizes,
asking the API for the cost it charged:

| Repositories per query (`first`) | Cost, in points |
|---|---|
| 5 | 1 |
| 50 | 2 |
| 100 | 3 |

GitHub computes the cost from the sizes a query *asks* for, not from what it returns, so the
figure does not depend on how many repositories the organization has.

The query was also validated against the live schema: every field exists, including the
ruleset parameters that the normalized settings are built from.

## The limits

From GitHub's documentation[^rest][^graphql], for an App installation:

| Limit | Value |
|---|---|
| REST requests per hour | 5,000; plus 50 per repository beyond 20 and 50 per organization member beyond 20; at most 12,500. 15,000 on GitHub Enterprise Cloud. |
| GraphQL points per hour | The same rule: 5,000 to 12,500. 10,000 on GitHub Enterprise Cloud. |
| REST points per minute (secondary limit) | 900. A `GET` costs 1 point, a `POST` 5. |
| GraphQL points per minute (secondary limit) | 2,000. |
| Concurrent requests, REST and GraphQL together | 100. |

GitHub publishes no separate figure for requests an App makes as itself — which is how an
installation token is created — and none for archive downloads.

## The arithmetic for 10,000 repositories

**Inventory** (every run):

| Request | Count | Budget used |
|---|---|---|
| Inventory query, 100 repositories each | 100 | 300 of at least 5,000 GraphQL points an hour; sent one after another, far below 2,000 a minute |
| Custom property values, 100 repositories each | 100 | 100 REST requests |
| Members, teams, members of each team | 2 + one per team, paged by 100 | tens to hundreds of REST requests |

**Evaluation** (per repository that has a stale recipe which reads files):

| Request | Cost per minute | Cost per hour |
|---|---|---|
| Create a token for that repository (`POST`, as the App) | 5 points | not published |
| Download the archive (`GET`, with that token) | 1 point | 1 REST request |

So a repository costs 6 points against the 900-a-minute limit, and that limit — not the hourly
one — is what bounds a run: at most 150 repositories a minute. The server paces itself to 700
points a minute by default (`LR_PROVIDER_POINTS_PER_MINUTE`): 116 repositories a minute.

| Run | Repositories fetched | Duration imposed by the pace | Hourly REST budget used |
|---|---|---|---|
| Nothing changed | 0 | none | about 200, for the inventory |
| A night, 10% changed | 1,000 | 9 minutes | about 1,200 |
| Full run | 10,000 | 86 minutes | about 7,000 in each of two hours, of 12,500 |

A full run of 10,000 repositories therefore fits in one installation's budget, inside the
8 hours of exit condition Y4, and a night with 10% changed inside its 1 hour. Both are bounded
by the provider's pace rather than by the engine, which evaluates about 1,300 repositories a
minute on the machine of the [scale measurement](m1-scale.md).

## Decisions

- **Page size 100** for the inventory query — the maximum, at 3 points a page.
- **One query for repositories and their settings.** Asking for settings separately would
  cost a request per repository and gain nothing.
- **The token broker paces** (`Pacer`, `packages/server/src/broker.ts`). Every download begins
  with a token from the scheduler, so pacing there paces all workers together, however many
  there are. The budget is a token bucket that never lets a minute exceed 1.25 times its
  setting: 875 points at the default.
- **Hourly budgets are read from the response headers** of every request and stored per
  connection; when one is spent, the connection pauses until its window starts afresh.

## Open

- **Token creation at volume.** A full run creates 10,000 installation tokens in an hour and a
  half. GitHub documents no limit for this; whether an undocumented one exists can only be
  learned with a real App on a large organization. If it does, the remedy is to create a token
  per batch of repositories instead of per repository — the endpoint accepts a list — at the
  price of a token that can read more than one repository.
- **The hourly budget an installation really gets** (the `x-ratelimit-limit` header of an
  installation token on an organization with thousands of repositories) has not been observed.
- **Archive downloads** are redirected to a separate download host; that they count as one
  request each is an assumption taken from the general rule.

[^rest]: <https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api>, read on 16 December 2026.
[^graphql]: <https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api>, read on 16 December 2026.
