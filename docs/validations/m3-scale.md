# M3 scale measurement (W13, V13)

**Status: measured on one machine, against the fake provider.** This is
[the measurement of M2](m2-scale.md) again, with 2,000 pull requests of the engine's open in
the estate. As there, the numbers describe what the engine itself costs: no real network, no
real repository sizes, and — what matters most here — **none of GitHub's own limits on
requests that create content**. The fake counts such requests and when each arrived; it does
not refuse any. Whether GitHub accepts the pace measured here is argued below from its
documented limits, and has not been tried at this size.

The raw measurements are [next to this file](m3-scale/10000x200.json). They are reproduced
with

```bash
bun run scale --repos 10000 --recipes 200 --policies 50 --exemptions 1000 --workers 4 --concurrency 4 --pull-requests 2000
```

## The deployment that was measured

| | |
|---|---|
| Machine | Apple M3 Pro, 11 cores, 36 GB, macOS (Darwin 27.2). Everything on the one machine, the measuring process included. |
| Server | From sources on Bun 1.4.5, as separate processes: one scheduler, one API server, four workers with four jobs each at a time, and — from the moment pull requests are opened — one remediator. |
| Isolation | `sandbox` (the macOS mechanism). |
| Database | PostgreSQL 18.7 with its default settings. |
| Estate, catalog, policies, exemptions | As in M2: 10,000 generated repositories, 9,699 in scope; 200 recipes; 50 policies; 1,000 exemptions. One generated recipe was replaced by one that has a fix — a `NOTICE` file from a template of the control repo — which every repository fails. |
| Connection | Declared `read-write`, with an App that may write. Scheduler and workers read as in M2; only the remediator holds the App's key for writing. |

## Setting the scene

Two thousand open pull requests are a month of nights at the default limits. The measurement
does not wait a month: four campaigns open 500 each — the most a campaign may open in a run
— through a remediator **whose pace was lifted for this**
(`LR_WRITE_REQUESTS_PER_MINUTE`, `LR_WRITE_REQUESTS_PER_HOUR`), with the limits of a run
raised to 500 in the control repo. That remediator is then stopped, and the one of a
deployment, paced as by default, takes over for everything that is measured.

Opening 500 took 25 to 27 seconds a campaign: 500 fixes generated in the sandbox, verified,
and delivered with four requests each. It is the scene, not a result — no installation
should open pull requests this fast, and GitHub would refuse it.

## Nights with 2,000 pull requests open (W13)

| Night | Whole run | Of it, remediation | Requests to the provider beyond those of M2's quiet night | Of them, writes |
|---|---|---|---|---|
| Nothing changed, no pull request open (M2's quiet night) | 4.4 s | 0 s | 0 | 0 |
| **Nothing happened to any of the 2,000** | **5.7 s** | **1.5 s** | **23** | **0** |
| After people merged 100, closed 40 and pushed commits to 20 | 12.9 s | 3.6 s | 321 | 40 |

**Against W13 — a night on which nothing happened spends under 2 minutes and a stated number
of provider requests on remediation:** 1.5 seconds and 23 requests.

- **20 GraphQL requests** read the state of the 2,000 pull requests, a hundred at a time —
  at one point each of the 5,000 an hour that an installation has
  ([V15](v12-writing-to-github.md)).
- **Three requests to the App's own endpoints**: who the App is, its installation, and one
  token.
- Nothing else. No repository is downloaded, no fix is generated, and nothing is written for
  a pull request whose state did not change.

The cost follows the number of open pull requests, not the size of the estate: a request per
hundred.

All eleven runs of the measurement completed; none logged an error, and the provider refused
no request.

**The night after people decided** reads the same 20 requests, and then acts on 160 pull
requests — 321 requests beyond a quiet night's, 100 of them the downloads of the evaluation: the 100 merged repositories are evaluated again (a hundred downloads — they
changed, as after any push), the 40 declined ones have their branches deleted (40 write
requests, each with a token of its own repository), and the 20 that somebody pushed to are
left to that person from then on. 3.6 seconds in the remediation stage; the fixes
ended as 100 merged and 40 declined, and 1,860 stayed open.

## A run that opens the limit (W13, V13)

The default limit of a run is 50 new pull requests. A campaign with that rate was begun, with
the remediator at its default pace: at most 60 requests that create content a minute and 400
an hour, per connection.

| | |
|---|---|
| Pull requests opened | 50 |
| Time | 3 min 11 s |
| Requests that create content | 200: a tree, a commit, a ref and a pull request for each. No label — the generated repositories have none. |
| The most that arrived within any 60 seconds | **56** |
| Within the hour | 200 |
| Other requests | 50 downloads to generate the fixes on, 50 tokens — one per repository, good for that repository alone — 200 reads of what is already there before each step, and 19 GraphQL requests for the pull requests already open |

**Against W13 — within the provider's limits for requests that create content:** GitHub
documents that it may refuse beyond 80 such requests a minute and 500 an hour. 56 in
the busiest minute and 200 in the hour are under both. The pace is what makes the run take
minutes: the engine could have opened the 50 in about three seconds
(as it did, unpaced, for the scene).

What follows from the arithmetic, and was not measured: a delivery is four requests, so the
hourly pace allows **about 100 new pull requests an hour** on a connection. The default limit
of a run fits in one hour with room to spare; an installation that raises
`remediation.maxNewPerRun` to several hundred gets a remediation stage that lasts hours,
and the run waits for it. Labels, where repositories have them, add a request to each
delivery.

## Storage

| After | Total | `fix_attempt` | `fix_event` |
|---|---|---|---|
| The runs of M2's measurement, no pull request | 2,445 MB | — | — |
| 2,000 pull requests opened | 2,455 MB | 4 | 2 |
| The nights and the run above | 2,498 MB | 4 | 2 |

About 3 KB for a fix with its events, the change set included — which here is one small
file. A change set's content is deleted 30 days after its fix ends; what stays is the row.

## The runs without pull requests

They are M2's, and came out as they did there: the first full run in 6 min 53 s, a night
with nothing changed in 4.4 seconds, 10% of repositories pushed to in 46
seconds, a full run on demand in 6 min 44 s. A connection declared read-write, with no
remediator running, adds nothing to them: the remediation stage of each took 0 seconds and
reported the connection as read-only — what the App may do is found out by a remediator, and
none had run yet.

## What this does not show

Everything the measurements of M1 and M2 do not show, and:

- **GitHub's answer.** The pace is under the documented limits; the limits GitHub applies are
  its own, change, and take more into account than a count. Against GitHub the engine has
  opened one pull request at a time ([the record](v12-writing-to-github.md)).
- **A real month.** The 2,000 pull requests were opened within minutes and are all of one
  recipe, one small file each. Pull requests of thirty nights, of many recipes, with people
  answering all along, are what [the simulation of thirty nights](../old/m3-tasks.md) holds for
  correctness — at thirty repositories, not ten thousand.
- **Pull requests that need work.** None of the 2,000 had a conflict or a new version of its
  recipe. An update in place costs a download, a fix and a delivery — as opening one does.
- **Auto mode from policies.** The pull requests came from campaigns. The same candidates,
  limits and deliveries are used for both; choosing among two million pairs with `auto` in
  many policies was not timed.
