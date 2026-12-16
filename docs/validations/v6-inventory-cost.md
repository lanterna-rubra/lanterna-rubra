# V6 — Cost of inventory and of a full run on the GitHub API

**Status: measured with a GitHub App on a small estate (209 repositories); the figures for
10,000 are arithmetic from that and from GitHub's published limits. Not yet confirmed on a
large organization.**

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

## What a GitHub App showed

On 16 December 2026 the server ran, complete, against a real GitHub App with the read-only
permissions of [the App guide](../github-app.md), installed on an organization and on a
personal account: 209 repositories, 136 of them in scope, the 14 standard recipes.

**The inventory query takes time in proportion to what it asks for** — about 90 ms per
repository — and GitHub gives up on a query after 10 seconds:

| Repositories per query | Time to answer | |
|---|---|---|
| 100 | 8.2 s, 9.4 s, and a `502` after 10.7 s | In the first run 5 of 8 queries failed and were repeated; inventory took 80 s. |
| 50 | 3.5 – 5.3 s | No failure in six listings. |
| 25 | 1.9 – 3.1 s | |

So 100, the largest page GitHub accepts and the cheapest in points, is not usable. The cost of
50 was 2 points a query, as measured before.

**The hourly budget is what the documentation says.** The installation on the personal
account, with 206 repositories, reported a limit of 12,500 for REST and for GraphQL — 5,000
plus 50 per repository beyond 20, capped. The installation on the organization, with three
repositories, reported 5,000.

**The rest of a run:**

| | First run, before the fixes below | Full run | Next run, nothing changed |
|---|---|---|---|
| Inventory | 80 s | 24 s | 22 s |
| Evaluation | 62 s; one repository failed | 57 s; 136 of 136 | none |
| Tokens created | 135 | 136 | 0 |
| Archives downloaded | 135 | 136 | 0 |
| Requests to GitHub | 289 | 288 | 11 |
| Results carried forward | — | — | 1,904 of 1,904 |

Evaluation took a minute because the pace held it there: 136 repositories at 6 points are 816
points, more than the 700 a minute allows. GitHub refused nothing.

The one repository that failed has `README.md` next to `readme.md`. The server ran on macOS,
where the two are one name, and extraction stopped at the second. It now keeps the first and
goes on (on Linux, where the server is deployed, both exist).

The database and the logs of the run were searched for installation tokens, App tokens and
the private key: 17 tables, 6,121 rows, three logs — nothing.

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
| Inventory query, 50 repositories each | 200 | 400 of at least 5,000 GraphQL points an hour; sent one after another, far below 2,000 a minute |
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
| Nothing changed | 0 | none; the inventory alone takes about 15 minutes | about 200, for the inventory |
| A night, 10% changed | 1,000 | 9 minutes | about 1,200 |
| Full run | 10,000 | 86 minutes | about 7,000 in each of two hours, of 12,500 |

**Inventory takes time, not budget.** At 90 ms per repository, listing 10,000 repositories
takes about 15 minutes of every run, whatever changed: the pages of one connection can only be
asked for one after another, each needing the cursor of the one before. A night with 10%
changed is then about 25 minutes rather than 9.

A full run of 10,000 repositories therefore fits in one installation's budget, inside the
8 hours of exit condition Y4, and a night with 10% changed inside its 1 hour. Both are bounded
by the provider's pace rather than by the engine, which evaluates about 1,300 repositories a
minute on the machine of the [scale measurement](m1-scale.md).

## Decisions

- **Page size 50** for the inventory query, at 2 points a page: half of what GitHub accepts,
  because 100 takes as long as GitHub allows a query to take. A page that still fails is asked
  for again with half as many repositories, and the listing stays at that size.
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
- **Inventory of a large organization.** The 90 ms per repository was measured on
  repositories with few rules; an organization with many rulesets per repository may be
  slower, and the page size would then settle lower. If 15 minutes a night is too much, the
  remedy is to ask for settings only where the repository changed — at the price of a second
  query shape.
- **Archive downloads** are redirected to a separate download host; that they count as one
  request each is an assumption taken from the general rule.

[^rest]: <https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api>, read on 16 December 2026.
[^graphql]: <https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api>, read on 16 December 2026.
