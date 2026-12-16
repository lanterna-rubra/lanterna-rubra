# M1 scale measurement (Y4, Y5, Y11, ST5)

**Status: measured on one machine, against the fake provider.** The numbers describe what the
engine itself costs. They do not include a real network, real repository sizes or GitHub's
pace; [V6](v6-inventory-cost.md) adds those.

The raw measurements are next to this file: [10,000 × 200](m1-scale/10000x200.json) and
[1,000 × 200](m1-scale/1000x200.json). They are reproduced with

```bash
bun run scale --repos 10000 --recipes 200 --workers 4 --concurrency 4 --nights 30
```

## The deployment that was measured (R14)

| | |
|---|---|
| Machine | Apple M3 Pro, 11 cores, 36 GB, macOS (Darwin 27.2). Everything on the one machine. |
| Server | From sources on Bun 1.4.5, as separate processes: one scheduler, one API server, four workers with four jobs each at a time. |
| Isolation | `sandbox` (the macOS mechanism; one sandbox process per repository). |
| Database | PostgreSQL 18.7 with its default settings: `shared_buffers` 128 MB, `fsync` and `synchronous_commit` on. |
| Provider | The fake GitHub API in the measuring process, with an hourly REST budget of 12,500 that is reset before each run. Pacing switched off (`LR_PROVIDER_POINTS_PER_MINUTE=0`). |
| Estate | 10,000 generated repositories of two to seven small files each; 9,699 in scope after archived repositories and forks are excluded. |
| Catalog | 200 recipes: the 14 standard ones and 186 generated — 8 in 10 declarative (files, JSON paths, patterns, settings), 2 in 10 code (one reads every source file, one reads `CODEOWNERS`, asks the organization directory and depends on another recipe). |

1,939,800 (repository, recipe) pairs.

## Runs

| Run | Repositories evaluated | Evaluations | Time | Of which planning |
|---|---|---|---|---|
| First run (full) | 9,699 | 1,939,800 | 7 min 25 s | 0.2 s |
| Next run, nothing changed | 0 | 0 | 3 s | 2.3 s |
| 10% of repositories pushed to | 989 | 197,800 | 49 s | 2.3 s |
| Each of 30 further nights, 1% pushed to | 99 | 19,800 | 7.9 – 9.2 s | 2.3 – 2.7 s |
| Full run on demand, at the end | 9,699 | 1,939,800 | 7 min 19 s | 0.1 s |

Every one of the 34 runs completed. No evaluation ended in `error`, no process logged an
error, and the last full run — which evaluates everything again and compares it with what the
incremental runs had carried forward — found no inconsistency (Y3 at this scale).

The engine therefore evaluates about 22 repositories, or 4,400 pairs, a second on this
deployment. Syncing the inventory of 10,000 repositories takes 0.5 to 0.7 s of each run.

**Against Y4:** an incremental run with 10% changed is to finish within 1 hour — measured 49
seconds; a full run within 8 hours — measured 7.5 minutes; planning under 5 minutes — measured
under 3 seconds. With GitHub's pace applied (V6), the same runs take about 9 and 86 minutes.

## The API during a run (Y11)

While each run was in progress the measuring process asked the API for results, about once a
second.

| | Median | 95th percentile |
|---|---|---|
| During the first full run (438 requests) | 3 ms | 10 ms |
| During the last full run (441 requests) | 3 ms | 9 ms |
| Worst of all 34 runs | 6 ms | 19 ms |

## Provider requests (Y5)

| Run | Inventory and directory | Tokens | Archives |
|---|---|---|---|
| Nothing changed | 204 | 0 | 0 |
| 1% changed | 204 | 99 | 99 |
| 10% changed | 204 | 989 | 989 |
| Full | 204 | 9,699 | 9,699 |

The server recorded the same counts per run and connection (`apiCalls` in the run record) as
the fake counted on its side. No request was refused for a rate limit. Unpaced, the fake saw up
to 206 requests in one second — more than GitHub allows in a minute's budget, which is why
pacing is on by default; see [V6](v6-inventory-cost.md).

## Storage (ST5)

| After | Total | `evaluation` | `result_state` | `result_transition` | `repository` |
|---|---|---|---|---|---|
| The first full run | 1,923 MB | 713 | 668 | 518 | 17 |
| The unchanged run and the run with 10% changed | 2,090 MB | 787 | 730 | 518 | 48 |
| 30 more nights at 1% | 2,430 MB | 1,009 | 819 | 518 | 74 |
| A second full run | 3,230 MB | 1,710 | 914 | 518 | 74 |

- **A night costs what changed.** 30 nights that each evaluated 1% of the estate added 340 MB:
  11 MB a night, of which 7 MB are `evaluation` rows (about 375 bytes a row) and the rest is
  space left behind by rows updated in place, which PostgreSQL reuses after vacuuming.
- **The transition log did not grow at all**, because no result changed its status: the pushes
  of the simulation change a file without changing what the recipes find. It grows by one row
  for every change of status and by nothing else.
- **A full run costs a row per pair.** Each wrote 1.9 million `evaluation` rows, about 700 MB.
  This is the one place where growth follows runs rather than changes. With a full run every
  seven days and `evaluation` rows kept for 90 days, thirteen full runs are held at a time:
  about 9 GB at this scale. An installation that wants less shortens the retention or
  lengthens the interval between full runs; whether a full run should write a row for a result
  that it merely confirmed is an open question for M2.

At 1,000 repositories the same figures are a tenth: 194 MB after the first run, 323 MB after
the second full run.

## What this does not show

- **Real repositories.** The generated ones are a few hundred bytes each, so downloading and
  unpacking cost almost nothing here. [V5](v5-archive.md) measures unpacking on its own.
- **Linux.** The sandbox measured is the macOS one. The Linux mechanism (bubblewrap) has its
  own start-up cost, not yet measured ([V1](v1-os-sandbox.md)).
- **A database on another machine.** Every write here is a local connection.
- **A server sized for production.** PostgreSQL ran with 128 MB of shared buffers; nothing was
  tuned.
