# What metrics and traces cost (O1, TS7)

**Status: measured on one machine, against the fake provider, at a fifth of the estate of the
earlier measurements.** The question is one of difference — the same runs with metrics and
traces off, and on — and not of what the engine can do, which
[the measurement of M3](m3-scale.md) answers.

The raw measurements are [next to this file](metrics-and-traces-cost/). They are reproduced
with

```bash
bun run scale --repos 2000 --recipes 100 --isolation process
bun run scale --repos 2000 --recipes 100 --isolation process --observed
```

## What was measured

| | |
|---|---|
| Machine | Apple M3 Pro, 11 cores, 36 GB, macOS (Darwin 27.2). Everything on the one machine, the measuring process and the collector included. |
| Server | From sources on Bun 1.5.0, as separate processes: one scheduler, one API server, two workers with four jobs each at a time. |
| Isolation | `process`. |
| Database | PostgreSQL 18.7 with its default settings. |
| Estate and catalog | 2,000 generated repositories, 1,940 in scope; 100 recipes; 194,000 pairs. |
| Off | Neither `LR_METRICS_PORT` nor `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| On (`--observed`) | Every process serves its metrics and is read every fifteen seconds, as a Prometheus would; every process sends its spans to a collector on the machine that counts them; one job in a hundred is traced though nothing went wrong with it — the default. |

Each was run twice, in turn: off, on, off, on.

## The runs

Seconds from a run's start to its end, as the run records them.

| Run | Off | Off | On | On |
|---|---|---|---|---|
| First run, full: 1,940 repositories | 57.6 | 56.7 | 58.7 | 56.6 |
| Incremental, nothing changed | 0.5 | 0.5 | 0.5 | 0.5 |
| Incremental, a tenth of the repositories changed | 7.6 | 7.6 | 6.6 | 7.6 |
| Full run on demand | 56.1 | 57.1 | 55.1 | 55.1 |

**Against O1 — the record of a run is what it was within its noise:** it is. The two
measurements with both off differ from each other by a second on a full run, and so do the
two with both on; the four full runs with both on took 55.1 to 58.7 seconds and the four with
both off 56.1 to 57.6. A run's duration is told to the second or so in any case: a scheduler
looks whether the jobs are done once a second.

The API answered a common query in 5 to 8 ms at the median and 17 to 24 ms at the 95th
percentile while a full run was in progress, with both off and with both on. No run logged
an error.

## What was produced

| | |
|---|---|
| Spans received by the collector, over the four runs of a measurement | 624 and 480, in 86 and 65 requests. Some 4,080 jobs ran; at one in a hundred, about forty of them were sent, each with its token, its download, its evaluation and the requests under them, beside the runs and their stages. |
| Spans dropped | None. |
| Series of a worker | 412, of which the evaluations and the seconds of each recipe by status are most: the number follows the catalog — 250 at 50 recipes — and not the estate. |
| Series of the scheduler that leads | 109. |
| Series of the API server | 42. |

## What this does not say

- **Nothing about a real collector or a real Prometheus.** The collector here answers at once
  from the same machine. What a collector that is slow or away costs is held by tests — a run
  takes what it takes without one, and spans are dropped and counted — and was not measured
  at this size.
- **Nothing about `LR_TRACE_JOB_RATIO` set high.** At `1` every job is sent: some eight spans
  a job. The queue of spans is bounded, so the cost is bounded too; it was not measured.
- **Nothing about the estate of the earlier measurements**, 10,000 repositories and 200
  recipes. The work per job does not depend on the size of the estate, and the series do not
  either; it was not run.
