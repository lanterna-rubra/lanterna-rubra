# V7 — The planner at two million pairs

**Status: passed** on the deployment recorded in [the scale measurement](m1-scale.md).

## Question

Every run decides, for every (repository, recipe) pair, whether the stored result still stands
(§5.2 of the first specification). At the scale target that is two million decisions a night. Can they be made in
minutes, in a PostgreSQL that nobody tuned, and can the results of a full run be written fast
enough not to be what bounds it?

## Measured

10,000 repositories (9,699 in scope) × 200 recipes = 1,939,800 pairs. PostgreSQL 18.7,
`shared_buffers` 128 MB, durability on. One scheduler process.

| Planning | Time |
|---|---|
| The first run: nothing stored yet, every pair is stale | 0.2 s |
| A night on which nothing changed: 1,939,800 pairs compared, none stale | 2.3 s |
| A night with 1% of repositories changed (30 of them measured) | 2.3 – 2.7 s |
| A night with 10% changed: 197,800 pairs stale, 989 jobs created | 2.3 s |
| A full run, which does not compare | 0.1 s |

| Writing results | |
|---|---|
| A full run: 1,939,800 results, their history and their evaluation records | 4,400 pairs a second, from four workers, sixteen jobs at a time |
| Size of `result_state` with one row per pair | 668 MB: about 345 bytes a row, evidence included |

Exit condition Y4 asks for planning under 5 minutes; it takes under 3 seconds.

## Why it is cheap

- What a fingerprint takes from the recipe — its digest and parameters — is computed once per
  recipe when the catalog is loaded. What remains per pair is one hash over a few short
  strings.
- It reads repositories in pages of 2,000 and, for each page, the fingerprints and statuses of
  their stored results — never evidence.
- A pair whose fingerprint is unchanged and whose result was conclusive produces no write at
  all, so a quiet night writes nothing but the run's own record.
- A job is one row per repository, naming its stale recipes; the queue never holds two
  million of anything.
- All results of one repository are written in one transaction, in one statement per table.

## Decision

The design of §5.2 of the first specification stands as it is. Nothing needs partitioning, caching or a second
store at this scale.

What the measurement did show is on the storage side, not the planning side: a full run writes
an `evaluation` row for every pair, about 700 MB each time. That is recorded, with its
consequence for retention, in [the scale measurement](m1-scale.md#storage-st5).
