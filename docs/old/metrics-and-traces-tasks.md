# Metrics and traces: tasks and completion conditions

| | |
|---|---|
| **Roadmap entry** | *Metrics and traces* — built, and so no longer in the roadmap. What is left of it there is [the trial against a real backend](../ROADMAP.md#1-toward-a-first-stable-version) (O15). |
| **Builds on** | 0.4.0 |
| **Date** | 2026-12-20 |
| **Status** | Built. Every exit condition holds but O15, which is done by hand, and the half of O13 that needs a cluster. §7 says where what was built differs from what was planned. |

This document was the plan, and is kept as the record of it. What was built is described in
the [specification](../SPEC.md) (§9.5) and in the [operations guide](../operations.md#metrics).

Identifiers do not collide with those of the earlier task documents: exit conditions are
**O**, decisions are **N**, and the task groups have their own prefixes.

## 1. What this is

**The entry.** Prometheus metrics for runs, jobs, the queue, provider budgets and remediation;
OpenTelemetry traces through a run and a job.

**What carries this today.** Everything the metrics would say is already known to the server,
and is read by a person, one run at a time:

| What | Where it is today |
|---|---|
| What a run did: repositories planned, evaluated, carried forward and failed; evaluations by status; errors by kind; requests per connection; the duration of each stage | The run's health record, written once, when the run ends (`GET /api/v1/runs/{id}`) |
| The queue — jobs waiting and in hand — and the workers that are alive | `GET /api/v1/status`, behind a token |
| The remaining hourly budget of a connection | The connection's record (`GET /api/v1/connections`) |
| The state of every fix | The `fix` table (`GET /api/v1/fixes`) |
| What happened, in order | One JSON object per line on standard output, with `run`, `job`, `repository`, `recipe`, `worker`, `connection` |

**What is missing.** Nothing can be watched *while* it happens or *across* runs without
asking the API and keeping the answers; nothing can be alerted on; a number of workers cannot
follow the queue; and where a slow night spent its time — waiting for a token, downloading,
evaluating, waiting on the provider — can only be pieced together from log lines of four
processes.

**In scope.** A metrics endpoint in every process; the metrics of §3; traces of a run, its
stages, its jobs and the provider calls they make, exported over OTLP; trace identifiers on
log lines; the chart, the Kubernetes files and the Compose files; the guides; the tests.

**Not in scope.**

- *Workers scaled on the depth of the queue.* Its own roadmap entry. This work makes it
  possible (O4) and stops there.
- Dashboards, and alert rules kept as files. The guide names what is worth alerting on (DC2).
- Metrics or traces from inside a recipe process. A recipe is measured from outside, by the
  worker; the recipe API gains nothing.
- Metrics of the web UI in a browser, and of `lr` on a developer's machine.
- OpenTelemetry *metrics* and *logs*. Metrics are Prometheus's; logs stay on standard output.

## 2. Decisions to make first

Each is a proposal, for the project's owner to confirm or turn back before the work it
governs begins.

| | Question | Proposal |
|---|---|---|
| **N1** | A library, or none? | **None.** The Prometheus text format is a few dozen lines to write, and OTLP over HTTP with a JSON body is one `POST`. The OpenTelemetry SDK for JavaScript brings a tree of packages of its own — not counted for this plan — after a version that removed twenty-three. First, in RG1, look at whether Bun 1.5 offers either of its own; that was not checked for this plan either. |
| **N2** | Where are metrics served? | **On a port of their own**, `LR_METRICS_PORT`, in every role. Unset: no listener, and nothing is counted. The port of the API is the one an ingress exposes; a `/metrics` there would hand recipe ids and the size of the estate to anyone, or need a token that Prometheus then has to hold. |
| **N3** | Who answers for what is in the database? | Every process counts **what it does itself**. What is a fact of the installation — the queue, the fixes by state, the budgets, the state of the last run — is read from the database when scraped, at most once in ten seconds, and served **only by the scheduler that holds the lease**, so that there is one series and not one per replica. |
| **N4** | Names. | Prefix `lanterna_rubra_`; base units (`_seconds`, `_bytes`); counters end in `_total`. *Decided otherwise by the owner: the prefix is `lr_` (§7).* |
| **N5** | Which labels are allowed? | `role`, `connection`, `recipe`, `stage`, `kind`, `status`, `state`, `outcome`, `mode`. **Never a repository, a run, a job, a commit or a person**: the series would grow with the estate. A test holds this (TS3). *The list grew as the metrics were written (§7).* |
| **N6** | How is a recipe's time told? | A count and a sum of seconds per recipe and status — an average, and a rate of errors, per recipe. **One** histogram of evaluation time without the recipe label. A histogram per recipe is two thousand series per worker at two hundred recipes. |
| **N7** | What is a span? | A run; each of its stages; a job, and within it the wait for a token, the download, and the evaluation of its recipes as one span that counts them; each request to the provider. **No span per recipe**: a full run of 10,000 repositories and 200 recipes is two million. A recipe that errored or timed out is an event on its job's evaluation span. |
| **N8** | Which jobs are exported? | A run and its stages, always. A job's spans are kept in the worker until the job ends, then exported if the job failed, was tried more than once, or falls in the share `LR_TRACE_JOB_RATIO` (default `0.01`). |
| **N9** | How does a trace cross from the scheduler to a worker and to the remediator? | The run's trace context is stored with the run, and a job and a fix carry their parent's — a migration, `0010`. Derived identifiers would need no column, and would collide between two installations that send to one collector. *Built with one column and not four (§7).* |
| **N10** | Settings for traces. | The standard names: `OTEL_EXPORTER_OTLP_ENDPOINT` (unset: nothing is traced), `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` (default `lanterna-rubra`), `OTEL_RESOURCE_ATTRIBUTES`. The role is the attribute `lanterna_rubra.role`. *Built as `lr.role` (§7).* |

## 3. Exit conditions

The work is complete when all of these hold, each by a test unless it says otherwise.

- [x] **O1 — Off by default, and free when off.** With neither `LR_METRICS_PORT` nor an OTLP
  endpoint, a server listens on nothing new, sends nothing, and the scale record of a run is
  what it was within its noise.
- [x] **O2 — Every role answers.** With the port set, each of `api`, `scheduler`, `worker`,
  `remediator` and `all` answers `GET /metrics` in the Prometheus text format, and the format
  is held by a parser of the test's own.
- [x] **O3 — A run can be watched.** During a run of the stand-in estate the metrics say which
  stage it is in, how many jobs wait, are in hand, ended and were given up, and — after it —
  how long each stage took and how it ended. The figures agree with the run's health record.
- [x] **O4 — The queue can be scaled on.** The number of jobs waiting is served by one
  process at a time, survives the loss of that process within one lease, and is zero between
  runs.
- [x] **O5 — A budget can be alerted on.** Per connection: the remaining hourly budget and
  when it resets, the requests made by kind, the seconds spent waiting for the pace and for
  the budget.
- [x] **O6 — Remediation can be watched.** Fixes by state; pull requests opened, merged and
  declined; rejections by reason; whether remediation is paused, in a dry run, or read-only;
  recipes whose `auto` is suspended.
- [x] **O7 — The estate does not multiply the series.** Ten times the repositories gives the
  same number of series (N5).
- [x] **O8 — One trace for one run.** A run of the stand-in estate with the scheduler, two
  workers and the remediator as separate processes arrives at a stand-in collector as a single
  trace: the run, its stages, the sampled jobs under the `evaluate` stage, their steps, and
  the requests to the provider under the step that made them.
- [x] **O9 — A failure is always in the trace.** A job that was given up, and a job that was
  retried, is exported whatever the ratio says; its span carries the error.
- [x] **O10 — A collector that is away costs nothing.** With the endpoint unreachable, slow,
  or answering errors, a run takes what it takes without one; spans are dropped past a bound,
  and a counter says how many.
- [x] **O11 — No secret leaves this way.** The test that plants a secret and searches every
  row and every log line for it searches the metrics page and every exported span too.
  A span holds no token, no file content, no message a recipe returned.
- [x] **O12 — A log line names its span.** Within a span, every line carries `trace` and
  `span`, so that a trace leads to its lines and a line to its trace.
- [ ] **O13 — It installs.** The chart, the Kubernetes files and the Compose files can turn
  both on; with the chart's network policy in force, Prometheus reaches the metrics port and
  nothing else does. *Half done: all three turn both on, and the chart is linted and rendered
  with both on in CI. The rule of the network policy was rendered and not installed.*
- [x] **O14 — It is documented, and the documents are held.** Every metric and every setting
  is in the guides, and a test fails when the two differ.
- [ ] **O15 — Seen in the real thing.** *Not done.* *By hand, recorded under `docs/validations/`:* a
  Prometheus scraping an installation on Kubernetes through a night's run, and a trace of that
  run read in a tracing backend.

## 4. Tasks

### Registry and endpoint

- [x] **RG1 — A registry.** In `packages/server/src/telemetry/`: counters, gauges and
  histograms with fixed label names, declared once, each with its help text; rendering to the
  text format, with escaping. Settles N1.
- [x] **RG2 — The listener.** `LR_METRICS_PORT` in the settings; a second `Bun.serve` that
  answers `GET /metrics` and nothing else, started by every role and stopped with it.
- [x] **RG3 — Nothing when off.** Without the port, the registry handed to the components is
  one whose calls do nothing (O1).
- [x] **RG4 — The process itself.** Start time, resident memory, and build information
  (`version`, `role`, isolation level for a worker) as the conventional metrics.

### The metrics

- [x] **MX1 — Runs** *(scheduler)*. Runs ended, by kind and status; the stage in progress;
  seconds per stage; the time the last run of each kind ended, and how it ended; whether this
  scheduler holds the lease.
- [x] **MX2 — What a run found** *(scheduler, when the run ends)*. From the health record:
  repositories in scope, planned, evaluated, failed and carried forward; findings opened and
  closed; regressions; inconsistencies.
- [x] **MX3 — The queue** *(scheduler with the lease, N3)*. Jobs waiting, in hand and given
  up; the age of the oldest job waiting; workers alive, their slots and their jobs in hand.
- [x] **MX4 — Jobs** *(worker)*. Jobs ended, by outcome; seconds per job and per step — the
  wait for a token, the download, the evaluation; bytes downloaded; attempts; jobs put back,
  by reason.
- [x] **MX5 — Recipes** *(worker)*. Evaluations and seconds, by recipe and status; errors by
  kind; recipe processes that were ended for time or for memory (N6).
- [x] **MX6 — The provider** *(every role that calls it)*. Requests by connection and kind;
  answers by class of status; seconds waited for the pace and for the hourly budget. The
  remaining budget and its reset, per connection and resource *(scheduler with the lease)*.
- [x] **MX7 — Remediation** *(remediator; the states, scheduler with the lease)*. O6 as
  written.
- [x] **MX8 — The API** *(api)*. Requests by route pattern, method and class of status;
  seconds; sign-ins by outcome. The route pattern, never the address.
- [x] **MX9 — The database.** Connections of the pool in use and waiting, per process, as far
  as the driver tells.

### Traces

- [x] **TR1 — Spans.** A span and its context, carried through `await` by
  `AsyncLocalStorage`; W3C trace context in and out; attributes passed through the redactor
  that log lines pass through.
- [x] **TR2 — The exporter.** OTLP over HTTP with a JSON body; batches, a bounded queue, a
  timeout, no retry that could hold work; a flush when the process stops; counters for spans
  exported and dropped (N10, O10).
- [x] **TR3 — Across processes.** Migration `0010`: the trace context of a run, and of the
  job, the fix and the remediation task that belong to it (N9).
- [x] **TR4 — A run.** A span for the run and one for each stage — and, for a run that is
  resumed by another scheduler, the same trace.
- [x] **TR5 — A job.** The spans of N7, kept until the job ends, and the decision of N8.
- [x] **TR6 — A fix.** Generation in the worker and delivery in the remediator, under the
  `remediate` stage of the run that carries the fix.
- [x] **TR7 — The provider.** A span for each request, with the kind, the status and the
  budget it left; the request for a token from a worker to the scheduler carries the context
  over HTTP.
- [x] **TR8 — Log lines.** `trace` and `span` on every line written within a span (O12).

### Deployment

- [x] **DP1 — The chart.** `metrics.enabled` and `metrics.port`; the port on every
  Deployment; a rule of the network policy that admits a namespace and pod selector to it;
  `metrics.serviceMonitor.enabled`, off by default, since its kind exists only where the
  Prometheus operator is installed; `tracing.endpoint` and `tracing.headers`, the latter from
  a Secret; the schema of the values and both CI values files.
- [x] **DP2 — The Kubernetes files and the Compose files.** The settings, commented out.
- [x] **DP3 — The network policy lets traces out.** To the collector's address, and only to
  it. *Nothing to do: the chart's policies limit what reaches the pods and not what the pods
  reach, so the collector is reachable as the provider is.*

### Documentation

- [x] **DC1 — The settings**, in the configuration guide; held by the test that compares it
  with what the server reads.
- [x] **DC2 — "Metrics" and "Traces" in the operations guide.** The table of metrics, held by
  a test against the registry (O14). What is worth alerting on: a run that failed; no run that
  completed in a day; jobs given up; a queue that does not drain; a budget that ran out;
  remediation that turned read-only; a recipe whose `auto` was suspended. How to follow one
  run from a trace to its log lines.
- [x] **DC3 — The specification.** §9.5 becomes health, logs, metrics and traces; the
  settings; the row of the data model for the new columns; the security table gains what
  leaves the installation this way and what does not.
- [x] **DC4 — The roadmap.** The entry is removed; *Workers scaled on the depth of the queue*
  says which metric it stands on.
- [x] **DC5 — Upgrading**, and `SECURITY.md` if what it says of outbound connections changes.

### Tests

- [x] **TS1 — The format.** A parser of the test's own reads the page of every role (O2).
- [x] **TS2 — A run, measured.** O3 to O6, against the stand-in estate.
- [x] **TS3 — Labels.** No label outside N5; no value that is a repository's name; the same
  number of series at ten times the repositories (O7).
- [x] **TS4 — A stand-in collector.** A loopback listener that keeps what it is sent; O8 and
  O9 with the roles as separate processes.
- [x] **TS5 — A collector that fails.** O10: unreachable, slow, answering 500.
- [x] **TS6 — Secrets.** O11, as part of the existing test.
- [x] **TS7 — Cost.** The scale script with both on and with both off; the record under
  `docs/validations/` (O1).
- [x] **TS8 — The chart.** Metrics and tracing turned on in the full values file that CI
  lints and renders.

## 5. Suggested order

1. N1 to N10, confirmed.
2. RG1 to RG4 and TS1: an endpoint that answers with the process's own figures.
3. MX3 and MX1, then MX4 to MX7, with TS2 and TS3: the metrics the entry names.
4. DP1, DP2, DC1, DC2: metrics can be installed and read. **This much can be released on its
   own.**
5. TR1 and TR2 with TS4 and TS5; then TR3, TR4, TR5, TR7; then TR6 and TR8.
6. MX8, MX9, DP3, TS6 to TS8, DC3 to DC5.
7. O15, by hand.

## 6. Needed from the project owner

- The decisions of §2 — above all N1 (no library), N2 (a port of its own) and N9 (a
  migration).
- Whether metrics are released before traces (step 4), or both together.
- For O15: a cluster the product runs on, with a Prometheus and a tracing backend, and the
  memory for both.

## 7. As built

Where what was built differs from the plan above, and why.

| | Planned | Built |
|---|---|---|
| **N4** | Prefix `lanterna_rubra_`. | **`lr_`**, by the owner's decision; the attributes of spans begin with `lr.` to match. |
| **N5** | Nine labels. | Seventeen: `role`, `version`, `isolation`, `connection`, `resource`, `recipe`, `stage`, `step`, `kind`, `status`, `state`, `outcome`, `reason`, `mode`, `route`, `method`, `class`. The build information, the budgets per resource, the steps of a job, the reasons of a wait and the API's routes each needed a name of their own. The rule did not move: none is a repository, a run, a job, a commit or a person, and a test counts the series at ten times the repositories. |
| **N7** | A span names nothing that a label may not. | A job's span carries the repository's full name, as its log lines do. A span is one event and not a series; a trace that does not say which repository it is about answers nothing. The security table of the specification says so. |
| **N9**, **TR3** | Columns for the trace context of a run, a job, a fix and a remediation task. | **One column**, `run.trace`: the context of the run's span. The span of a stage is derived from it and from the stage's name, so a worker that takes a job, and a remediator that delivers a fix, find their parent from the run they already read. What N9 feared of derived identifiers does not arise: the trace's identifier is random, and only what hangs under it is derived. |
| **N10** | The role as `lanterna_rubra.role`. | `lr.role`. |
| **MX6** | Requests by connection. | The requests that read the control repo are counted too, under the connection `(control)`: they are made before any connection is known. |
| **DP1** | A ServiceMonitor that selects the pods. | A ServiceMonitor selects a Service, so the chart adds one — headless, with every pod behind it, serving the metrics port only. |
| **DP3** | An egress rule for the collector. | None: the chart limits no egress. |
| **TS7** | The scale script with both on and off. | Done at a fifth of the estate of the earlier measurements — 2,000 repositories, 100 recipes — twice each: [the record](../validations/metrics-and-traces-cost.md). The script gained `--observed`. |
| **O13** | Prometheus reaching the port under the network policy. | Rendered, not installed. |
| **O15** | A night's run in a real Prometheus and a tracing backend. | Not done: it needs a cluster with both. It is the *Owed* entry of the roadmap. |
