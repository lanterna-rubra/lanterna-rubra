# Settings in the control repo: tasks and completion conditions

| | |
|---|---|
| **Roadmap entry** | What is left is in [§1](../ROADMAP.md#1-toward-a-first-stable-version): the variables that are no longer read in 1.0, and the trial on a cluster. |
| **Builds on** | `main` after 0.7.0 |
| **Date** | 2026-12-22 |
| **Status** | Built, but for VR3, which is for 1.0. Tried on the owner's cluster ([the record](../validations/settings-in-the-control-repo.md)). The owner confirmed §2 as proposed. [§8](#8-as-built) says where what was built differs from what was planned. |

Identifiers do not collide with those of the earlier task documents: decisions are **SD**,
exit conditions are **SE**, and the task groups have their own prefixes.

## 1. What this is

**The principle.** What an organization decides about its installation is written as code, in
the control repo, and reviewed there. The environment of a process holds what cannot be
there: a secret, what a process needs before it can reach the control repo, and what is a
fact of one process or one installation and not of the organization.

**Where it stands.** The server reads 47 variables that begin with `LR_`, the family
`LR_SECRET_<NAME>`, and four of OpenTelemetry. Nine of them are neither secret, nor needed first, nor a fact of a process.
They are decisions, and they are the subject of this document.

| Variable | Read by | What it decides | Default |
|---|---|---|---|
| `LR_PROVIDER_POINTS_PER_MINUTE` | `all`, `scheduler` | The pace of downloads, for every connection at GitHub | 700 |
| `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE` | `all`, `scheduler` | The same for every connection at Azure DevOps | 600 |
| `LR_WRITE_REQUESTS_PER_MINUTE` | `all`, `remediator` | The most requests that create content, on one connection | 60 |
| `LR_WRITE_REQUESTS_PER_HOUR` | `all`, `remediator` | The same, in an hour | 400 |
| `LR_SIGNIN_USERS` | `all`, `api` | Logins that may sign in, members or not | none |
| `LR_SIGNIN_ORG_MEMBERS` | `all`, `api` | Whether members of the connected organizations may sign in | `true` |
| `LR_SESSION_IDLE_MINUTES` | `all`, `api` | How long a session lasts without a request | 720 |
| `LR_SESSION_MAX_HOURS` | `all`, `api` | How long a session lasts at most | 168 |
| `LR_BADGES` | `all`, `api` | Whether score badges are served without sign-in | `false` |

**What carries this today.**

| What | Where it is today |
|---|---|
| The control repo's file | Read by the scheduler alone, when a run builds a catalog version. The parsed file is stored with the version. |
| The other roles | Read the newest stored version that is not a preview's: the remediator does so at every round, for `remediation.*`. The API is handed its sign-in settings once, when the process starts. |
| A connection's fields | Written to its row when a run begins (`mode`, `apiUrl`, `project`). The broker reads the row when it issues a token, and paces there. |
| The file's schema | Strict: a field it does not know is an error. A file with a new field is refused by an older version. |
| A change in the file | Applies from the run that picks it up. No process is restarted. An invalid file never replaces a valid one. |

**What follows from that.** Three things that are not a matter of moving a line.

1. *The API has to follow the stored configuration.* Today it does not read it for anything it
   decides at a request.
2. *A setting that comes from the file exists only once a version was built.* A new
   installation has none until its first run.
3. *Old and new cannot be swapped in one step.* An older version refuses a file with the new
   fields, and a newer one that no longer read the variables would, with nothing else
   changed, let every member sign in where `LR_SIGNIN_ORG_MEMBERS=false` had said otherwise.

**In scope.** The nine settings in `lanterna-rubra.yml`; the server following them without a
restart; one version in which both places are read; the deployment files, the guides, the
tests; a trial on the owner's cluster.

**Not in scope.**

- **The variables that stay**, and why:

  | Variables | Why they stay |
  |---|---|
  | Keys, tokens, passwords, `LR_DATABASE_URL`, `LR_SECRET_<NAME>`, `OTEL_EXPORTER_OTLP_HEADERS` | Secrets. |
  | `LR_CONTROL_REPO`, `LR_CONTROL_REF`, `LR_BROKER_URL` | Needed before any configuration can be read. |
  | `LR_GITHUB_APP_ID`, the installation ids, the tenant and client ids of Azure DevOps, `LR_AZURE_DEVOPS_LOGIN_URL`, `LR_SIGNIN_GITHUB_CLIENT_ID` | Not secret, but each is half of a pair with a secret and is replaced with it. The ones that read are needed to reach the control repo. Which process is given which is how the roles are kept apart at start. |
  | `LR_HOST`, `LR_PORT`, `LR_METRICS_PORT`, `LR_WORK_DIR`, `LR_LOG_LEVEL`, `LR_WORKER_CONCURRENCY`, `LR_WORKER_STOP_SECONDS`, `LR_ISOLATION` | Facts of one process and the machine it is on. The least isolation an organization accepts is already in the file. |
  | `LR_PUBLIC_URL` | The address of one installation. Two installations may follow one control repo. |
  | `LR_GITHUB_API_URL`, `LR_AZURE_DEVOPS_URL` | For a test against a stand-in. |
  | The `OTEL_` variables, `LR_TRACE_JOB_RATIO` | The cluster's, set for every service alike. |

- **Ending an open session** when its login leaves the list. As today, who may sign in is
  decided at sign-in, and a session lasts to its end. The guide says so.
- **Roles for people.** Everybody who signs in may do everything, as today.
- **A pace for writing per connection** (SD4).

## 2. Decisions to make first

Each is a proposal, for the project's owner to confirm or turn back before the work it
governs begins.

| | Question | Proposal |
|---|---|---|
| **SD1** | Where in the file, and under which names? | As §2.1 shows: `pacePerMinute` on a connection, two fields under `remediation`, and a new section `access`. |
| **SD2** | Old and new: in one step, or with a version between? | **A version between.** In 0.8 both are read and the file wins. In 1.0 the nine variables are gone, and a process that is given one refuses to start and names the field. *Not taken:* one step — the control repo and the upgrade would have to change together, as with the ids of 0.6; and a variable that is left behind and ignored may widen who signs in. |
| **SD3** | In the version between, which wins? | **The file, field by field.** A field the file does not have falls back to its variable, and then to the default. A process that is given one of the nine says so once at start, as a warning that names the field; where the file has the field too, the warning says the variable is not used. |
| **SD4** | The pace of writing: one for the installation, or one per connection? | **One, under `remediation`**, kept per connection as today. The numbers follow what a provider refuses, not what an organization wants. *Not taken:* a field per connection — nothing asks for it yet. |
| **SD5** | The pace of reading. | **Per connection**, in the provider's own unit: rate-limit points at GitHub, requests at Azure DevOps. Without the field, the provider's default — 700 and 600. `0` turns pacing off. It is stored on the connection's row, as `project` is. |
| **SD6** | When does a change apply? | **With the catalog version a run builds**, as `schedule` and `remediation` do. Who may sign in: from the next sign-in. The idle time of a session: from the next request. The longest a session lasts: for sessions opened from then on. Badges: from the next request for one. |
| **SD7** | Before the first version of an installation. | **The defaults.** API tokens open the API as they always do. Sign-in through GitHub admits nobody by membership before the first run in any case: no connection is known yet. |
| **SD8** | A catalog version built for a preview. | **Never read for any of the nine.** A preview is of a branch that nobody merged. |
| **SD9** | Who may change who signs in? | **Whoever may merge into the control repo** — the same people who already decide which repositories are written to. A version whose `access` differs from the one before it leaves an entry in the audit log, with the commit. The guide says to protect the file with owners. |
| **SD10** | The deployment files. | The values of the chart, the Compose files and the Kubernetes files keep the nine through 0.8, marked as going, and lose them in 1.0. |

### 2.1 The file (SD1)

The values shown are the defaults.

```yaml
connections:
  - id: main
    provider: github
    organization: your-organization
    pacePerMinute: 700             # downloads, in the provider's unit: rate-limit points at
                                   # GitHub (default 700), requests at Azure DevOps (default
                                   # 600); 0 turns pacing off

remediation:
  requestsPerMinute: 60            # the most requests that create content on one connection:
  requestsPerHour: 400             # GitHub refuses more than 80 in a minute and 500 in an hour

# Who reaches the installation, and for how long.
access:
  signIn:
    organizationMembers: true      # members of every connected organization may sign in
    users: []                      # logins that may sign in, members or not
  session:
    idleMinutes: 720               # how long a session lasts without a request
    maxHours: 168                  # how long it lasts at most
  badges: false                    # serve a score badge for every repository without sign-in
```

## 3. Exit conditions

- [x] **SE1 — The file.** `lr validate` accepts the fields of §2.1 and refuses, naming the
  field: a login that is not one, an idle time longer than the longest, a number out of the
  range its variable had. The published JSON Schema has the fields.
- [x] **SE2 — Reading, per connection.** Two connections with two paces are each held to its
  own. A connection without the field is held to its provider's default. A change applies
  from the run that picks it up, with no process restarted.
- [x] **SE3 — Writing.** The remediator keeps to `remediation.requestsPerMinute` and
  `requestsPerHour` of the newest version, with no restart.
- [x] **SE4 — Who signs in.** With no restart of the API: a login added to `users` signs in
  after the version that has it; one taken out is refused at its next sign-in; with
  `organizationMembers: false` a member who is not named is refused.
- [x] **SE5 — Sessions and badges** follow the newest version as SD6 says, with no restart.
- [x] **SE6 — A preview changes nothing** (SD8): a preview of a branch that adds a login
  admits nobody.
- [x] **SE7 — No version yet.** A new installation behaves by the defaults, and a token opens
  the API.
- [x] **SE8 — An invalid file.** The run fails in its first stage, and all nine stay as the
  last valid version had them.
- [x] **SE9 — The version between** (SD3). A variable alone behaves as in 0.7, with one
  warning at start. A variable and its field: the field holds, and the warning says the
  variable is not used. Neither: the default.
- [x] **SE10 — The audit log** has an entry when `access` changes between two versions, and
  none when it does not (SD9).
- [x] **SE11 — Deployment.** The chart, the Compose files and the Kubernetes files work with
  none of the nine set, and render each of them as before when it is set. The chart's notes
  name the values that are going.
- [x] **SE12 — The guides** say where each of the nine is set, in every place that names its
  variable today, and "Upgrading" has the steps.
- [x] **SE13 — The checks.** `bun run check` and `bun run e2e` pass. No test of this work
  waits on real time.
- [x] **SE14 — The trial.** On the owner's cluster: the nine are set in the control repo and
  taken out of the environment, a run picks them up, and sign-in, a badge and the pace behave
  by the file.

## 4. Tasks

### The schema (CS)

- [x] **CS1 — The fields** of §2.1 in `packages/declarative/src/config.ts`, with the ranges
  and the messages the variables have in `settings.ts`, and the rule between the two times of
  a session.
- [x] **CS2 — Absent stays absent.** In the version between, a field the file does not have
  must be told apart from one written with its default (SD3): these fields take no default
  when the file is parsed, and get theirs where they are used.
- [x] **CS3 — The published schema** (`config.schema.json`) and the file `lr init` writes.
- [x] **CS4 — A stored configuration of 0.7** — without the fields — is read as it is.

### The pace of reading (PA)

- [x] **PA1 — The row.** Migration `0012`: a column for the pace on `connection`, written by
  `syncConnections` with the other fields. Empty: the provider's default.
- [x] **PA2 — The broker** takes a connection's budget from its row, in place of the one
  number the process was started with.
- [x] **PA3 — Azure DevOps.** ~~The provider's client paces its own requests by the same
  number; it is given the connection's, in place of the installation's.~~ Nothing to do: the
  client does not pace itself. The number is only ever used by the broker (PA2).
- [x] **PA4 — The message** of a refusal that comes from pacing names the field, not the
  variable.

### The pace of writing (WP)

- [x] **WP1 — The remediator** reads the two numbers from the newest version at each round,
  as it reads `paused`.

### Access (AC)

- [x] **AC1 — The newest configuration, for the API.** One place that answers "what does the
  newest version that is not a preview's say", asked of the database when a newer version
  exists and held otherwise. Its clock is handed to it, so that a test moves it.
- [x] **AC2 — Sign-in** decides by it: `users` and `organizationMembers`. The reason written
  to the audit log for a refusal names the field.
- [x] **AC3 — Sessions.** The idle time is taken at each request, the longest at each opening.
  What `GET /api/v1/session` says of the idle time follows.
- [x] **AC4 — Badges.** The address that serves them and the route that says where a badge is
  decide at each request.
- [x] **AC5 — The audit entry** of SD9, written by the run that builds the version.

### The variables (VR)

- [x] **VR1 — The fallback** of SD3, in one place: field, then variable, then default.
- [x] **VR2 — The warning** at start, once for each of the nine a process is given.
- [ ] **VR3 — For 1.0, not for 0.8:** the nine are no longer read, and a process that is given
  one refuses to start and names the field. Listed here so that it is not forgotten; it is a
  change of its own.

### Deployment (DE)

- [x] **DE1 — The chart.** The values of the nine are marked as going, and the notes shown
  after an install name the ones that are set.
- [x] **DE2 — Compose and the Kubernetes files.** The same, in their comments.
- [x] **DE3 — The example control repo** carries the section.

### Documentation (DO)

- [x] **DO1 — The configuration guide.** The fields in the file; the nine rows of the table
  say where the setting went and until when the variable is read.
- [x] **DO2 — The guides that name a variable**: signing in, the web UI, operations, fixes,
  Azure DevOps.
- [x] **DO3 — "Upgrading", to 0.8.** Upgrade first, then move the settings into the control
  repo, then take the variables out. What an older version does with a file that has the
  fields.
- [x] **DO4 — The specification**: the file, the environment, when a change applies, who may
  change access.
- [x] **DO5 — The security policy**: access is decided in the control repo, and what protects
  it.
- [x] **DO6 — The roadmap.** The entry, when this plan is accepted; out, when it is built;
  VR3 stays as what 1.0 owes.

### Tests (TE)

- [x] **TE1 — The schema** (SE1), and a stored configuration of 0.7 (CS4).
- [x] **TE2 — Pacing** (SE2, SE3), with the clock the pacer is already given.
- [x] **TE3 — Access** (SE4 to SE8, SE10), through the API over a database, with versions
  built between requests.
- [x] **TE4 — The version between** (SE9), case by case, and the warning.
- [x] **TE5 — The chart and the documentation's own tests** (SE11, SE12).
- [x] **TE6 — The trial** (SE14), by hand, recorded under `docs/validations/`.

## 5. Suggested order

1. SD1 to SD10, confirmed.
2. CS1 to CS4, TE1: the file is accepted. Nothing follows it yet.
3. WP1, then PA1 to PA4, TE2: the two paces. They touch the scheduler and the remediator,
   which already read the configuration.
4. AC1 to AC5, TE3: the API follows the configuration. **This is the larger half**, and the
   one where a mistake admits somebody.
5. VR1, VR2, TE4.
6. DE1 to DE3, DO1 to DO6, TE5.
7. TE6, by hand.

## 6. Needed from the project owner

- **The decisions of §2**, and above all SD2: whether 0.8 reads both and 1.0 only the file.
- **The names** of §2.1, before anything is written into a control repo that will keep them.
- **The control repo of the trial**: a change to it, and to the environment of the cluster,
  for TE6.

## 7. What is not known yet

- ~~**How often the API should ask for a newer version** (AC1).~~ Settled as five seconds
  (§8); not measured under load.
- **Whether a pace per connection is wanted at GitHub at all**, where the limit is the App
  installation's and each organization has its own. It costs nothing to offer; SD5 offers it.

## 8. As built

Where what was built differs from the plan above, or adds to it.

- **Access follows the last run that read the control repo, not the newest version** (SD6,
  AC1). A control repo that is put back to what it said before is given the version it had
  then — versions are found by their source — so the newest version would have gone on
  admitting a login that was taken out again. The API asks which version the latest run that
  is not a preview read, and takes `access` from that one. The audit entry (AC5) compares with
  the version the run before read, for the same reason.
- **The API asks at most every five seconds** (§7), and only reads the configuration when the
  answer is another version. A login that is taken out can therefore still sign in for up to
  five seconds after the run that read it. A session that is open is not ended by it.
- **The Azure DevOps client never paced itself** (PA3, and the table of §1): only the broker
  uses the number. Nothing was changed there.
- **No refusal named a variable** (PA4): pacing makes a download wait and refuses nothing. The
  one message that named `LR_SIGNIN_USERS` was the reason of a refused sign-in in the audit
  log, which now names `access.signIn.users`.
- **The warning looks at the stored configuration** (VR2): a process that is given one of the
  nine reads what the last run read, and says of each variable whether the file has its
  field. For the two paces of reading that means: every connection at that provider has
  `pacePerMinute`. It is said once, at start, and not again when a later run changes the
  answer.
- **The fallback is field by field, where each is used** (VR1) — the broker for the pace of
  reading, the remediator for the pace of writing, the API for `access` — over the values the
  process was started with, which are the variables or the defaults. `moved.ts` holds the
  list of the nine and the fields they became.
- **The chart gives none of the nine unless its value is set** (DE1). `signIn.organizationMembers`
  and `badges` had defaults of their own, `true` and `false`, and were always given; they are
  empty now, so that an installation that sets nothing has nothing to be warned of. The same
  for `LR_BADGES` in the Compose and Kubernetes files.
- **Not built: VR3.** It is for 1.0, and is in the roadmap as committed.
- **The trial** (SE14, TE6) was run on the owner's cluster, and
  [its record](../validations/settings-in-the-control-repo.md) says what it showed: badges
  and the pace of reading follow the file with nothing started again, the audit log has the
  changes, the warnings say what they should, and the owner signed in by the file alone. A
  login the file keeps out, session times and the pace of writing were not tried there, and
  are in the roadmap as owed.
- **Found by the trial, and not of this work:** every commit to the control repo makes the
  next run evaluate every recipe that is written as code again, because the digest of such a
  recipe changes with the folder the catalog is built in. The owner decided that this is how
  it should be, and the specification says so now; the record has the detail.
- **Not tested by itself:** that the two paces stay as they were when a file is invalid (SE8).
  It follows from where they are read — the row of the connection is written only by a run
  that got past its first stage, and the remediator reads only a version that was built — and
  the test of an invalid file is of `access`.
