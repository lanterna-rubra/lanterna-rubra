# Workers that follow the work (S7, S8, S9)

**Status: tried by hand on one single-node cluster, against GitHub, with connections that
only read.** The questions were whether a run that begins with no worker is carried out, what
that costs it, whether a worker taken away in the middle of a run costs a repository
anything, and what happens when the number cannot be read.

## What it ran on

| | |
|---|---|
| Machine | Apple M3 Pro, 11 cores, 36 GB, macOS (Darwin 27.2). The cluster in a virtual machine of 2 CPUs and 6 GB. |
| Cluster | k3s, Kubernetes 1.35.0, one node. |
| Server | An image built from this change, installed from the Kubernetes manifests of `deploy/kubernetes/trial` with the component `deploy/kubernetes/components/worker-autoscaling`: one scheduler, one remediator, one API server, workers of four jobs each at a time. Isolation `process`. Metrics on. |
| Autoscaler | KEDA 2.21.2, installed from its Helm chart with its defaults. |
| Prometheus | 3.17.0, reading every pod of the installation every 15 seconds, found by their port named `metrics`. Not through the chart's ServiceMonitor. |
| Estate | An organization on GitHub: 144 repositories in scope. Every run below is a full run, which evaluates all of them. |
| The `ScaledObject` | As the component has it — read every 15 seconds, 300 seconds before the last worker goes, a worker for every four of `lr_worker_slots_wanted`, two workers while it cannot be read — with a ceiling of four workers, which is what the machine has room for. |

Times are from a script that asked the cluster, Prometheus and the API every two seconds, so
each is good to about two seconds.

## A run from none (S7)

Floor 0. No worker existed when the run was asked for.

| Moment | Seconds from the one before |
|---|---|
| The run is asked for | — |
| Its 144 jobs are queued — after the catalog and the inventory, which need no worker | 35 |
| Prometheus has the number: 144 | 6 |
| KEDA asks for four workers | 11 |
| Jobs are in the hands of workers | 2 |
| The run ends: 144 planned, 144 evaluated, none failed | 86 |
| The workers go from four to one | 244 |
| The last worker goes | 60 |

**From the first job queued to the first job taken: 19 seconds.** The node had the image; a
node that has to pull it, or a cluster that has to add a node, takes that much longer. The
last full run before it, on two workers that were always there, has the same figures —
144 planned, 144 evaluated, none failed — and took 98 seconds from start to end against the
136 of this one, which had four workers and the wait for them.

Every job of the run ended on its first attempt.

Through the run the number fell well below the jobs still queued — 3 with 39 queued, at one
point. Those were jobs resting for the [pace](../operations.md#the-providers-rate-limits) at
which repositories are fetched: not work a worker could take, and not counted. More workers
would have done nothing for them.

## Workers taken away in the middle of a run (S8)

Floor 1. So that a stop would find work in hand that it could not finish, workers were told
to give back after one second (`LR_WORKER_STOP_SECONDS=1`) — the repositories of this estate
are evaluated in a few seconds, and with the default of 90 every one of them would simply
have been finished.

The run began on the one worker; KEDA brought them to four as the jobs were queued. With four
ready and thirteen jobs in hand, two of the four pods were deleted.

| | |
|---|---|
| Each of the two workers | Logged `shutting down` on the signal, and a second later that it gave back one job; it was gone six seconds after the signal. |
| The Deployment | Replaced the two pods; the new workers joined the run. |
| The run | Completed: 144 planned, 144 evaluated, none failed, 114 seconds. |
| The jobs | All 144 ended on their first attempt — the two that were given back among them. |

`lr_jobs_put_back_total{reason="stopping"}` was not seen in Prometheus: a worker that is gone
six seconds after it counted is, more often than not, gone before it is read again. The
workers' own lines are the record.

## The number cannot be read (S9)

Floor 0, no worker, no run. Prometheus was stopped.

| Moment | Seconds from the one before |
|---|---|
| Prometheus is stopped | — |
| The `ScaledObject` says `Fallback`, and a worker is asked for; then two | 58 |
| A run is asked for, with two workers ready | 19 |
| The run ends: 144 planned, 144 evaluated, none failed | 102 |
| Prometheus is started again | 2 |
| The `ScaledObject` no longer says `Fallback` | 25 |

So with the number unreadable there were two workers — the number set by hand — and not
none, from a standing start. The two stayed after the run for as long as Prometheus was away.

## Not tried

- The chart's `ScaledObject`, installed. It was rendered, and is the same object as the
  component's, which a test holds.
- A cluster of more than one node, and one that adds nodes for the workers.
- A Prometheus that asks who is reading (`prometheus.authModes`).
- A repository that takes longer to evaluate than a worker is given to stop in, on a cluster.
  The tests do that with a recipe that takes two and a half seconds and a worker given a
  fifth of one.
- A fix given back by a worker that stops, on a cluster. The tests do.
- Two schedulers: the moment in which neither leads, and the number is nobody's to say.
