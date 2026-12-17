# M2 scale measurement (Z11, RSV4, SNP5, UPG2, V11)

**Status: measured on one machine, against the fake provider.** As with
[the measurement of M1](m1-scale.md), which this repeats with policies, exemptions, scores and
the web UI's requests added, the numbers describe what the engine itself costs. No real
network, no real repository sizes, no pace of GitHub's — and no organization of this size
exists to measure against ([M2 tasks](../old/m2-tasks.md), §6).

The raw measurements are [next to this file](m2-scale/10000x200.json). They are reproduced
with

```bash
bun run scale --repos 10000 --recipes 200 --policies 50 --exemptions 1000 --workers 4 --concurrency 4 --nights 30 --upgrade
```

## The deployment that was measured

| | |
|---|---|
| Machine | Apple M3 Pro, 11 cores, 36 GB, macOS (Darwin 27.2). Everything on the one machine, the measuring process included. |
| Server | From sources on Bun 1.4.5, as separate processes: one scheduler, one API server, four workers with four jobs each at a time. |
| Isolation | `sandbox` (the macOS mechanism). |
| Database | PostgreSQL 18.7 with its default settings: `shared_buffers` 128 MB, `fsync` and `synchronous_commit` on. |
| Estate | 10,000 generated repositories, each with a `team` (25 of them) and a `tier` (3); 9,699 in scope. |
| Catalog | 200 recipes, as in M1: the 14 standard ones and 186 generated. |
| Policies | 50: one that enforces every recipe everywhere, and 49 that say otherwise for a team, a tier or a topic — ten recipes each, half of them only advised, half with a weight of their own, every fifth policy excluding repositories by a pattern of names. |
| Exemptions | 1,000: nine in ten name one repository, the rest a pattern of names or a team. 30 of them match nothing in scope, and every run said so. |
| Roll-ups | By `team`, `tier` and `topics`, besides the built-in ones: 34 groups. |

1,939,800 (repository, recipe) pairs. What the policies and exemptions made of them: 1,427,192
enforced and 512,608 advisory; 5,729 exempt; 552,861 failing, each an open finding.

## Runs

| Run | Evaluated | Time | Planning | Deriving statuses, findings and scores | The day's snapshot |
|---|---|---|---|---|---|
| First run (full) | 9,699 repositories | 7 min 35 s | 0.3 s | 8.2 s | 0.9 s |
| Next run, nothing changed | 0 | 4.6 s | 2.6 s | 0.4 s | 0.7 s |
| 10% of repositories pushed to | 989 | 51 s | 2.6 s | 1.0 s | 0.8 s |
| Each of 30 further nights, 1% pushed to | 99 | 9.1 – 10.6 s | 2.5 – 2.8 s | 0.4 s | 0.5 – 0.7 s |
| Full run on demand, at the end | 9,699 | 7 min 1 s | 0.3 s | 4.4 s | 0.5 s |

All 34 runs completed. No evaluation ended in `error`, no process logged an error, and the last
full run found no inconsistency.

**Against Z11:**

- *Planning stays under the bound of M1 Y4* (5 minutes): 2.8 seconds at most.
- *Deriving effective statuses, findings, scores and snapshots for a whole run takes under 5
  minutes*: 9.1 seconds for the first run, which derived all 1.9 million pairs, opened 552,861
  findings, scored 9,699 repositories and wrote the day's snapshot. Under 5 seconds for a full
  run that changed nothing.
- **RSV4** — the stage touches what changed: 0.4 seconds on a night with 1% of repositories
  evaluated (19,800 pairs derived), 1.0 second with 10%, against 8.2 for everything.

### V11: how the derivation is done

The question of V11 was whether statuses, findings, scores and snapshots for two million pairs
can be derived by set-based statements in PostgreSQL. **They are not derived that way, and do
not need to be.** What was built for RSV1 and SNP1 works in the server's process:

- Repositories are read a thousand at a time. For each, what its derived columns depend on —
  the policies that match it, the exemptions in effect for it today, the scoring rules — is
  reduced to one key and compared with the key stored at the last derivation. A repository
  whose key is the same, and none of whose results was written since, is passed over. That is
  the whole of a quiet night: 0.4 seconds for 9,699 repositories.
- For the others, their pairs and open findings are loaded, each pair is given its
  enforcement, weight and effective status by the same code `lr` uses, and what changed is
  written back in batches: pairs, transitions, findings opened and closed, the score.
- The snapshots are computed from the stored scores and findings, likewise in the process, and
  written in one transaction.

So the rules are in one place, in TypeScript, rather than once in the engine and once more in
SQL — and the cost at the scale target is the 8 seconds above. The indexes are those of
migration `0002_governance`; nothing was tuned, in the statements or in PostgreSQL.

## The web UI's requests during a run (Z11)

While each run was in progress, the measuring process asked about once a second for what the
two most-used pages ask: the overview (eight requests at once — status, the trend, annotations,
the findings summary, the recipes, the movers, the roll-ups, the lowest-scoring repositories)
and one repository's page (five). A page is counted as answered when the slowest of its
requests has been.

| | Overview: median | 95th percentile | A repository: median | 95th percentile |
|---|---|---|---|---|
| During the first full run (438 samples) | 15 ms | 25 ms | 6 ms | 12 ms |
| During the last full run (392 samples) | 66 ms | 105 ms | 6 ms | 22 ms |
| Worst of the 34 runs — the one with 10% changed (46 samples) | 128 ms | 462 ms | 7 ms | 42 ms |
| With 31 days of snapshots and no run in progress | 39 ms | 40 ms | 2 ms | 2 ms |

Z11 asks for under 500 ms at the 95th percentile while a full run is in progress: 105 ms.

The overview is as slow as its findings summary, which counts every open finding there is —
553,000 here. The first measurement of this showed it: 300 ms at the median during a run and
2 seconds at the 95th percentile in one of them. The query counted findings joined to their
repositories and recipes, one row at a time; it now counts per recipe and looks the recipes up
afterwards (33 ms instead of 79 on an idle machine, and the figures above). It remains the one
request of the overview that grows with the estate; the others are 3 to 60 ms.

The first full run is the fastest because there is nothing to count until it ends: findings
and scores are derived after the evaluations.

## Storage (SNP5, CO6)

| After | Total | `evaluation` | `result_state` | `result_transition` | `finding` |
|---|---|---|---|---|---|
| The first full run | 2,095 MB | 713 | 722 | 517 | 104 |
| The unchanged run and the run with 10% changed | 2,276 MB | 788 | 790 | 517 | 104 |
| 30 more nights at 1% | 2,616 MB | 1,009 | 876 | 517 | 104 |
| A second full run | 2,730 MB | 1,009 | 988 | 517 | 104 |

- **What M2 adds to M1's figures** is the findings — 104 MB for 553,000 of them — and about
  50 MB of `result_state` for the columns that say how each result counts.
- **A full run no longer writes a row per pair** (S16). The second full run evaluated 1.9
  million pairs, found each as stored, and wrote no evaluation record: 114 MB instead of the
  800 MB of M1's measurement — and those 114 MB are not rows but the space that updating
  1.9 million "last verified" times in place leaves behind, which PostgreSQL reuses after
  vacuuming.
- **Snapshots.** One day's snapshot of this estate — a row per repository, per group and per
  recipe — is 3.5 MB, of which the rows per repository are all but 0.15 MB. Measured by
  writing 31 days of them: 108 MB. **A year is about 1.3 GB at 10,000 repositories**, in
  proportion to the number of repositories, whatever changes or does not. Snapshots are not
  pruned.

The 34 runs of the measurement fell on one calendar day, and a day has one snapshot; the 31
days were made by copying that day's snapshot to the thirty days before it, which is what
thirty nights leave.

## Deriving the history at upgrade (UPG2)

At the end, the database was put in the state of an installation from before scores and
findings — no findings, no snapshots, no scores, and its 34 runs spread over 34 days — and
`migrate` was timed deriving the history.

| | |
|---|---|
| Changes of status on record | 1,939,800 |
| Derived | 552,861 findings; a score for each of 9,699 repositories on each of 34 days — 329,766 rows; the figures of 34 groups and 200 recipes for each day |
| Time | 18.4 seconds (13.9 in an earlier measurement of the same) |

The time follows repositories × days: about 18,000 to 24,000 repository-days a second. **A
year of history at 10,000 repositories is 3.65 million repository-days — by this rate, three
to four minutes.** That is an extrapolation from 34 days, not a measurement of a year; and the
history here is the simplest there is, one change per pair. A real one has more changes per
pair, which adds reading but no more rows to write.

## What this does not show

Everything the M1 measurement does not show — real repositories, Linux, a database on another
machine, a server sized for production — and:

- **People.** One client asked for pages, once a second. What many signed-in people cost at
  once was not measured.
- **History in the requests.** During the runs the trends had one day to return. The pages
  were measured with 31 days of snapshots only with no run in progress.
- **Policies that change.** Every night kept the policies and exemptions as they were. A
  change of policy derives every repository it touches again — at most what the first run
  did, 8 seconds — and that was not one of the nights.
- **A browser.** The requests were timed, not the drawing of the page.
