# V4 — Node.js libraries on Bun

**Status: superseded in part (2026-12-16, Bun 1.4.5, macOS arm64).** M1 took both fallbacks of
§11.3 of the first specification: its own queue on `SELECT … FOR UPDATE SKIP LOCKED` instead of pg-boss, and its own
client over `fetch` instead of Octokit. The PostgreSQL driver under Kysely is confirmed by the
server's test suite, which runs against a real PostgreSQL 18. What follows is the record of
what was tried before that decision; the finding about Octokit's GraphQL spacing is one of the
reasons for it.

| Library | Status |
|---|---|
| Octokit | **Confirmed**, with one finding (below) |
| pg-boss | **Not run** — needs a PostgreSQL server |
| PostgreSQL driver under Kysely | **Not run** — needs a PostgreSQL server |

No container runtime was running and no PostgreSQL was installed on the machine M0 was built on,
and creating either was not something to do unasked. The database half stays open.

## Octokit

### What was tried

[`v4-octokit/octokit-on-bun.ts`](v4-octokit/octokit-on-bun.ts): Octokit 5.0.7 against a local
stand-in for the GitHub API (a `Bun.serve` server). It validates the client library on Bun's
runtime — `fetch`, streams, timers, the throttling and retry plugins — not GitHub itself.

| Scenario | Result |
|---|---|
| Cursor-paged GraphQL, 5,000 repositories in 50 pages | Correct; **49 s** |
| Link-header-paged REST, 5,000 repositories in 50 pages, two secondary rate limits injected | Correct; 2.8 s, both rate limits retried after `retry-after` |
| 2,000 content requests, 50 in flight | Correct; 5.2 s |
| A 404 | Surfaces as an error with `status: 404` |

### Finding: GraphQL is spaced one request per second

The 49 seconds are not Bun. Octokit's throttling plugin, on by default, spaces GraphQL requests
about one second apart; with `throttle: { enabled: false }` the same 50 pages take 0.3 s. The
spacing follows GitHub's own guidance for avoiding secondary rate limits and should stay on.

What it means for the design:

- Anything done *per repository* over GraphQL costs a second each: 5,000 repositories would be
  83 minutes. Change detection must batch — on the order of 100 repositories per query, which
  makes it about a minute for 5,000. §8.3 of the first specification lists inventory as paged GraphQL; the signals
  that feed fingerprints (§5.2) must be fetched the same way, in the same queries where possible.
- Per-repository reads that cannot be batched (file contents) should use REST, which the same
  plugin lets run concurrently.

### Decision

Octokit is confirmed for the GitHub provider. The provider keeps Octokit's throttling enabled
and treats GraphQL as a batch interface.

## pg-boss and the PostgreSQL driver — still to run

Procedure, to be run against PostgreSQL 16 or later:

1. **Driver.** `pg` under Kysely: a pool of 20 connections, 60 seconds of sustained mixed
   queries from 50 concurrent tasks, including transactions, `LISTEN`/`NOTIFY`, a 10 MB `jsonb`
   value, and a cancelled query. Compare throughput and error count with the same script on
   Node.js.
2. **pg-boss.** Enqueue 50,000 jobs in batches; consume with 8 worker processes at concurrency
   10; kill one worker mid-run. Every job must complete exactly once or be retried; none lost.
   Record throughput and the behavior of scheduling (`schedule`) and of graceful `stop`.
3. **Outcome.** Each library is confirmed, or replaced by the fallback named in §8.7. of the first specification

Decision criteria: no lost or duplicated jobs, no connection leaks after the run (pool back to
idle), and throughput within 20% of Node.js. A failure on the first two is a blocker; a
throughput gap alone is not.
