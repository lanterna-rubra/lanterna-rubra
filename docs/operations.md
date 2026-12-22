# Operations

How a running installation behaves, how to read what it tells you, and how to size and change
it. For bringing one up, see [Installation](installation.md); for every setting,
[Configuration](configuration.md).

- [What a run does](#what-a-run-does) · [Kinds of run](#kinds-of-run) ·
  [Reading a run](#reading-a-run)
- [When something goes wrong](#when-something-goes-wrong)
- [Roles and deployments](#roles-and-deployments) · [Kubernetes](#kubernetes) · [Isolation levels](#isolation-levels)
- [The provider's rate limits](#the-providers-rate-limits) · [Sizing](#sizing) ·
  [Storage](#storage)
- [Checking a release](#checking-a-release) · [Upgrading](#upgrading) · [Logs](#logs) ·
  [Troubleshooting](#troubleshooting)

## What a run does

A run goes through seven stages. Each is recorded on the run with when it started and finished
and what it did; a run that is interrupted continues from the stage it was in.

| Stage | What happens |
|---|---|
| `catalog` | The control repo is resolved to a commit. If that commit was not built before, its dependencies are installed from the lockfile, every recipe is bundled and the whole catalog is validated. A catalog with any error fails the run here; nothing else changes. |
| `inventory` | Each connection's repositories are listed with their settings, and the organization's members and teams are read. Repositories that disappeared are marked deleted; their results are kept. |
| `plan` | For every repository in scope and every recipe, a fingerprint of what the result depends on is compared with the fingerprint of the stored result. Pairs whose fingerprint is unchanged are **carried forward** without any work. The rest become jobs — one per repository. |
| `evaluate` | Workers take the jobs. A job downloads the repository's default branch at its head commit — only if a stale recipe reads files — evaluates the stale recipes in a separate process, and stores the results. |
| `resolve` | What the control repo's [policies and exemptions](policies.md) make of the stored results: each result's enforcement, weight and the status that counts; results of recipes that no longer apply are retired; findings are opened and closed; scores are computed. Only repositories with new results are visited — or all of them, when policies, exemptions or scoring changed, or an exemption expired. Nothing is evaluated here. |
| `remediate` | Only where a connection can be written to, or a fix was asked for: the state of the installation's open pull requests is read and followed — merged, declined, no longer needed, to be updated ([Fixes](fixes.md#what-happens-to-it-afterwards)) — and a fix this run carries is released for delivery and waited for. On a read-only installation it does nothing and says so. |
| `finalize` | The run's health is computed and stored, and the day's figures are written: every repository's score, every group's, every recipe's compliance. A later run on the same day replaces them. Evaluation records past their retention are removed. |

A result is evaluated again when something it declared to depend on changed: the repository's
head commit (`content`), its settings (`settings`), the organization's members and teams
(`org`), the date (`clock`), the recipe's `ttl` running out (`external`), the recipe itself, a
recipe it depends on, or the repository's attributes. Otherwise it is carried forward. A night
on which nothing changed evaluates nothing and downloads nothing.

**A commit to the control repo counts as a change of every recipe written as code**: the
catalog is built again, and the next run evaluates those recipes everywhere they apply —
whatever the commit changed. Recipes that are documents are evaluated again only where the
document changed. The run after a commit is therefore a longer one, and nothing is wrong
with it.

## Kinds of run

| Kind | Started by | What it evaluates |
|---|---|---|
| `incremental` | The schedule; `lr server run`; `POST /runs` | What changed. |
| `full` | The schedule, when the last full run is `schedule.fullRunEveryDays` old; the first run of a new installation; `lr server run --full` | Everything, ignoring fingerprints. Every result that was about to be carried forward is compared with its fresh evaluation; a difference is a **cache inconsistency**. |
| `rescan` | `lr server rescan <repository>`; `POST /repositories/{id}/rescan` | Every recipe on one repository. |
| `recipe` | `POST /recipes/{id}/run` | One recipe, and the recipes that depend on it, on every repository. |
| `fix` | **Propose fix** in the UI; `lr server fix`; `POST /repositories/{id}/recipes/{recipeId}/fix` | One repository, as far as its head moved; then the [fix](fixes.md) that was asked for is generated, checked and delivered. |
| `campaign` | Beginning or resuming a [campaign](fixes.md#campaigns) | Nothing. It opens that campaign's pull requests at once, at its rate, from the results that are stored. |
| `preview` | `lr preview`; `POST /previews` | One recipe of a catalog built from a ref of the control repo, wherever that catalog applies it. Nothing it finds is recorded ([Rolling out a standard](policies.md#rolling-out-a-standard)). |

One run is in progress at a time. A run that is asked for meanwhile waits. A scheduled run that
comes due while another is still in progress is recorded as `skipped` and not made up for.

## Reading a run

`lr server status`, or `GET /api/v1/runs/{id}`. The `health` of a finished run:

| Field | Meaning |
|---|---|
| `repositories.inScope` | Repositories that are evaluated at all. |
| `repositories.planned` | Repositories that had work to do in this run. |
| `repositories.evaluated` / `failed` | Of those, how many were completed, and how many were given up — see below. |
| `repositories.carriedForward` | Repositories with nothing to do. |
| `pairs` | The same in (repository, recipe) pairs: `total`, `stale`, `carriedForward`, and `retired` — results removed because policies no longer apply the recipe there. |
| `scores` | Repositories `scored`, and `unscored` — in scope, with no enforced recipe that passed or failed. |
| `findings` | Findings `opened` and `closed` by this run, and of those opened, `regressions`. |
| `exemptions` | Exemptions `defined` in the control repo and `active` today; `begun` and `ended` in this run; and `unmatched` — in effect, and matching no repository in scope. Each of those is a warning in the log. |
| `remediation` | What the run did about fixes — see [Remediation](#remediation). |
| `downloads` | Repository archives fetched. |
| `evaluations` | Evaluation records written, by status. |
| `confirmed` | In a full run: results that were evaluated again and found as stored. They are marked as verified and leave no evaluation record. |
| `errors` | Evaluations that ended in `error`, by kind. |
| `suspendedRecipes` | Recipes the circuit breaker stopped. |
| `inconsistencies` | Per recipe, how many carried-forward results a full run or rescan found wrong. |
| `inventoryErrors` | Connections whose inventory could not be read. |
| `apiCalls` | Per connection, requests made to the provider, by kind. |
| `durationsMs` | Time spent per stage. |

A healthy night has `failed: 0`, no `errors`, no `suspendedRecipes` and no `inconsistencies`.

**A cache inconsistency means a recipe's result depends on something it did not declare** —
most often a recipe that reads the date without `clock`, or calls another system without
`external`. The entry names the recipe; fix its `inputs`.

## When something goes wrong

The rule throughout: **one bad thing costs only itself, and a failure never replaces good data
with nothing.**

| What happens | What the installation does |
|---|---|
| A recipe throws, times out or returns nonsense | That evaluation is `error` with the reason; the other recipes of the repository are unaffected. |
| A recipe errors on many repositories | After `circuitBreaker.minSample` evaluations with more than `circuitBreaker.errorRatio` of them errors, the recipe — and what depends on it — is **suspended** for the rest of the run. Its earlier results stay. |
| A repository cannot be downloaded | The job is retried with a growing delay, up to `execution.maxAttempts`. Then the recipes that needed files get `error` of kind `provider`; recipes that read only settings are evaluated all the same. The repository counts as `failed` in the run. |
| A repository is larger than `execution.maxArchiveMb`, or its archive is malformed | The same, without retries. |
| The provider's rate limit is reached | Work on that connection pauses until the limit resets. Nothing fails. |
| A worker dies | Its jobs are taken by other workers once their lease runs out — about a minute. Results already stored are not evaluated again. |
| A worker is asked to stop — scaled down, upgraded, its node drained | It takes nothing more and finishes what it holds. What has not ended after `LR_WORKER_STOP_SECONDS` it gives back, with the attempt it was taken with, and another worker takes it at once. |
| A job kills every worker that touches it | After `execution.maxAttempts` starts it is given up, with `error` of kind `infrastructure`. |
| The scheduler dies | Another scheduler, if one is running, takes over when the lease runs out and continues the run from its current stage. Otherwise the run continues when the scheduler is back. |
| The database is unreachable | Everything waits and retries. No state is kept outside the database. |
| The control repo is invalid | The run fails in `catalog`. The API keeps serving the results of the last good run. |
| The inventory of a connection cannot be read | That connection keeps its previous inventory for this run; the run goes on, and `inventoryErrors` names it. |

## Roles and deployments

`lanterna-rubra` is one executable; its first argument says which part of the server it is.

| Role | What it does | Holds |
|---|---|---|
| `scheduler` | Starts runs and drives them through their stages. Issues repository tokens to workers. | The provider credentials. |
| `worker` | Evaluates repositories. | Nothing but the database address, the shared secret, and the [secrets your recipes declare](#secrets-for-recipes). |
| `api` | Serves the REST API. Never talks to the provider, never runs a recipe. | The API tokens. |
| `remediator` | Everything that concerns a pull request: delivering fixes, reading what became of them, closing and updating them. The only role that writes to repositories. | The provider credentials — or an App of its own, `LR_GITHUB_WRITE_*`. |
| `migrate` | Brings the database schema up to date, then exits. | |
| `all` | Scheduler, worker, remediator and API in one process; migrates at start-up. | Everything. |

Two deployments are provided in [`deploy/compose`](../deploy/compose):

- **`compose.yml`** — one `all` container and PostgreSQL. The place to start.
- **`compose.roles.yml`** — `migrate`, one `scheduler`, any number of `worker`s
  (`--scale worker=N`), one `remediator` and one `api`. The roles share nothing but the
  database; workers also need to reach the scheduler, to ask for tokens. The remediator can be
  given a GitHub App of its own (`LR_GITHUB_WRITE_APP_ID` in `.env`), and left out altogether
  with `--scale remediator=0`: an installation without one writes nothing.
  [With a token in place of the App](github-app.md#without-an-app) it has to be left out: a
  token never writes, and a remediator that is given nothing to write with does not start.

For Kubernetes, [`deploy/kubernetes`](../deploy/kubernetes) holds the same deployment by roles
— see [Kubernetes](#kubernetes) below.

More than one scheduler may run: one leads, the others stand by and take over within about
half a minute if it disappears. The same holds for the remediator. Without a remediator
nothing is written: connections are read-only in effect, and say that this is why. It talks to
the other roles through the database only. More than one `api` process may run behind a load
balancer.

A worker that finds no scheduler to ask for a token — one is being restarted, upgraded or
replaced — keeps asking for two minutes, then puts the repository back without counting an
attempt and takes it again a little later. A run is slower for a scheduler's absence, never
poorer.

Every process answers `GET /healthz` (it is up) and `GET /readyz` (it can reach a database with
a current schema); `lanterna-rubra healthcheck` asks the latter from inside a container.

### Kubernetes

The deployment by roles comes for Kubernetes in two forms that deploy the same thing: a
Deployment for each of `scheduler`, `worker`, `remediator` and `api`, a Service in front of the
scheduler that workers ask for tokens, and a Service in front of the API. PostgreSQL is yours
to provide.

Both read their secrets from one Secret, which you make first:

```bash
kubectl create namespace lanterna-rubra
kubectl -n lanterna-rubra create secret generic lanterna-rubra \
  --from-literal=database-url='postgres://user:password@host:5432/lanterna' \
  --from-literal=internal-token="$(openssl rand -hex 24)" \
  --from-literal=api-tokens="admin:$(openssl rand -hex 24)" \
  --from-file=github-private-key=./github-app.pem
```

| Key of the Secret | Is | Given to |
|---|---|---|
| `database-url` | `LR_DATABASE_URL` | every role |
| `internal-token` | `LR_INTERNAL_TOKEN` | `scheduler`, `worker` |
| `github-private-key` | The App's private key, as a file | `scheduler`, `remediator` |
| `api-tokens` | `LR_API_TOKENS` | `api` |
| `signin-github-client-secret` | `LR_SIGNIN_GITHUB_CLIENT_SECRET`; optional | `api` |
| `github-write-private-key` | The key of the remediator's own App; optional | `remediator` |

#### With Helm

[`deploy/helm/lanterna-rubra`](../deploy/helm/lanterna-rubra) is a chart: an installation is
described by values, and nothing is edited. From version 0.4 every release carries it, in the
registry beside the image and attached to the release.

```yaml
# values.yaml
controlRepo:
  url: https://github.com/your-organization/lanterna-control
github:
  appId: 1234567
existingSecret: lanterna-rubra
```

```bash
helm install lanterna oci://ghcr.io/lanterna-rubra/charts/lanterna-rubra --version 0.8.0 \
  --namespace lanterna-rubra --values values.yaml
```

From a checkout of this repository, `deploy/helm/lanterna-rubra` stands in place of the
address and the version. The chart runs the image of its own version unless `image.tag` or
`image.digest` names another.

| Value | Is |
|---|---|
| `controlRepo.url`, `controlRepo.ref` | The control repo, and the branch, tag or commit to follow. |
| `github.appId`, `github.installationId`, `github.apiUrl` | The GitHub App. |
| `github.write.appId` | An App of its own for the remediator; its key is `github-write-private-key` in the Secret. |
| `azureDevOps.principal.*`, `azureDevOps.writePrincipal.*`, `azureDevOps.loginUrl` | [A service principal](azure-devops.md#a-service-principal) in place of either token: its directory, its application id, and whether it signs in with a certificate. |
| `azureDevOps.enabled`, `azureDevOps.write` | A connection at [Azure DevOps](azure-devops.md): the scheduler is given `azure-devops-token` of the Secret, and with `write` the remediator is given `azure-devops-write-token`. With `enabled`, `github.appId` is no longer required. |
| `existingSecret` | The Secret above. Without it, the chart makes one from `secrets.*` — which puts the secrets in the values, and in what Helm stores of a release. |
| `publicUrl`, `signIn.github.clientId` | [Sign-in](sign-in.md) through GitHub. Who may sign in is written in the control repo. |
| `signIn.users`, `signIn.organizationMembers`, `signIn.sessionIdleMinutes`, `signIn.sessionMaxHours`, `badges`, `scheduler.providerPointsPerMinute`, `azureDevOps.requestsPerMinute`, `remediator.writeRequestsPerMinute`, `remediator.writeRequestsPerHour` | Going: each is now a field of the control repo's `lanterna-rubra.yml` ([Configuration](configuration.md#settings-that-are-now-in-the-control-repo)). A value that is set still holds where the file does not have the field, the notes of an install name it, and from 1.0 none is read. |
| `worker.replicas`, `worker.concurrency` | How many workers, and how many repositories each evaluates at a time. |
| `worker.autoscaling.*` | The number of workers follows the work there is, between a floor and a ceiling. See [scaling workers](#scaling-workers). |
| `remediator.enabled` | `false`: no remediator, and nothing can be written to a repository. |
| `ingress.*` | An Ingress in front of the API. Off: nothing is reachable from outside the cluster. |
| `networkPolicy.enabled` | Workers may connect to the scheduler, anyone to the API, nobody to the other pods. What the pods may connect to is not limited. |
| `migration.beforeUpgrade` | An upgrade migrates first, as a step of its own (see below). On by default. |
| `trialDatabase.enabled` | A PostgreSQL that lives and dies with its pod, for trying it out. |

[`values.yaml`](../deploy/helm/lanterna-rubra/values.yaml) has all of them, with the
resources, the pace limits and the places for a proxy or a node selector. A value that is
missing, misspelled or out of range is refused before anything is installed.

To upgrade, name the new version:

```bash
helm upgrade lanterna oci://ghcr.io/lanterna-rubra/charts/lanterna-rubra --version 0.6.2 \
  --namespace lanterna-rubra --reuse-values
```

Before any pod is replaced, the upgrade brings the database to the new version's schema. If
that fails, the upgrade fails with it and the pods that run are left as they are. A change to
a setting starts again the pods of the roles that read it; a change to a Secret of your own
does not reach the pods by itself — `kubectl rollout restart deployment` does that.

#### With kustomize

[`deploy/kubernetes/base`](../deploy/kubernetes/base) is a [kustomization](https://kustomize.io)
of plain manifests, for whoever would rather read and edit them. Set the control repo and the
App's ID in `config.yaml`, name the version to run in `kustomization.yaml`, and:

```bash
kubectl apply -k deploy/kubernetes/base
kubectl -n lanterna-rubra logs -f deployment/scheduler
kubectl -n lanterna-rubra port-forward service/api 8080:8080
```

#### Things to know

They hold for both forms; the names are those of the manifests, and the chart puts the name
of its release before them.

- **Every pod migrates before it starts**, in an init container. Migrations take turns, so
  nothing has to be ordered by hand; on an upgrade the first new pod brings the schema forward
  — or, with the chart, the upgrade's own step before it.
  Read [Upgrading](upgrading.md) before changing the version.
- **Scale workers** with `worker.replicas` of the chart, or
  `kubectl -n lanterna-rubra scale deployment/worker --replicas=4` with the manifests — or
  have their number [follow the work there is](#scaling-workers). A worker that is deleted
  finishes the repositories in its hands first, and gives back what it cannot finish in time;
  one that is killed loses nothing, since the others take them over.
- **The pods are locked down**: not root, a read-only root file system, no capabilities, no
  token for the cluster's API. The server writes only to an `emptyDir`.
- **What must be reachable from the pods**: the provider, from the scheduler, the workers and
  the remediator; the package registry your control repo's lockfile names, from the
  scheduler; the hosts your recipes declare, from the workers; GitHub's sign-in, from the
  API, when that is on; and the collector of [traces](#traces), from every pod, when one is
  named. Whatever collects [metrics](#metrics) must reach the pods, on their metrics port.
  Where TLS is inspected on the way out, the pods need
  [your organization's certificate authority](#a-certificate-authority-of-your-own).
- **`sandbox` isolation does not work in a pod as it is** (see
  [isolation levels](#isolation-levels)); the manifests run at `process`, where the pod that
  runs recipes holds no key and a recipe process has no network of its own.
- **To try it out**, both forms come with a PostgreSQL that lives and dies with its pod. The
  chart: `trialDatabase.enabled=true`, with the secrets given as `secrets.*` and no
  `databaseUrl` among them. The manifests: `kubectl apply -k deploy/kubernetes/trial`, with
  `postgres://lanterna:lanterna@postgres:5432/lanterna` as the `database-url`.

### Scaling workers

Workers have nothing to do between runs, and a run has work for more of them than the hours
between runs do. Their number can follow the work: up when a run queues its repositories,
down to one — or to none — when it is over. This is off unless switched on, and asks two
things of the cluster that the product does not bring:

- **[KEDA](https://keda.sh)**, which changes the number of workers. Tried with 2.21.
- **A Prometheus that reads the installation's [metrics](#metrics)**, which KEDA asks for the
  number. So `metrics.enabled`, or `LR_METRICS_PORT`, is needed too.

The number is `lr_worker_slots_wanted`: the repositories and fixes a worker holds or could
take *now*. A repository that rests until the provider's budget resets is not counted, nor
one whose connection is paused; one in a worker's hands is, so workers are not taken from
under the last repositories of a run. There is one worker for every `worker.concurrency` of
them, between the floor and the ceiling.

```yaml
# values.yaml
metrics:
  enabled: true
worker:
  replicas: 2            # while the number cannot be read
  autoscaling:
    enabled: true
    minReplicas: 1
    maxReplicas: 10
    prometheus:
      serverAddress: http://prometheus-operated.monitoring:9090
```

With the manifests, the same is a component named by a kustomization of yours, beside its
`resources`; the address of the Prometheus, the floor and the ceiling are in its
`scaledobject.yaml`:

```yaml
# kustomization.yaml
resources:
  - deploy/kubernetes/base
components:
  - deploy/kubernetes/components/worker-autoscaling
```

| Value | Is |
|---|---|
| `minReplicas` | The fewest workers. Default `1`. `0`: none between runs — see below. |
| `maxReplicas` | The most. Default `10`. More workers than the [provider's pace](#the-providers-rate-limits) feeds do nothing. |
| `pollingIntervalSeconds` | With a floor of none: how often the number is read while there is no worker. Default `15`. With workers, Kubernetes reads it every fifteen seconds by itself. |
| `cooldownSeconds` | With a floor of none: how long after there was last work the last worker goes. Default `300`. |
| `scaleDownStabilizationSeconds` | Workers are not taken away faster than what the last so many seconds asked for. Default `300`. |
| `prometheus.serverAddress` | The Prometheus. Required. |
| `prometheus.selector` | Labels that single this installation out, where the Prometheus reads more than one: `namespace="lanterna-rubra"`. |
| `prometheus.authModes`, `prometheus.authenticationRef` | For a Prometheus that asks who is reading: how KEDA says so, and the `TriggerAuthentication` of yours it says it with. |

**A floor of none.** With `minReplicas: 0` there is no worker until there is work, and the
first repository of a run waits for one: for Prometheus to read the number, for KEDA to read
Prometheus, and for a pod to start — nineteen seconds
[where it was tried](validations/worker-autoscaling.md), on a node that had the image, and
longer where a node has to pull it or be added. A nightly run does not
notice. A [preview](recipes.md) or a fix that somebody asked for and is waiting on waits the
same, each time; a floor of one answers those at once.

**A stop costs nothing.** Scaling down stops workers, and not the idle ones first. A worker
that is asked to stop takes nothing more and finishes what it holds; thirty seconds before
its pod would be killed — `LR_WORKER_STOP_SECONDS`, which the chart sets from
`worker.terminationGracePeriodSeconds` — it gives back what has not ended, with the attempt
it was taken with. No repository is given up for having been in the hands of a worker that
was scaled away. `lr_jobs_put_back_total{reason="stopping"}` counts them.

**When the number cannot be read** — Prometheus is away, or no scheduler leads for a moment —
that is not taken for a nought. After three readings that failed there are `worker.replicas`
workers, until it can be read again.

**Turning it on** changes who sets the number of workers, and at that moment Kubernetes sets
it to one until KEDA has read the number. Do it between runs.

To see what it does:

```bash
kubectl -n lanterna-rubra get scaledobject,hpa
```

`ACTIVE` says whether there is work, `FALLBACK` whether the number could not be read. When
workers do not come: that the scheduler serves the number
(`max(lr_worker_slots_wanted)` in your Prometheus), that the address the `ScaledObject`
names is the one KEDA can reach, and the log of the `keda-operator`.

## A certificate authority of your own

The server trusts the public certificate authorities its image carries, and no other. Two
kinds of installation need more:

- **A network that inspects TLS.** A gateway on the way out answers in the name of the server
  you asked for, with a certificate signed by your organization's own authority. Browsers and
  laptops there trust that authority because it was installed on them; a container was given
  nothing.
- **A server of yours with a certificate of your own authority**: a GitHub Enterprise Server,
  a package registry, a service a recipe calls.

Without the authority every request to such a host fails, and says so:

```text
inventory: the certificate of api.github.com is not trusted (SELF_SIGNED_CERT_IN_CHAIN). Where TLS is
inspected on the way, or the server's certificate is of an authority of your own, give this process
that authority's certificates: a PEM file, named in NODE_EXTRA_CA_CERTS
```

The run ends in the stage that asked — `catalog` when the control repo could not be read,
`inventory` otherwise — and the request is not tried again: another try does not make a
certificate trusted.

**What to give.** One PEM file with the authority's certificates — the root, and any
intermediate the gateway does not send — one block after the other. Those who run the
inspection have it. On a Mac that is managed by the organization, the System keychain holds
it, and this writes every certificate of that keychain as one such file:

```bash
security find-certificate -a -p /Library/Keychains/System.keychain > organization-ca.pem
```

The file holds certificates and no key: it is not a secret. What it names is trusted **besides**
the public authorities, not in place of them.

**How to give it.** The process reads the file `NODE_EXTRA_CA_CERTS` names, once, when it
starts. Every role that calls out needs it — the scheduler, the workers and the remediator
for the provider, the scheduler for the package registry, the API for sign-in through GitHub
— so each form of deployment gives it to all of them:

| | |
|---|---|
| Docker Compose | `LR_CA_CERTIFICATES_PATH` in `.env`: the path of the file. An absolute path, or one that begins with `./` and is read from the folder of the Compose file. The same in `compose.roles.yml`. |
| Kubernetes, the manifests | A ConfigMap, `lanterna-rubra-ca`, with the file under `ca.pem`, and the component [`components/ca-certificates`](../deploy/kubernetes/components/ca-certificates/kustomization.yaml) named in your kustomization. |
| Kubernetes, the chart | `--set-file caCertificates.pem=./organization-ca.pem`, and the chart keeps the certificates in a ConfigMap of its own; or `caCertificates.existingConfigMap` for one that holds them already, with `caCertificates.key` where the key is not `ca.pem`. |
| Anything else | Mount the file and set `NODE_EXTRA_CA_CERTS` to where it is. |

```bash
kubectl -n lanterna-rubra create configmap lanterna-rubra-ca --from-file=ca.pem=./organization-ca.pem
```

- **A file that is named and cannot be used stops the start.** The server checks the file
  when it reads its settings: one that is not there, cannot be read or holds no certificate
  is among the problems it lists before it exits. Left to itself the runtime would start
  without it, and every request would fail on a certificate.
- **With Docker Compose, a path that is not there** is made by the container engine, as an
  empty folder: the server then stops with `cannot be read (EISDIR)`. Remove the folder and
  correct the path.
- **A process that was given certificates says so** when it starts: the file, and how many
  certificates it holds.
- **A change to the file needs the processes started again.** The chart does that by itself
  for certificates it keeps; with a ConfigMap of your own, `kubectl rollout restart`.
- **Pulling the image is not the server's to do.** An inspected connection to the image's
  registry is the container engine's, or the cluster's nodes', to be told about.
- **`lr` on a laptop reads the same variable**, where it reaches a provider: `lr run --repo`,
  `lr server`.

## Secrets for recipes

A recipe that calls a service of yours — a quality gate, a service catalog — declares the
secret it authenticates with, by name ([Reference](reference.md#secrets)). You give the value to
the workers, as an environment variable: the secret `QUALITY_TOKEN` is
`LR_SECRET_QUALITY_TOKEN`, or `LR_SECRET_QUALITY_TOKEN_FILE` with the path of a file that
holds it.

- **Workers only.** The `worker` role reads them, and `all`. An `api`, `scheduler` or
  `remediator` that is given one refuses to start.
- **A recipe gets what it declares.** No recipe can ask for a variable that is not under the
  prefix, and none is handed a secret its manifest does not list. `GET /api/v1/recipes` shows
  what each declares, beside the hosts it may call.
- **A secret that is not set** costs only the recipes that declare it: each ends in an error
  that names the variable, on every repository, and the rest of the run is as it was. The
  health of the run counts them among its errors.
- **A changed value** reaches a worker when it starts again.
- **The values are stored and logged nowhere**: they are removed from results, evidence, a
  recipe's logs, the server's own log lines and the text of pull requests, and a fix that
  would write one into a repository is rejected.

With the chart, from a Secret of yours, beside the values you already have:

```yaml
# values.yaml
worker:
  extraEnv:
    - name: LR_SECRET_QUALITY_TOKEN
      valueFrom:
        secretKeyRef: { name: recipe-secrets, key: quality-token }
```

With the manifests, the same `env` entry on the `worker` Deployment; with Docker Compose,
`environment` of the `worker` service — or of the one service, where everything runs in one.
The engine reads no secret store itself: where yours is one, let the platform fill the
variable from it.

What a secret is worth to a recipe that was made hostile: on Linux, recipe code cannot read
the worker's environment, at either [isolation level](#isolation-levels) — but the recipes of
one repository share a process, and one of them can be handed what another declares. And it
can send what it was handed to the hosts a recipe declared, through `ctx.http` — on a system
other than Linux, at `process`, anywhere the network lets it. Give the workers only secrets
you would give the catalog as a whole, scoped to reading.

## Remediation

What the engine writes, it writes as pull requests ([Fixes](fixes.md)). This is what an
operator has to know about it.

**The switch.** `lr server remediation pause --reason "…"`, **Pause everything** on the
Remediation page, or `remediation.paused: true` in the control repo: from that moment no
request that changes anything is made, also by work under way. Runs go on; they evaluate and
follow, and say `paused: true`. `resume` completes what was begun. A pause declared in the
control repo is lifted there and nowhere else.

**The guardrails,** and their defaults — all in `remediation` of
[`lanterna-rubra.yml`](configuration.md):

| | Default | Holds for |
|---|---|---|
| `maxOpenPerRepository` | 3 | Every fix, whoever asked. |
| `maxNewPerRun` | 50 | What a run opens by itself: `auto` and campaigns together. |
| `maxNewPerRecipePerRun` | 20 | The same, for one recipe. |
| A campaign's rate | — | That campaign, in one run. |
| `declineCooldownDays` | 30 | A finding whose pull request a person closed. |
| `declineThreshold`, `declineMinSample` | 0.3, 10 | A recipe's auto mode ([the breaker](fixes.md#when-people-keep-saying-no)). |
| `dryRun` | off | Everything: generated, checked, shown, not delivered. |

`lr server remediation`, and the Remediation page, show what the next nightly run would open
under them, and which limit holds how many back.

**Reading the remediation of a run.** `health.remediation` of `GET /runs/{id}`:

| Field | Meaning |
|---|---|
| `mode`, `connections` | `read-write` when any connection can be written to; per connection the mode in effect and why it is read-only. |
| `paused`, `dryRun` | As the run found them. |
| `reconciled` | The open pull requests, read: `checked`, and of those `merged`, `declined` (closed by a person), `obsolete` (closed by the engine as no longer needed), `updating` (generated again), `takenOver` (a person pushed to the branch), `abandoned`, `held` (something to do, and paused). |
| `settled` | Merged fixes after which the finding closed (`fixed`) or did not (`withoutEffect`). |
| `fixes` | The fixes this run carried, by the state it left them in. |
| `byItself` | In a nightly run and a campaign's: `candidates` — pairs a pull request would be opened for, were there no limits; `not` — failing pairs with a fix that are not candidates, by why; `asked` — what the run opened, for `auto` and for campaigns; `held` — candidates left for a later run, by the limit that held each back; `stopped` — recipes it stopped asking for, because their fix was rejected three times; and `skipped`, with the reason, when it chose nothing at all. |
| `breaker`, `suspended` | Recipes whose auto mode this run suspended or resumed, and all that are suspended now. |
| `campaignsCompleted` | Campaigns the run found nothing left to do for. |
| `left` | Set when the run ended with work still under way, and why — a pause, or no remediator. |

**A declined pull request** is a person saying *not this, not now*. The engine does not argue:
it proposes nothing for that finding by itself for the cool-down, the finding stays open and
keeps counting, and the next step is a conversation, a change to the recipe, or an
[exemption](policies.md#exemptions). Many of them for one recipe is the recipe's problem, which
is what the breaker is for: a recipe whose auto mode was suspended needs its fix or its
description looked at before it is resumed. **Fixes**, with *Pull requests open longest*, is
the other list worth a look now and then: pull requests nobody decided.

**The pace of writing.** The remediator makes at most `remediation.requestsPerMinute` (60) and
`requestsPerHour` (400) requests that create content on one connection — GitHub refuses more
than 80 and 500. Both are fields of the control repo's `lanterna-rubra.yml`, read at every
delivery: a change holds from the run that reads it. A delivery is at least four, so the default limit of a run —
fifty new pull requests — takes three to four minutes of delivering, and a hundred an hour is
what the hourly limit allows. What does not fit waits, and its fix says what for. Reading the
state of the open pull requests costs one request per hundred of them: with 2,000 open, a
night on which nothing happened to any of them spent 1.5 seconds and 23 requests on
remediation, and a run that opened fifty took a little over three minutes, with 56 such
requests in its busiest minute — [measured](validations/m3-scale.md) against a stand-in for
GitHub, not GitHub.

## Isolation levels

Recipes are code, and the repositories they read are not under your control. Each repository is
evaluated in a **separate process** that is started for it and ends with it. At every level:

- the process has **no credentials** — no provider token, no database address — and an empty
  environment;
- it gets the repository's files, settings and organization data **from the worker**, on
  request, and `ctx.http` requests are made by the worker, only to hosts the recipe declares;
- a secret is handed by the worker to the recipe that declares it, on request, and to no other;
- the worker enforces the time limits and stops a process that exceeds its memory limit;
- what a recipe returns is checked, cut to size, and scanned for secrets before it is stored.

What differs is what the operating system lets that process do besides.

| | `process` | `sandbox` |
|---|---|---|
| Open network connections | no, on Linux | no |
| Read the server's environment or memory | no, on Linux | no |
| Read files outside the recipe protocol | no, on Linux with Landlock | system libraries and the executable only |
| Write files | no, on Linux with Landlock | nowhere |
| Start other programs | no, on Linux with Landlock | no |

**`process` is the default,** and what it assumes is that recipes are your organization's own
code, reviewed like the rest of it — as a CI pipeline is. The separate process bounds a
recipe's time and memory and keeps a crash to itself, and it keeps credentials out of a
recipe's reach — on Linux, which is where the image runs, also from recipe code that goes
looking for them:

- every server process closes itself, at start, to the other processes of its user: none can
  read its environment or its memory;
- the recipe process gives up the file system before it is handed a recipe: it can open no
  file — a key given as a file among them — and start no program;
- the recipe process gives up the network before it is handed a recipe: it can create no
  socket, so it opens no connection of its own. A request made with `ctx.http` still works:
  the worker makes it.

All three are done by the processes themselves, need no privilege, and work in a pod as it
is — also under the `restricted` Pod Security Standard. The second needs a kernel with
Landlock: Linux 5.13 or later, with Landlock switched on, which the common distributions do.
The third needs system-call filters, which a node that runs containers has: its runtime
confines every container with the same mechanism. A worker says at start which hold:

```json
{"level":"info","message":"recipe processes open no file, start no program, open no connection, and are closed to each other","files":"landlock 4","network":"seccomp filter on every thread","memory":"not dumpable"}
```

Where the kernel lets a recipe process do less, there is a warning instead for each thing
that is missing, which says what recipe processes can reach, and the worker goes on. Look for
it once on each kind of node.

**What is left of the network at `process`.** On Linux, only `ctx.http`: a hostile recipe, a
dependency of one that was tampered with, or a recipe tricked by a hostile repository can
still send what it was handed — the repository it evaluates, the secrets it declares — to the
hosts the recipe declared under `network`, and nowhere else. Read that list as you read the
recipe's code. A recipe that opened connections of its own, with `fetch` or a client library,
fails there with `EACCES`, as it always did at `sandbox`. On a system other than Linux
`process` does not confine the network at all: restrict what the workers can reach, or use
`sandbox`.

**`sandbox`** is for installations that want more: `LR_ISOLATION=sandbox`. It uses the
operating system's own mechanism: `sandbox-exec` on macOS, and
[bubblewrap](https://github.com/containers/bubblewrap) on Linux, where the process runs in new
namespaces with no network, a read-only view of the system libraries and the executable, and
no capabilities. A worker that is told to use `sandbox` and cannot — bubblewrap is missing, or
is not allowed to create namespaces — **refuses to start** and says why; it never falls back
silently.

Things to know:

- **In a container, `sandbox` usually needs a change to the container's security settings.**
  bubblewrap creates user namespaces, which Docker's default seccomp profile does not permit.
  The image contains bubblewrap; whether it works under your runtime's settings is shown at
  start-up. This combination has not been validated by the project yet
  ([validation V1](validations/v1-os-sandbox.md)).
- **On Linux the sandbox does not stop a recipe from forking copies of itself.** The copies are
  as confined as the original, and the memory and time limits apply to all of them together.
- **The memory limit is enforced by the worker**, which measures the process a few times a
  second. A recipe can exceed it briefly before it is stopped.
- **The recipes of one repository share one process.** The sandbox protects the installation
  from recipes, not recipes from each other.
- **Building the catalog** installs the control repo's dependencies in the scheduler, exactly as
  the lockfile lists them and without running any package's install scripts. The scheduler's
  own network access is not restricted by the server; if the registry must be the only
  reachable host, enforce that in your network.

Set `execution.isolation: sandbox` in `lanterna-rubra.yml` to make the control repo insist: a
worker at `process` then refuses its jobs.

## The provider's rate limits

GitHub limits an App installation in two ways, and the server respects both without being told.

**Per hour.** An installation may make 5,000 requests an hour, plus 50 for each repository and
each organization member beyond twenty, up to 12,500; GraphQL has a budget of the same size in
points.[^limits] The server reads the remaining budget from every response. When it runs out,
work on that connection pauses until the hour's window starts afresh, then continues; the run
record shows the requests made, and the connection shows the state of its budget.

**Per minute.** GitHub also allows no more than 900 "points" a minute, where a read costs 1 and
a write 5.[^limits] Evaluating a repository costs 6: creating its token (a write) and
downloading its files (a read). The scheduler therefore hands out tokens at a measured pace —
`pacePerMinute` of the connection in the control repo, 700 when it is not written. This is what bounds a large run:

| | Requests | At the default pace |
|---|---|---|
| Inventory of 10,000 repositories | 200 GraphQL queries of 2 points each, 100 requests for attributes, a handful for members and teams | about 15 minutes: GitHub answers in about 90 ms per repository |
| Evaluating one repository | 1 token + 1 download = 6 points | 116 repositories a minute |
| A night with 1,000 changed repositories | 1,000 + 1,000 | 9 minutes |
| A full run of 10,000 repositories | 10,000 + 10,000 | 86 minutes |

Every run begins with the inventory, so its time is added to each of the others — also to a
night on which nothing changed.

A full run of 10,000 repositories makes 10,000 downloads. An installation with that many
repositories has the maximum hourly budget of 12,500 by GitHub's rule, and the per-minute pace
spreads the downloads at about 7,000 an hour, so the run fits without pausing. Should an
hourly budget run out all the same, the run pauses until the next hour and then continues.

Repositories whose stale recipes read only settings are never downloaded and cost nothing here.

With several schedulers, the pace applies to each; only the leading one hands out tokens in
practice, since workers are pointed at one address.

**Azure DevOps** counts its limit in units of its own, and shows nothing of it until a caller
comes near. The server paces a connection there in requests — fetching a repository takes
three — at the connection's `pacePerMinute`, 600 when it is not written: two hundred
repositories a minute. Whatever is set, a delay the service asks for is waited out, and when it says nothing
remains the connection pauses until it says otherwise, while the others go on. A run's
`apiCalls` counts the requests by kind. In [the trial](validations/azure-devops.md) a run of
17 repositories made 72, and 4,500 requests in a minute drew no word from the service; lower
the pace if a run is told to wait.

[^limits]: [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
    and [for the GraphQL API](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api),
    as published in December 2026. GitHub does not publish a limit for creating installation
    tokens specifically; the server treats it as any other write.

## Sizing

How long a run takes is decided by two things, and for a GitHub organization of any size the
first one wins.

**The provider's pace.** With a GitHub App, at the default pace, the server fetches 116
repositories a minute. That is the ceiling however many workers there are.

| Repositories with something to evaluate | Time |
|---|---|
| 100 (a quiet night in a large organization) | a minute |
| 1,000 | 9 minutes |
| 10,000 (a full run) | 86 minutes |

**The engine.** Measured against a stand-in for GitHub that answers immediately, on one
11-core laptop that also ran PostgreSQL, with four workers of four jobs each, 200 recipes in
the catalog, 50 policies and 1,000 exemptions ([the record](validations/m2-scale.md); and
[without policies](validations/m1-scale.md)):

| | |
|---|---|
| Evaluating a repository | about 22 a second: 1,300 a minute |
| A night on which nothing changed, 10,000 repositories | 5 seconds, no downloads |
| A night with 1% changed | 9 to 11 seconds |
| A night with 10% changed | 51 seconds |
| A full run of 10,000 repositories × 200 recipes | 7 to 7.5 minutes |
| Deciding what is stale among 2 million results | under 3 seconds |
| Applying policies and exemptions, findings and scores: everything; on a night with 1% changed | 8 seconds; 0.4 seconds |
| An API request during a full run | 5 ms median, 14 ms at the 95th percentile |
| The overview page's requests during a full run | 66 ms median, 105 ms at the 95th percentile |
| A repository page's requests during a full run | 6 ms median, 22 ms at the 95th percentile |
| Starting the sandbox process of a job | about 60 ms |

So the engine is some eleven times faster than GitHub lets it fetch, and what follows from
that is simple:

- **One `all` container is enough** for an organization of thousands of repositories. Its four
  job slots already evaluate faster than the pace allows on repositories of ordinary size.
- **Add workers when recipes are slow or repositories are large**, not when there are many
  repositories. A job holds a slot for as long as it downloads, unpacks and evaluates one
  repository; if that takes a few seconds, sixteen slots keep up with the pace, and more are
  idle. `lr server status` shows which it is: jobs waiting for a slot (`queued` stays high while
  `active` equals the number of slots), or for the provider (`active` stays below the number
  of slots while `queued` drains at the pace).
- **Memory:** a worker needs its own 150 MB or so, plus what the recipes of each job in
  progress use — bounded by `execution.memoryLimitMb` per job, and in practice a small part of
  it. Unpacking does not hold the repository in memory: a 2 GB archive is unpacked with 70 MB
  ([the record](validations/v5-archive.md)).
- **Disk:** a worker holds, under `LR_WORK_DIR`, the unpacked repositories of the jobs in
  progress and nothing else. Size it as slots × the largest repository you evaluate;
  `execution.maxArchiveMb` bounds the latter.
- **The scheduler and the API server** are small: a few hundred megabytes of memory, and CPU
  only while a run is planned.

The measurements are of one machine and of small generated repositories; treat them as an
order of magnitude. The start-up cost of the Linux sandbox has not been measured yet.

## Storage

PostgreSQL holds everything. Measured at 10,000 repositories × 200 recipes, which is 1.9
million results, with 50 policies and 1,000 exemptions
([the record](validations/m2-scale.md#storage-snp5-co6)):

| | Size |
|---|---|
| After the first full run | 2.1 GB |
| Each night with 1% of repositories changed | + 11 MB |
| Each night on which nothing changed | the day's snapshot and the run's own record |
| Each day's snapshot, whatever happened | + 3.5 MB: 1.3 GB a year |
| Each later full run | about 100 MB of space that is reused, and no rows |

The size follows the number of results — repositories × recipes — so 1,000 repositories with
the same catalog need a tenth of it.

What the tables are, in order of size:

| Table | Holds | Grows with |
|---|---|---|
| `result_state` | The current result of every (repository, recipe) pair, with its evidence and how it counts. | Repositories × recipes. Updated in place. |
| `evaluation` | One record per evaluation whose outcome was news: status, duration, the recipe's log lines. | What changes. Rows older than `retention.evaluationDays` (default 90) are removed at the end of every run. |
| `result_transition` | One row for every time a result changed status. The history. | Changes of status. Never pruned: it is what past states are reconstructed from. |
| `finding` | One row for every stretch of time a recipe failed on a repository. | Failures that begin. Never pruned. |
| `repo_score_daily`, `rollup_daily`, `recipe_daily` | The day's snapshot: the score of every repository, the figures of every group and every recipe. | Days × repositories. Never pruned: they are the trends. |
| `repository`, `catalog_version`, `run`, `job` and the rest | Inventory, catalogs, runs, and one small row per repository a run evaluated. | Slowly: about 5 MB for a full run of 10,000 repositories. |

**What a full run stores.** A full run evaluates every pair again. For a result it finds as it
was stored it writes no evaluation record: it marks the result as verified
(`evaluated_at`), and the run's health counts it as `confirmed`. A record is written for a
result that changed, ended in an error, or whose recipe logged something — and for everything
in the first run. So the weekly full run costs time and no storage; what remains to watch is
the snapshots, which grow by the size of the estate every day and are kept.

`retention.evaluationDays` bounds the evaluation records: they are diagnostic (how long an
evaluation took, what the recipe logged), and neither the current results nor their history
depend on them.

Plan for PostgreSQL's ordinary overhead on top: `result_state` is updated in place, which
leaves space that autovacuum reclaims for reuse rather than returning it to the disk.

Back up the database as any PostgreSQL database. Nothing else is state: workers and schedulers
can be discarded and started afresh at any time. A database that is lost can also be rebuilt
by a full run — current results come back; the history of when they changed does not.

## Checking a release

From version 0.4, what a release ships can be checked before it is run, with GitHub's command
line. Each check answers only if the image, the chart or the file was built by the project's
release workflow, from the commit of the release.

```bash
# The container image, by tag or by digest:
gh attestation verify oci://ghcr.io/lanterna-rubra/lanterna-rubra:0.8.0 --repo lanterna-rubra/lanterna-rubra

# The Helm chart:
gh attestation verify oci://ghcr.io/lanterna-rubra/charts/lanterna-rubra:0.8.0 --repo lanterna-rubra/lanterna-rubra

# A file downloaded from the release — the chart, a package, the bill of materials:
gh attestation verify lanterna-rubra.cdx.json --repo lanterna-rubra/lanterna-rubra
```

What is inside the server is listed in a bill of materials attached to the release, in
CycloneDX: `lanterna-rubra.cdx.json`. In the image the server is one compiled file, so a
vulnerability scanner is given the bill of materials beside the image. That it is the
workflow's own account of that image is attested too:

```bash
gh attestation verify oci://ghcr.io/lanterna-rubra/lanterna-rubra:0.8.0 --repo lanterna-rubra/lanterna-rubra \
  --predicate-type https://cyclonedx.org/bom
```

The npm packages, `lr` among them, carry the registry's own provenance, which it shows on the
page of each version.

`SHA256SUMS`, attached to every release, covers all of its files. To run the image in a
network that cannot reach the registry, copy it by digest into a registry of your own; the
attestations stay verifiable against that digest.

## Upgrading

Stop the processes, run `lanterna-rubra migrate` with the new version, start the new version
(`all` migrates by itself at start-up). A process refuses to start against a database whose
schema is behind, and says so. A run that was in progress continues from the stage it was in.

[Upgrading](upgrading.md) has the steps in full, and what the move to a version with policies
and scores does with the history that is already stored.

## Logs

Every process writes one JSON object per line to standard output: `time`, `level`, `message`,
and whatever identifies the subject — `run`, `job`, `repository`, `recipe`, `worker`,
`connection` — and, where [traces](#traces) are on, the `trace` and `span` the line was
written in. To follow one run: filter on `run`. Tokens and keys are removed from everything
that is logged or stored, and a recipe's own output is kept with its evaluation record
(`GET /evaluations`), not in the server's log.

## Metrics

Set `LR_METRICS_PORT` — `9464` is the port Prometheus exporters use by convention — and the
process serves `GET /metrics` on that port, in the text format Prometheus reads. The port is
apart from the one the process serves people and workers on, answers nothing else, and asks
for no token: publish it to whatever collects metrics and to nothing else. Without the
setting there is no such port and nothing is counted.

With the chart:

```yaml
# values.yaml
metrics:
  enabled: true
  serviceMonitor:
    enabled: true        # where the Prometheus operator runs
```

Every pod then serves the port, a Service without an address of its own —
`<release>-metrics` — has all of them behind it, and with `networkPolicy` on, `metrics.scrapeFrom`
says who may read. With Compose, set `LR_METRICS_PORT` in `.env`; the port is reachable by what
shares the containers' network and is not published to the host.

Collect from **every** process. Each says what it did itself — a worker its jobs, the API its
requests. What is a fact of the installation and not of one process — the queue, the run in
progress, the budgets, the fixes — is said by one process only, **the scheduler that leads**,
which reads it from the database when it is asked, at most once in ten seconds. A scheduler
that stands by says none of it, so there is one series of each however many replicas run: sum
over the schedulers, or take the maximum, and nothing is counted twice.

No label names a repository, a run, a job, a commit or a person: the number of series
depends on the recipes, the connections and the routes, and not on the size of the estate.
A counter starts from zero whenever its process starts, as Prometheus expects. Requests for
the control repo, which is fetched before any connection is known, are counted under the
connection `(control)`.

| Metric | Type | Labels | From | Meaning |
|---|---|---|---|---|
| `process_start_time_seconds` | gauge | — | every role | When the process started, in seconds since the epoch. |
| `process_resident_memory_bytes` | gauge | — | every role | Resident memory of the process, in bytes. Recipe processes are not counted. |
| `process_cpu_seconds_total` | counter | — | every role | Processor time the process has used, user and system, in seconds. |
| `lr_build_info` | gauge | `version`, `role`, `isolation` | every role | Always 1. The version, the role of the process and, where it runs recipes, the isolation level. |
| `lr_database_connections` | gauge | `state` | every role | Connections of this process's pool to the database: in_use, idle, and waiting — queries waiting for one. |
| `lr_spans_exported_total` | counter | — | every role | Spans the collector accepted. |
| `lr_spans_dropped_total` | counter | `reason` | every role | Spans that were not exported: queue_full, or export_failed — the collector did not answer or refused. |
| `lr_scheduler_leader` | gauge | — | scheduler | 1 while this scheduler holds the lease, 0 while it stands by. |
| `lr_runs_total` | counter | `kind`, `status` | scheduler | Runs that ended, by kind and by how they ended: completed, failed, or skipped because another was still in progress. |
| `lr_run_stage_seconds` | summary | `kind`, `stage` | scheduler | Time the stages of runs took, in seconds, from the start a stage recorded to its end. |
| `lr_findings_total` | counter | `outcome` | scheduler | What runs did to findings: opened, closed, regressed. |
| `lr_inconsistencies_total` | counter | — | scheduler | Results that were carried forward and did not match their re-evaluation in a full run. |
| `lr_run_stage_in_progress` | gauge | `stage` | the scheduler that leads | 1 for the stage of the run in progress, 0 for every other stage. All 0 between runs. |
| `lr_last_run_finished_timestamp_seconds` | gauge | `kind`, `status` | the scheduler that leads | When the last run of a kind ended with a status (completed, failed), in seconds since the epoch. |
| `lr_last_run_repositories` | gauge | `state` | the scheduler that leads | Repositories of the last full or incremental run that completed: in_scope, planned, evaluated, failed, carried_forward. |
| `lr_jobs` | gauge | `status` | the scheduler that leads | Jobs of the run in progress: queued, active, done, dead (given up). All 0 between runs. |
| `lr_jobs_oldest_queued_seconds` | gauge | — | the scheduler that leads | How long the oldest job that could be taken has been waiting, in seconds. |
| `lr_workers` | gauge | — | the scheduler that leads | Workers that reported in the last two minutes. |
| `lr_worker_slots` | gauge | — | the scheduler that leads | Jobs those workers can hold at once, together. |
| `lr_worker_active_jobs` | gauge | — | the scheduler that leads | Jobs and fixes those workers held when they last reported. |
| `lr_worker_slots_wanted` | gauge | — | the scheduler that leads | Jobs and fixes a worker holds or could take now: what a number of workers is scaled on. Zero between runs. |
| `lr_jobs_started_total` | counter | `kind` | worker | Jobs this worker took: first, or retry for a job that was started before. |
| `lr_jobs_ended_total` | counter | `outcome` | worker | How the jobs this worker took ended: completed, given_up, put_back, or lost to another worker. |
| `lr_jobs_put_back_total` | counter | `reason` | worker | Jobs put back to be taken again, by reason: pace, budget, scheduler, content, sandbox, error, stopping. |
| `lr_job_seconds` | histogram | — | worker | Time from taking a job to letting go of it, in seconds. |
| `lr_job_step_seconds` | histogram | `step` | worker | Time the steps of a job or of a fix took, in seconds: token, download, evaluate; for a fix, generate and verify. |
| `lr_download_bytes_total` | counter | — | worker | Bytes of repository content written to this worker's disk. |
| `lr_recipe_evaluation_seconds` | summary | `recipe`, `status` | worker | Evaluations of a recipe and the time they took, in seconds, by the status they found. |
| `lr_recipe_errors_total` | counter | `recipe`, `kind` | worker | Evaluations that ended in an error, by recipe and kind of error. |
| `lr_recipe_processes_ended_total` | counter | `reason` | worker | Recipe processes this worker ended: time, or memory. |
| `lr_provider_requests_total` | counter | `connection`, `kind` | every role that calls the provider | Requests sent to the provider, by connection and kind of request. |
| `lr_provider_responses_total` | counter | `connection`, `class` | every role that calls the provider | Answers of the provider by class of status: 2xx, 3xx, 4xx, 5xx, or failed for a request that got none. |
| `lr_provider_wait_seconds_total` | counter | `connection`, `reason` | every role that calls the provider | Seconds work was held back for the provider: pace — the installation's own per-minute budget — or budget, the provider's. |
| `lr_provider_budget_remaining` | gauge | `connection`, `resource` | the scheduler that leads | What is left of a connection's budget at the provider, as last reported, by resource. |
| `lr_provider_budget_limit` | gauge | `connection`, `resource` | the scheduler that leads | The size of that budget. |
| `lr_provider_budget_reset_timestamp_seconds` | gauge | `connection`, `resource` | the scheduler that leads | When that budget is full again, in seconds since the epoch. |
| `lr_fixes` | gauge | `state` | the scheduler that leads | Fixes by the state they are in. |
| `lr_remediation_paused` | gauge | — | the scheduler that leads | 1 while writing is paused, by the control repo or by an operator. |
| `lr_remediation_dry_run` | gauge | — | the scheduler that leads | 1 while remediation.dryRun is on: fixes are generated and nothing is delivered. |
| `lr_connection_writable` | gauge | `connection` | the scheduler that leads | For a connection declared read-write: 1 while it can be written to, 0 while it is read-only in effect. |
| `lr_recipe_auto_suspended` | gauge | `recipe` | the scheduler that leads | 1 for a recipe whose auto mode is suspended. Absent for every other recipe. |
| `lr_fixes_generated_total` | counter | `outcome` | worker | How generating a fix ended: verified, dry_run, rejected, not_needed, failed, put_back. |
| `lr_fix_rejections_total` | counter | `reason` | worker | Fixes rejected, by reason: stopped, threw, not_verified, no_change, not_a_file. |
| `lr_remediator_leader` | gauge | — | remediator | 1 while this remediator holds the lease, 0 while it stands by. |
| `lr_deliveries_total` | counter | `outcome` | remediator | How attempts to deliver a fix ended: open, postponed, failed, not_needed, dry_run, abandoned. |
| `lr_pull_requests_total` | counter | `outcome` | remediator | What became of pull requests: opened, updated, merged, declined, obsolete, abandoned, taken_over. |
| `lr_http_requests_total` | counter | `route`, `method`, `class` | every role | Requests answered, by the pattern of the route — never the address — the method and the class of status. |
| `lr_http_request_seconds` | histogram | — | every role | Time it took to answer a request, in seconds. |
| `lr_signins_total` | counter | `outcome` | api | Sign-ins by outcome: signed_in, refused, failed, expired, cancelled. |

`lr_run_stage_seconds` and `lr_recipe_evaluation_seconds` are a sum and a count: the average
is one divided by the other. The three histograms have buckets from 10 milliseconds to ten
minutes.

### What to alert on

| When | An expression for it |
|---|---|
| A run failed | `increase(lr_runs_total{status="failed"}[1h]) > 0` |
| No run completed in a day and a half | `time() - max(lr_last_run_finished_timestamp_seconds{status="completed"}) > 129600` |
| Repositories were given up in the last run | `max(lr_last_run_repositories{state="failed"}) > 0` |
| The queue does not drain | `max(lr_jobs_oldest_queued_seconds) > 900` |
| There is work for workers and none reports, for ten minutes | `max(lr_worker_slots_wanted) > 0 and max(lr_workers) == 0`, with `for: 10m` — with a floor of no workers, none for a minute is how a run begins |
| No scheduler leads | `sum(lr_scheduler_leader) == 0` |
| The provider's budget ran out | `increase(lr_provider_wait_seconds_total{reason="budget"}[15m]) > 0` |
| A connection declared read-write cannot be written to | `min(lr_connection_writable) == 0` |
| A recipe's `auto` mode was suspended | `max(lr_recipe_auto_suspended) == 1` |
| A recipe errs more than it used to | `sum by (recipe) (increase(lr_recipe_errors_total[1d])) > 20` |
| Recipe processes are ended for memory | `increase(lr_recipe_processes_ended_total{reason="memory"}[1d]) > 0` |
| Spans are being dropped | `increase(lr_spans_dropped_total[15m]) > 0` |

The thresholds are a place to start; an estate that is evaluated in ten minutes and one that
takes the night want different ones. `lr_jobs{status="queued"}` is also the number to scale
workers on.

## Traces

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to a collector of yours and every process sends it spans, as
OTLP over HTTP with a JSON body, to `<endpoint>/v1/traces` — the OpenTelemetry Collector, and
whatever else speaks OTLP. `OTEL_EXPORTER_OTLP_HEADERS` carries a key where the collector asks
for one. Without the setting nothing is traced and no connection is made. With the chart:

```yaml
# values.yaml
tracing:
  endpoint: http://otel-collector.observability:4318
```

and the headers, if any, as the key `otlp-headers` of the Secret.

**A run is one trace**, whichever processes took part in it and however many schedulers it
passed through:

```
run full                                  scheduler
├─ stage catalog                          scheduler
│  └─ provider content.archive            the control repo
├─ stage inventory, plan
├─ stage evaluate
│  └─ job                                 worker, one for a repository
│     ├─ token                            the worker asks the scheduler
│     │  └─ token issue                   scheduler, over HTTP
│     ├─ download
│     │  └─ provider content.archive
│     └─ evaluate                         recipe errors as events, by recipe and kind
├─ stage resolve
├─ stage remediate
│  ├─ fix generate                        worker: token, download, generate, verify
│  ├─ fix deliver                         remediator, with every request that wrote
│  └─ pull requests reconcile             remediator
└─ stage finalize
```

Not every job is sent. A job that **failed, was put back for a failure or was tried again**
is always sent, whole; of the jobs that went well a share is, `LR_TRACE_JOB_RATIO`, one in a
hundred unless set otherwise — a night of ten thousand repositories that went well is not ten
thousand traces' worth of news. Runs, stages and fixes are always sent.

A span says which run, job, fix, recipe, connection and repository it is about, how long it
took, the kind and status of a request to the provider and what it left of the budget, and
the kind of an error. It never carries a token, an address or body of a request, the content
of a file, or what a recipe printed; and everything it does carry passes through the same
redaction as a log line, so the value of a secret for recipes does not leave this way either.
Every span is marked with the role (`lr.role`), the version and the process that sent it.

Sending never holds work back. Spans wait in a queue of at most 4,096 and go in batches;
a collector that is slow is given five seconds, one that is away is not tried again, and
what could not be sent is dropped and counted in `lr_spans_dropped_total`. The log says so at
most once a minute. A process that is asked to stop sends what it still holds first.

### From a trace to the log, and back

Every log line written within a span carries `trace` and `span`. From a span that looks
wrong, filter the logs of every process on its `trace` — or on `span` for that step alone.
From a run, the line `run started` of the scheduler's log carries both `run` and `trace`:
that is the trace to open.

## Troubleshooting

| Symptom | Where to look |
|---|---|
| A run fails with `the certificate of … is not trusted` | TLS is inspected on the way out, or the server asked has a certificate of your own authority: give the processes [that authority](#a-certificate-authority-of-your-own). |
| A run stays in `evaluate` | `lr server status`: are there workers? Is the queue moving? A connection paused for its rate limit shows in `GET /connections`. |
| Many `error` results of kind `provider` | The run's `apiCalls` and the worker logs for `repository`: the App may have lost access, or repositories exceed `execution.maxArchiveMb`. |
| Many `error` results of kind `infrastructure` | The worker logs. With "isolation level" in the message: the worker's level is below what the control repo requires. |
| A recipe is in `suspendedRecipes` | `GET /evaluations?recipeId=<id>&status=error` shows the error and the recipe's own log output. |
| A result looks stale | `lr server rescan <repository>`. If the fresh result differs, the run's `inconsistencies` names the recipe whose `inputs` are incomplete. |
| Results differ from `lr run` on a checkout | A checkout has untracked files and no settings; the server sees a commit. Compare with `lr run --repo <url>`, which evaluates exactly what the server does. |
| Nothing happens at night | `GET /runs?status=skipped`: an earlier run may still have been in progress. `GET /catalog-versions/<latest>` shows the schedule in force. |
