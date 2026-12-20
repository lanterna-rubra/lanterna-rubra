# Workers scaled on the depth of the queue: tasks and completion conditions

| | |
|---|---|
| **Roadmap entry** | *Workers scaled on the depth of the queue* — built, and so no longer in the roadmap. What is left of it there is [what was not tried](../ROADMAP.md#1-toward-a-first-stable-version). |
| **Builds on** | `main` after *Metrics and traces* — the version after 0.4.0 |
| **Date** | 2026-12-20 |
| **Status** | Built. Every exit condition holds; S7 to S9 were done by hand, on one single-node cluster. §7 says where what was built differs from what was planned. |

This document was the plan, and is kept as the record of it. What was built is described in
the [specification](../SPEC.md) (§13.2) and in the
[operations guide](../operations.md#scaling-workers); the trial is
[recorded](../validations/worker-autoscaling.md).

Identifiers do not collide with those of the earlier task documents: exit conditions are
**S**, decisions are **K**, and the task groups have their own prefixes.

## 1. What this is

**The entry.** The Helm chart deploys a number of workers that is set by hand. An autoscaler
in the chart reads the depth of the queue and brings workers up for a run and down to few —
one, or none — between runs.

**What carries this today.**

| What | Where it is today |
|---|---|
| The number of workers | `worker.replicas` of the chart, `replicas` of the Kubernetes files; changed by hand |
| The jobs of the run in progress, by status | `lr_jobs{status}`, served by the scheduler that leads, read from the database at most once in ten seconds |
| Workers alive, their slots, their jobs in hand | `lr_workers`, `lr_worker_slots`, `lr_worker_active_jobs`, the same way |
| A worker that is asked to stop | It takes nothing more, gives back a job that waits for a token, and finishes the rest. Kubernetes waits `terminationGracePeriodSeconds` — 120 — and kills it |
| A worker that is killed | Its jobs are taken again once their lease runs out, each one attempt poorer; after `execution.maxAttempts` a job is given up |

**What is missing.** Three things, and only the first is the autoscaler.

1. *Something that changes the number.* Nothing reads the metric.
2. *A number that says what a worker would do.* `lr_jobs{status="queued"}` is not it:

   | What it does | What scaling on it would do |
   |---|---|
   | Counts a job that rests — an hour, when the provider's budget ran out | Keeps every worker up through the hour, with nothing to take |
   | Does not count a job in a worker's hands | Reads zero while the last jobs are evaluated, and takes the workers from under them |
   | Does not count a fix that waits to be generated — and one can wait outside any run, when the remediator asks for a fix again | With no worker, the fix waits for the next night |

3. *A stop that costs nothing.* A job may take `execution.jobTimeoutSeconds` — 600 — and a
   worker is given 120 seconds to stop. Today that meets a job only when somebody scales down
   or upgrades in the middle of a run. An autoscaler removes workers in every run, and does
   not choose the idle ones: a long job would lose an attempt to it, and after three be given
   up — a repository failed by the scaling and not by anything of its own.

**In scope.** The number to scale on; a worker's stop that gives back what it cannot finish;
the autoscaler in the chart and in the Kubernetes files; the guides; the tests; a trial in a
cluster, recorded.

**Not in scope.**

- Scaling the scheduler, the remediator or the API. One of each does the work; a second is
  for availability.
- Compose. Nothing there changes a number of containers by itself.
- The nodes of the cluster. Whether a cluster adds a node for the workers is the cluster's.
- Installing KEDA or Prometheus. The chart uses the ones the cluster has (K1, K2).
- A change to how jobs are queued or taken.

## 2. Decisions to make first

Each is a proposal, for the project's owner to confirm or turn back before the work it
governs begins.

| | Question | Proposal |
|---|---|---|
| **K1** | What changes the number of workers? | **KEDA**, through a `ScaledObject` the chart renders, off by default. KEDA 2.21 is tested with Kubernetes 1.34 to 1.36. *Not taken:* the autoscaler of Kubernetes with a metrics adapter — it does not go below one; the scheduler changing its own Deployment — the process that holds the App's key would hold a right over the cluster too, and the server would know of Kubernetes. |
| **K2** | Where does KEDA read the number? | **From the operator's Prometheus**, which already reads the installation; the chart is given its address. *Not taken:* KEDA reading the scheduler's page itself, which needs no Prometheus — only the scheduler that leads serves the number, so with two schedulers every other reading is empty, and it is untried; KEDA asking the database — a credential for the database, and a query over tables that are nobody's contract, in the hands of something outside the product. |
| **K3** | What is the number? | A gauge of its own, **`lr_worker_slots_wanted`**: the jobs and fixes a worker holds or could take *now*. A job that is queued and due, of a run in progress, on a connection that is not paused; a job in a worker's hands, lease run out or not; a fix that is requested and due; a fix being generated. Zero between runs. Served as the queue is — by the scheduler that leads. `lr_jobs` stays what it is. |
| **K4** | How many workers for a number? | The number divided by `worker.concurrency`, rounded up, between a floor and a ceiling. A worker holds `concurrency` jobs at a time, so this is one slot for each. |
| **K5** | The floor. | `worker.autoscaling.minReplicas`, default **1**; **0** is allowed. With none, the first job of a run waits for a worker to be started — a minute or two (S7 measures it) — and so does a preview or a fix that a person asked for and waits on. |
| **K6** | How does a stop cost nothing? | The worker is told how long it has: **`LR_WORKER_STOP_SECONDS`**, default 90, which the chart sets from the grace period less thirty seconds. A job or a fix that has not ended by then is ended, and given back **with its attempt**. *Not taken:* a grace period as long as the longest job — two numbers in two repositories that must agree, and pods that take eleven minutes to go. |
| **K7** | When the number cannot be read? | **Not zero.** An empty answer is an error and not a nought; after three failed readings the workers are set to `worker.replicas` — the number that was set by hand — until the number can be read again. |
| **K8** | How fast? | Read every 15 seconds; go to none 300 seconds after the number was last above zero; go down, above one, as Kubernetes does by default — no faster than what the last 300 seconds asked for. All three are values of the chart. |
| **K9** | The Kubernetes files. | A kustomize component beside `base`, which adds the `ScaledObject` and takes `replicas` out of the worker's Deployment. |

## 3. Exit conditions

The work is complete when all of these hold, each by a test unless it says otherwise.

- [x] **S1 — Off by default, and nothing changes when off.** Without
  `worker.autoscaling.enabled` the chart renders what it rendered before, and a worker with no
  `LR_WORKER_STOP_SECONDS` stops as it did within the default.
- [x] **S2 — The number is what a worker would do.** Through a run of the stand-in estate:
  above zero whenever a worker that asked would be given a job or a fix, or holds one; zero
  when the run ended. Held case by case — a job that rests for the budget, a connection that
  is paused, a job whose worker was killed, a fix asked for outside a run, a preview.
- [x] **S3 — One series.** Served by the scheduler that leads and by no other process, and
  again within one lease after that scheduler is lost.
- [x] **S4 — A stop costs nothing.** A worker that is asked to stop while it holds a job that
  outlasts `LR_WORKER_STOP_SECONDS` ends by itself before the time is over; the job is queued
  again with the attempts it had, another worker takes it, and the run ends with the results
  of a run in which nothing was stopped. The same for a fix being generated.
- [x] **S5 — The chart.** With autoscaling on: a `ScaledObject` for the worker's Deployment
  with the floor, the ceiling, the query and the fallback of K7; no `replicas` in that
  Deployment; `LR_WORKER_STOP_SECONDS` set from the grace period. The chart refuses, saying
  why, when metrics are off, when no Prometheus is named, and when the floor is above the
  ceiling. The schema of the values holds all of it.
- [x] **S6 — The Kubernetes files.** The component builds over `base` and over `trial`, and
  what it builds says what the chart renders.
- [x] **S7 — A run from none.** *By hand, in a cluster with KEDA and a Prometheus.* With the
  floor at 0 and no worker: a run is started; workers appear; the run completes with the
  figures of the same run on workers set by hand; the workers are gone again. Recorded: how
  long from the run's start to the first job taken, and from its end to no worker.
- [x] **S8 — A run from one, to the ceiling and back.** *By hand.* With the floor at 1 and an
  estate large enough to ask for the ceiling: no job was given up, and none lost an attempt
  to a stop — `lr_jobs_put_back_total` says why each was put back.
- [x] **S9 — The reader fails.** *By hand.* Prometheus is stopped in the middle of a run: the
  workers go to `worker.replicas`, and the run completes.
- [x] **S10 — The documents agree.** The specification describes it and the roadmap no longer
  lists it; the table of metrics in the operations guide has the gauge, held by the test that
  compares it with the registry; the setting is in the configuration guide, held by the test
  that compares it with what the server reads.

## 4. Tasks

### The number

- [x] **SG1 — What a worker could take, said once.** The conditions under which `claimJob`
  and `claimFix` give a job or a fix, as one piece of the store that both they and a count
  are written from — so that the count cannot say "nothing" while a claim would succeed.
- [x] **SG2 — The gauge.** `lr_worker_slots_wanted` in the registry, with its help text; read
  with the installation's other figures, by the scheduler that leads, at most once in ten
  seconds (K3).

### A worker's stop

- [x] **WK1 — The setting.** `LR_WORKER_STOP_SECONDS` in the settings; refused when it is not
  a number above zero.
- [x] **WK2 — A stop with an end.** When the time is over: the recipe processes of what is
  still in hand are ended, each job is put back with its attempt, each fix likewise, and the
  worker leaves as it does today — its row removed, a line logged that says how many it gave
  back.
- [x] **WK3 — Counted.** `lr_jobs_put_back_total{reason="stopping"}`; a job given back this
  way is not a failure, and its spans are exported by the ratio like any other.

### The chart

- [x] **HL1 — Values.** `worker.autoscaling`: `enabled`, `minReplicas`, `maxReplicas`,
  `pollingIntervalSeconds`, `cooldownSeconds`, `scaleDownStabilizationSeconds`, and
  `prometheus` — `serverAddress`, a `selector` for a Prometheus that reads more than one
  installation, and the name of a `TriggerAuthentication` of the operator's for one that asks
  who is reading. The schema; both values files of CI.
- [x] **HL2 — The `ScaledObject`.** One trigger, of type `prometheus`:
  `max(lr_worker_slots_wanted)`, a threshold of `worker.concurrency` for each worker, an empty
  answer taken as an error; the fallback of K7; the behaviour of K8.
- [x] **HL3 — The Deployment.** No `replicas` when autoscaling is on — an upgrade in the
  middle of a run must not set the number back — and `LR_WORKER_STOP_SECONDS` always.
- [x] **HL4 — Refusals.** The three of S5, as messages of the chart.
- [x] **HL5 — The notes** shown after an install say what scales the workers, and on what.

### The Kubernetes files

- [x] **KU1 — The component.** `deploy/kubernetes/components/worker-autoscaling`: the
  `ScaledObject`, and a patch that removes `replicas` from the worker (K9).
- [x] **KU2 — The setting**, in `base`, as the other optional ones are.

### Documentation

- [x] **DG1 — "Scaling workers" in the operations guide.** What the cluster must have; the
  values; what a floor of none costs; how to watch it — the number, the workers alive, the
  `ScaledObject`; what to do when workers do not come.
- [x] **DG2 — Alerts.** *A run is in progress and no worker reports* becomes *work is wanted
  and no worker reports for ten minutes*, on the new gauge: with a floor of none, no worker
  for a minute is how a run begins.
- [x] **DG3 — The setting and the metric**, in the configuration guide and in the table of
  metrics.
- [x] **DG4 — The specification.** How workers are scaled; what a worker does when it is
  asked to stop; the setting; the limit — where it was tried, and where not.
- [x] **DG5 — The roadmap.** The entry is removed. *Metrics and traces against a real backend*
  says what S7 to S9 settled of it — a Prometheus that reads an installation — and what they
  did not.
- [x] **DG6 — The chart's README and "Upgrading".**

### Tests

- [x] **TT1 — The number, case by case** (S2), and with two schedulers (S3).
- [x] **TT2 — A claim and the count agree.** At every step of a run of the stand-in estate:
  when the count is zero, a claim gives nothing.
- [x] **TT3 — A stop, with the roles as processes** (S4): a recipe that outlasts the time, a
  worker sent the signal, a second worker that finishes the run.
- [x] **TT4 — The chart** (S5, S1) and **the component** (S6), in the tests that render them.
- [x] **TT5 — The trial** (S7 to S9), by hand, recorded under `docs/validations/`.

## 5. Suggested order

1. K1 to K9, confirmed.
2. SG1, SG2, TT1, TT2: the number is served. Nothing reads it yet.
3. WK1 to WK3, TT3: a stop costs nothing. **This much is worth having without an
   autoscaler** — it is what an upgrade in the middle of a run needs too.
4. HL1 to HL5, KU1, KU2, TT4.
5. TT5, by hand; what it finds goes back into the defaults of K8.
6. DG1 to DG6.

## 6. Needed from the project owner

- The decisions of §2 — above all K1 and K2 (the feature asks the cluster for KEDA and a
  Prometheus), K3 (a metric of its own), K5 (the default floor) and K6 (a change to how a
  worker stops, and a setting).
- For S7 to S9: a cluster the product runs on, with KEDA and a Prometheus, and the memory for
  both. KEDA is three pods of its own.

## 7. As built

The decisions were confirmed as proposed. What differs from the plan:

| | Planned | Built |
|---|---|---|
| **K3** | A job in a worker's hands counts, "lease run out or not". | A job whose worker let its lease run out counts while it *can be taken again* — the condition of a claim, word for word. On a paused connection it cannot, and is not counted until the pause is over. |
| **K8, HL1** | The number is read every 15 seconds. | That is KEDA's reading while there is no worker, and matters only with a floor of none. With workers, Kubernetes reads the number itself, every 15 seconds by its own default. |
| **HL1** | The name of a `TriggerAuthentication`. | That, and `prometheus.authModes` beside it: KEDA wants to be told how to say who it is, not only with what. |
| **S1** | The chart renders what it rendered before. | It does, but for one variable: every worker is given `LR_WORKER_STOP_SECONDS`, set from its grace period. |
| **S2** | A preview, as a case of its own. | Not a case of its own: a preview is a run in progress, and its jobs are counted by that condition. |
| **WK2** | What is in hand is ended. | Its recipe processes are ended, which is noticed at once. A download is not interrupted: the worker waits five seconds after it gave back, and leaves. The job is another worker's by then. |
| **TT3** | A stop, with the roles as processes. | In the test's own process, as the other tests of a worker's stop are. The signal, and a worker's process leaving on it, were seen in the trial (S8). |
| **S8** | An estate large enough to ask for the ceiling. | A ceiling of four — what the machine has room for — which 144 repositories ask for. A stop that finds work it cannot finish was made by giving workers one second to stop in: this estate's repositories are evaluated in a few seconds. |

Found in the trial, and written into the guide:

- Turning autoscaling on takes `replicas` out of the worker's Deployment, and at that moment
  Kubernetes sets it to one, until KEDA has read the number. It is a thing to do between runs.
- With the number unreadable and no worker, KEDA brought the workers to `worker.replicas` in
  under a minute. The fallback holds from a standing start.
- The number falls far below the queue while jobs rest for the provider's pace. That is K3
  doing what it was chosen for: more workers would have had nothing to take.
