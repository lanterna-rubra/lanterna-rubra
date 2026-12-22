# Configuration reference

A server is configured in two places:

- **The environment** of each process: where the database and the control repo are, and the
  secrets. This is everything a process needs before it can read anything else.
- **`lanterna-rubra.yml`** in the control repo: everything about what is evaluated, when and
  within which limits. It is versioned and reviewed like the recipes next to it.

## Environment variables

A variable marked *secret* may also be given as `<NAME>_FILE`, the path of a file that holds the
value — the way container platforms mount secrets.

| Variable | Roles | Meaning |
|---|---|---|
| `LR_DATABASE_URL` *(secret)* | all | **Required.** The PostgreSQL database: `postgres://user:password@host:5432/database`. |
| `LR_CONTROL_REPO` | `all`, `scheduler` | **Required.** The control repo: the URL of a repository in a connected organization, or a directory. |
| `LR_CONTROL_REF` | `all`, `scheduler` | Branch, tag or commit of the control repo to follow. Default: its default branch. |
| `LR_GITHUB_APP_ID` | `all`, `scheduler`, `remediator` | The GitHub App's ID. See [GitHub App](github-app.md). |
| `LR_GITHUB_PRIVATE_KEY` *(secret)* | `all`, `scheduler`, `remediator` | The App's private key, in PEM. |
| `LR_GITHUB_INSTALLATION_ID` | `all`, `scheduler`, `remediator` | Optional. Skips looking the installation up. |
| `LR_GITHUB_TOKEN` *(secret)* | `all`, `scheduler` | A token to use instead of an App. For trials. |
| `LR_GITHUB_WRITE_APP_ID` | `all`, `remediator` | Optional. A second GitHub App, used for writing alone: with it, the key that can open pull requests is on the remediator's machine and nowhere else. Without it the remediator writes as the App above. |
| `LR_GITHUB_WRITE_PRIVATE_KEY` *(secret)* | `all`, `remediator` | The private key of that App, in PEM. |
| `LR_GITHUB_WRITE_INSTALLATION_ID` | `all`, `remediator` | Optional. Skips looking its installation up. |
| `LR_GITHUB_API_URL` | any | Overrides the GitHub API address for every connection. For testing against a stand-in; a GitHub Enterprise Server is named per connection in `lanterna-rubra.yml`. |
| `LR_AZURE_DEVOPS_TOKEN` *(secret)* | `all`, `scheduler`, `remediator` | The personal access token Azure DevOps is read with: inventory, policies, teams and content, for every connection of that provider. A worker is handed it for the job it holds. |
| `LR_AZURE_DEVOPS_WRITE_TOKEN` *(secret)* | `all`, `remediator` | The personal access token that writes to Azure DevOps: branches and pull requests. Without it a connection there is read-only, whatever it declares. No other role may be given it. |
| `LR_AZURE_DEVOPS_TENANT_ID` | `all`, `scheduler`, `remediator` | In place of `LR_AZURE_DEVOPS_TOKEN`, a service principal of Microsoft Entra ID: the directory (tenant) it is of. See [Azure DevOps](azure-devops.md#a-service-principal). One kind of credential at a time. |
| `LR_AZURE_DEVOPS_CLIENT_ID` | `all`, `scheduler`, `remediator` | The principal's application (client) id. |
| `LR_AZURE_DEVOPS_CLIENT_SECRET` *(secret)* | `all`, `scheduler`, `remediator` | The principal's client secret. This, or a certificate. |
| `LR_AZURE_DEVOPS_CERTIFICATE` *(secret)* | `all`, `scheduler`, `remediator` | In place of a secret: the principal's certificate and its private key, in PEM. Given as a file, `LR_AZURE_DEVOPS_CERTIFICATE_FILE`. |
| `LR_AZURE_DEVOPS_WRITE_TENANT_ID` | `all`, `remediator` | In place of `LR_AZURE_DEVOPS_WRITE_TOKEN`, the service principal that writes: its directory. No other role may be given it. |
| `LR_AZURE_DEVOPS_WRITE_CLIENT_ID` | `all`, `remediator` | Its application (client) id. |
| `LR_AZURE_DEVOPS_WRITE_CLIENT_SECRET` *(secret)* | `all`, `remediator` | Its client secret. This, or a certificate. |
| `LR_AZURE_DEVOPS_WRITE_CERTIFICATE` *(secret)* | `all`, `remediator` | Its certificate and private key, in PEM. Given as a file, `LR_AZURE_DEVOPS_WRITE_CERTIFICATE_FILE`. |
| `LR_AZURE_DEVOPS_LOGIN_URL` | `all`, `scheduler`, `remediator` | Where Microsoft Entra ID is, in place of `https://login.microsoftonline.com`: for a directory of another cloud. |
| `LR_AZURE_DEVOPS_URL` | any | Where Azure DevOps is, in place of `https://dev.azure.com`. For testing against a stand-in. |
| `LR_API_TOKENS` *(secret)* | `all`, `api` | **Required.** The tokens the API accepts: `name:token`, separated by commas or line breaks. Each token has at least 16 characters. The name appears in the audit log. |
| `LR_PUBLIC_URL` | `all`, `api` | The address people reach the server at, without a path: `https://lanterna.example.com`. **Required** for sign-in through GitHub. Behind a proxy it is also what tells the server which origin its own pages have. |
| `LR_SIGNIN_GITHUB_CLIENT_ID` | `all`, `api` | Switches sign-in through GitHub on: the GitHub App's *Client ID* — not its App ID. See [Signing in](sign-in.md). |
| `LR_SIGNIN_GITHUB_CLIENT_SECRET` *(secret)* | `all`, `api` | A client secret of the same App. Required together with the client id. |
| `LR_INTERNAL_TOKEN` *(secret)* | `scheduler`, `worker` | **Required** for these roles. The secret a worker presents to the scheduler when it asks for a repository token. At least 16 characters. |
| `LR_BROKER_URL` | `worker` | **Required.** Where a scheduler listens, for example `http://scheduler:8080`. |
| `LR_SECRET_<NAME>` *(secret)* | `all`, `worker` | The secret `<NAME>`, for the recipes that declare it. Any number of them. See [secrets for recipes](operations.md#secrets-for-recipes). |
| `LR_HOST` | any | Address to listen on. Default `0.0.0.0`. |
| `LR_PORT` | any | Port to listen on. Default `8080`. |
| `LR_WORKER_CONCURRENCY` | `all`, `worker` | Repositories evaluated at a time by this process. Default `4`. |
| `LR_WORKER_STOP_SECONDS` | `all`, `worker` | How long a worker that is asked to stop goes on with the repositories and fixes in its hands. What has not ended by then is given back, with its attempt, for another worker to take. Default `90`; set it some thirty seconds under the time the process is given before it is killed. See [scaling workers](operations.md#scaling-workers). |
| `LR_ISOLATION` | `all`, `worker` | How recipe code is confined: `process` (default) or `sandbox`, which adds the operating system's sandbox. See [isolation levels](operations.md#isolation-levels). |
| `LR_WORK_DIR` | any | Directory for downloaded repositories and catalog builds. Default: a directory under the system's temporary directory. |
| `LR_LOG_LEVEL` | any | `debug`, `info` (default), `warn` or `error`. |
| `NODE_EXTRA_CA_CERTS` | any | A PEM file of certificate authorities to trust besides the public ones: for a network that inspects TLS, or a server with a certificate of your own authority. Read once, when the process starts; one that cannot be read or holds no certificate stops the start. See [a certificate authority of your own](operations.md#a-certificate-authority-of-your-own). |
| `LR_METRICS_PORT` | any | Switches [metrics](operations.md#metrics) on: the process serves `GET /metrics` on this port, apart from `LR_PORT`, without a token. Unset: no such port, and nothing is counted. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | any | Switches [traces](operations.md#traces) on: the address of a collector that takes OTLP over HTTP, such as `http://collector:4318`. Unset: nothing is traced, and nothing is sent anywhere. |
| `OTEL_EXPORTER_OTLP_HEADERS` *(secret)* | any | Headers for that collector, where it asks for a key: `name=value`, separated by commas. |
| `OTEL_SERVICE_NAME` | any | The name the spans carry. Default `lanterna-rubra`. |
| `OTEL_RESOURCE_ATTRIBUTES` | any | More to say of every span, `name=value` separated by commas: `deployment.environment=production`. |
| `LR_TRACE_JOB_RATIO` | `all`, `worker` | The share of jobs whose spans are sent though nothing went wrong with them, from `0` to `1`. Default `0.01`. A job that failed or was tried again is always sent. |

A `worker` or `api` process that is given GitHub credentials refuses to start. They belong to
the scheduler and the remediator alone, and the credentials for writing (`LR_GITHUB_WRITE_*`)
to the remediator. The client id and secret of sign-in are another matter: they open no
repository, and the `api` role is where they belong.

Secrets for recipes (`LR_SECRET_*`) belong where recipes run: an `api`, `scheduler` or
`remediator` process that is given one refuses to start.

The four `OTEL_` variables are the ones OpenTelemetry defines, so that whatever sets them for
the other services of a cluster sets them here too. No other variable of that family is read.

A process checks all of its settings at start-up and, when any is wrong, lists every problem
and exits with code 2.

### Settings that are now in the control repo

What an organization decides about its installation is written in `lanterna-rubra.yml`, and
reviewed there as the rest of the control repo is. The environment of a process holds what
cannot be there: a secret, what the process needs before it can reach the control repo, and
what is a fact of one process or one installation.

Nine settings were variables until 0.7 and are fields of the file now. Each variable is still
read: it holds where the file does not have its field, and a process that is given one says so
when it starts, with the field and with whether the variable still decides anything. **From
1.0 they are not read, and a process that is given one does not start.**

| Variable | Roles | Now |
|---|---|---|
| `LR_PROVIDER_POINTS_PER_MINUTE` | `all`, `scheduler` | `pacePerMinute` of a connection at GitHub. The variable gave one number to all of them. |
| `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE` | `all`, `scheduler` | `pacePerMinute` of a connection at Azure DevOps. |
| `LR_WRITE_REQUESTS_PER_MINUTE` | `all`, `remediator` | `remediation.requestsPerMinute`. |
| `LR_WRITE_REQUESTS_PER_HOUR` | `all`, `remediator` | `remediation.requestsPerHour`. |
| `LR_SIGNIN_USERS` | `all`, `api` | `access.signIn.users`. |
| `LR_SIGNIN_ORG_MEMBERS` | `all`, `api` | `access.signIn.organizationMembers`. |
| `LR_SESSION_IDLE_MINUTES` | `all`, `api` | `access.session.idleMinutes`. |
| `LR_SESSION_MAX_HOURS` | `all`, `api` | `access.session.maxHours`. |
| `LR_BADGES` | `all`, `api` | `access.badges`. |

[Upgrading](upgrading.md#to-08) has the order in which to move them.

## `lanterna-rubra.yml`

Every field except the first two is optional; the values shown are the defaults.

```yaml
apiVersion: lanterna-rubra/v1
kind: Config

# The organizations to evaluate.
connections:
  - id: main                       # a name of your choosing; never reuse it for another organization
    provider: github
    organization: your-organization
    # apiUrl: https://github.example.com/api/v3     # GitHub Enterprise Server
    # mode: read-write             # let the engine open pull requests here; the default is
                                   # read-only, and nothing is ever written
    # allowWorkflows: true         # let a fix change files under .github/workflows/
    # pacePerMinute: 700           # the pace of downloads, in the provider's unit: rate-limit
                                   # points at GitHub (700 when not set), requests at Azure
                                   # DevOps (600); 0 turns pacing off
  # A project at Azure DevOps is a connection too: an organization and one project of it.
  # See azure-devops.md.
  # - id: payments
  #   provider: azure-devops
  #   organization: contoso        # as in https://dev.azure.com/contoso
  #   project: Payments Platform

# When the nightly run starts.
schedule:
  cron: "0 1 * * *"                # five fields: minute hour day-of-month month day-of-week;
                                   # names such as MON or JAN, and @daily, are read too
  timezone: UTC                    # an IANA time zone, for example Europe/Lisbon
  fullRunEveryDays: 7              # a scheduled run re-evaluates everything when the last
                                   # full run is at least this old; 0 turns that off

# Which repositories are left out.
scope:
  exclude:
    archived: true
    disabled: true
    empty: true
    forks: true

catalog:
  packages: []                     # packages of recipes that join the catalog; see below

execution:
  # isolation: sandbox             # the least isolation recipes may run at; see below
  recipeTimeoutSeconds: 60         # one recipe on one repository
  jobTimeoutSeconds: 600           # all recipes on one repository
  memoryLimitMb: 1024              # memory the recipes of one repository may use
  maxArchiveMb: 4096               # largest repository, uncompressed, that is downloaded
  maxAttempts: 3                   # tries before a repository is given up for the run

retention:
  evaluationDays: 90               # how long evaluation records (durations, logs) are kept
  changeSetDays: 30                # how long the content of a fix is kept after the fix
                                   # ended; its hash is kept for good
  previewDays: 7                   # how long the report and the results of a preview are kept

# Fixes: pull requests the engine opens. Nothing here matters on a read-only connection.
remediation:
  paused: false                    # true stops every write to every repository, at once
  dryRun: false                    # generate and verify fixes, show their diffs, deliver nothing
  maxOpenPerRepository: 3          # open pull requests of the engine's in one repository
  maxNewPerRun: 50                 # new pull requests one run may open by itself
  maxNewPerRecipePerRun: 20        # ... and for one recipe
  declineCooldownDays: 30          # after a pull request was closed without merging, how
                                   # long nothing is proposed for that finding by itself
  declineThreshold: 0.3            # a recipe whose pull requests are declined more often
  declineMinSample: 10             # than this, after at least this many, stops opening them
  maxFiles: 100                    # the most files one fix may change
  maxChangeSetMb: 1                # the most content one fix may write
  forbiddenPaths: []               # globs of paths no fix may touch
  titlePrefix: "[lanterna-rubra]"  # what the title of every pull request begins with
  exemptionHelp: ""                # your own words, in every pull request, on how to ask
                                   # for an exemption instead
  labels: true                     # label pull requests, with labels the repository has
  # requestsPerMinute: 60          # the most requests that create content on one connection:
  # requestsPerHour: 400           # GitHub refuses more than 80 in a minute and 500 in an hour

# Who reaches the installation, and for how long. Each field is shown with what holds when
# it is not written.
# access:
#   signIn:
#     organizationMembers: true    # members of every connected organization may sign in
#     users: []                    # logins that may sign in, members or not
#   session:
#     idleMinutes: 720             # how long a session lasts without a request: half a day
#     maxHours: 168                # how long it lasts at most: a week
#   badges: false                  # serve a score badge for every repository without sign-in

circuitBreaker:
  errorRatio: 0.2                  # a recipe erroring on more than this share of its
  minSample: 20                    # evaluations in a run, after at least this many, is
                                   # suspended for the rest of the run

# How results become a score. Only enforced recipes that passed or failed take part.
scoring:
  weights:                         # what a recipe weighs, by its severity; a policy entry
    critical: 10                   # may give one recipe a weight of its own
    high: 5
    medium: 2
    low: 1
  grades:                          # the lowest score of each grade; below D is F
    A: 90
    B: 75
    C: 60
    D: 40
  criticalCap: C                   # the best grade while an enforced critical recipe
                                   # fails; "none" turns the cap off

exemptions:
  maxDays: 180                     # the longest an exemption may still have to run

rollups:
  dimensions: []                   # attributes to keep group scores for, besides
                                   # connection, organization and visibility
```

Notes:

- **`execution.isolation`** is a requirement, not a switch. Workers run at the level their own
  `LR_ISOLATION` says. With `isolation: sandbox` here, a worker running at `process` refuses
  every job, and the results say why.
- **`scoring`, `exemptions` and `rollups`** are read by `lr run` and `lr validate` as well, so a
  score computed on a laptop is the score the server stores. Changing a weight, a grade band or
  the cap is no reason of its own to evaluate: scores are derived again at the next run, and
  the day's snapshot carries an annotation saying that scoring changed. The commit that
  changes it is a commit to the control repo as any other, and has the recipes written as
  code evaluated again ([what a change costs](policies.md#what-a-change-costs)).
- **`rollups.dimensions`** names repository attributes — a custom property such as `team`, or
  `topics` and `languages`. A repository with several values counts under each. Only the listed
  attributes are kept: a group score for every topic of every repository, every day, is rarely
  what anyone asked for.
- **`connections[].mode`** is one of two things that must both hold before anything is written:
  the connection says `read-write` here, *and* the GitHub App's installation was granted
  *Contents* and *Pull requests* at *Read and write*. `GET /api/v1/remediation` says, per
  connection, which mode is in effect and what is missing. A personal token in place of an App
  never writes. See [Fixes](fixes.md).
- **`remediation.maxNewPerRun`, `maxNewPerRecipePerRun`, `declineThreshold` and
  `declineMinSample`** limit what the engine opens by itself — for recipes a policy sets to
  `fix.mode: auto`, and for campaigns. A fix a person asks for is not counted against the
  limits of a run; `maxOpenPerRepository` holds for everybody. See
  [Auto mode](fixes.md#auto-mode).
- **`connections[].pacePerMinute`** is the pace at which the scheduler hands out downloads of
  that connection's repositories, in the unit its provider counts in: rate-limit points at
  GitHub, where a repository costs six with an App, and requests at Azure DevOps, where it
  costs three. See [the provider's rate limits](operations.md#the-providers-rate-limits).
- **`remediation.requestsPerMinute` and `requestsPerHour`** are the most requests that create
  content — a commit, a branch, a pull request, a comment — the remediator makes on one
  connection. See [Remediation](operations.md#remediation).
- **`access`** decides who reaches the installation. It applies from the run that reads it,
  with no process restarted: who may sign in, from the next sign-in; the idle time of a
  session, from its next request; the longest a session lasts, for sessions opened from then
  on; badges, from the next request for one. The API asks whether a run has read a newer file
  at most every five seconds. A preview (`lr preview`) never changes it — it is of a branch
  nobody merged — and before the first run the defaults hold. See
  [Signing in](sign-in.md) and [the score badge](ui.md#the-score-badge).
- **A change of any of these is a commit to the control repo**, and costs what every commit
  costs: the run that reads it evaluates the recipes written as code again
  ([what a change costs](policies.md#what-a-change-costs)).
- **Whoever may merge into the control repo decides who signs in.** Protect
  `lanterna-rubra.yml` with owners, as the policies are. A run that reads a changed `access`
  leaves an entry in the audit log, `access.changed`, with the commit and both values.
- **`catalog.packages`** names packages of recipes, each a dependency in the control repo's
  `package.json`. An entry is a name, or a name with the namespace of its recipes and the part
  of the package to take. See [Recipes from packages](#recipes-from-packages).
- **A change to `schedule`** is read when a run builds the catalog version that contains it, so
  it applies from the run after the one that picks it up.
- **A repository that is excluded** stays in the inventory, marked with the reason. It is not
  evaluated, and its earlier results are kept — as are those of a repository that was deleted
  at the provider. Only evaluation records older than `retention.evaluationDays` are removed.

`lr validate` checks this file with the same rules as the server. An invalid file never
replaces a valid one: the run that meets it fails in its first stage with the message
`lr validate` gives, and the results of the previous run stay in place.

A JSON Schema of the file is published as
[`config.schema.json`](../packages/declarative/schema/config.schema.json), and of recipes as
[`recipe.schema.json`](../packages/declarative/schema/recipe.schema.json); editors that
understand YAML schemas complete and check both.

### Recipes from packages

The product has no recipes of its own. Recipes that somebody else wrote and published as a
package join the catalog when the control repo names the package — those of the
[community library](https://github.com/lanterna-rubra/recipes), which `lr init` starts a
control repo with, or anybody's. In the control repo:

```console
$ bun add @lanterna-rubra/recipes-node
```

That adds the package to `package.json` and its exact version to the lockfile. Then name it:

```yaml
catalog:
  packages:
    - "@lanterna-rubra/recipes-node"
```

Commit all three files. From the next run the package's recipes are in the catalog, and the
Recipes page says of each which package it came from and at which version.

In the catalog a package's recipe has its package's **namespace** before its id: the recipe
`engines-set` of `@lanterna-rubra/recipes-node` is `node.engines-set`, and that is the name a
policy, an exemption and `lr run --recipe` use. The namespace is the last part of the
package's name, without its scope and a leading `recipes-`. Your own recipes have none.

An entry may also say which namespace to use, and which of the package's recipes to take:

```yaml
catalog:
  packages:
    - "@lanterna-rubra/recipes-docs"
    - name: "@lanterna-rubra/recipes-node"
      exclude: [engines-set]             # every recipe but these; or include: [...] for only those
    - name: recipes-node                 # another package whose name gives "node"
      as: plain-node                     # its recipes are plain-node.<id>
```

`include` and `exclude` hold the package's own ids, without the namespace, or globs of them
(`version-*`). A pattern that matches nothing is an error that lists what the package has, so
a recipe that was renamed is not left out, or let in, by accident.

- **Nothing is applied yet.** A package's recipe is evaluated only where a
  [policy](policies.md) names it — also in a control repo that has no policies, where every
  other recipe is enforced everywhere. Naming a package changes no score by itself.
- **The version is the lockfile's.** The server installs exactly what the lockfile says and
  runs no package scripts. A new version of a package is a change to the control repo —
  `bun update`, a commit, a review — and never happens by itself. Of the package's recipes
  that are documents it re-evaluates the ones the new version changed; the ones written as
  code are evaluated again, as after any commit to the control repo.
- **Every package has its own namespace.** Two named packages whose names give the same one
  fail the build of the catalog; the error names both, and `as` on one of them settles it.
  Your own recipe and a package's never share an id, so neither replaces the other: to use
  yours in place of a package's, `exclude` the package's and name yours in your policies.
- **What is left out is not there.** A policy or an exemption that names a recipe you left out
  fails validation, and so does a recipe that depends on it.
- **A name must be a dependency.** A package that is named and is not in `package.json`, is
  not installed, or has no `recipes/` fails the build, and the catalog in use stays.
- **A package is held to the versions it was written for.** One that says it works with other
  versions of the recipe SDK than your installation's fails the build before any of its
  recipes is loaded; the error says whether to look for a newer version of the package or an
  older one. After upgrading the server, `bun update` the packages. One that says nothing is
  loaded as it is, and `lr validate` remarks on it.
- **The server needs the registry.** It installs from the registry the lockfile points to;
  `NPM_CONFIG_REGISTRY` and the proxy variables of the server's environment are passed on.
- **It is somebody else's code.** A package's recipes run in your workers, at the
  [isolation level](operations.md#isolation-levels) of any recipe, and their fixes propose
  changes to your repositories. Read what you name, as you would any dependency.

`lr validate` and `lr run` read the same packages from the control repo's `node_modules`, so
run `bun install` there first. `lr validate` refuses what a build would refuse, and also
checks that every template a package's fix renders is there — in the package, or among your
own.

### Writing a package of recipes

A package is an npm package with `recipes/` and `templates/` laid out as in a control repo,
and no `lanterna-rubra.yml`, policies or exemptions — those belong to whoever names it.

```console
$ lr init --package --name @your-scope/recipes-node recipes-node
$ cd recipes-node
$ bun install
$ lr test
$ lr validate
Valid. 1 recipe in the package @your-scope/recipes-node@0.1.0 (in a catalog: node.<id>).
```

`lr init --package` writes a `package.json` that says what the directory is —
`"lanterna-rubra": { "kind": "recipes" }` — that publishes `recipes/` and `templates/`, and
that says which versions of the recipe SDK the package works with: a peer dependency on
`@lanterna-rubra/sdk`.
From there `lr` works as in a control repo: `lr recipe new` scaffolds a recipe, `lr test` runs
the tests, `lr run --repo <checkout>` evaluates a repository with the package's recipes, and
`lr fix` shows what a recipe's fix would change.

`lr validate` checks the recipes, the templates their fixes render, and the package itself: a
name it can be published under, a version, at least one recipe, a `files` list that leaves
out neither `recipes/` nor `templates/`, and a name that gives its recipes a namespace. Each
of these would otherwise show only later, as a failed build in the control repo that names the
package.

Two things to keep in mind when writing for others:

- **Ids are yours; template names are shared.** A catalog puts your package's namespace before
  each id, so an id need not say what the package is about: `engines-set`, not
  `node-engines-set`. Inside the package — in `dependsOn`, in `ctx.dep`, in tests — a recipe is
  named by its own id; a name with a dot in it is another package's recipe. Template names are
  one set across every package a control repo names: begin each with what the package is about
  — `node-changelog.md.hbs` — as the scaffold does.
- **A version is a promise.** A change that can turn a passing repository into a failing one is
  a major version of the recipe, and of the package: whoever updates should have to decide to.
- **Say which versions of the SDK you tested with.** An installation at a version your peer
  dependency leaves out refuses the package — which is the point: it is told to look for
  another version of yours, and does not find out from a recipe that fails at night. Widen
  the range (`">=0.4.0 <0.6.0"`) when you have run your tests against the newer SDK, and
  publish. `lr validate` warns when the range leaves out the `lr` you run it with.

Publish it as any npm package. `lr` does not publish.

