# Lanterna Rubra — Specification

| | |
|---|---|
| **Document** | Product specification, architecture and data model |
| **Describes** | The product as built: version 0.8.0 |
| **Date** | 2026-12-22 |
| **Distribution** | Open source (MIT), self-hosted |

## About this document

This document is the contract of Lanterna Rubra. It states what the product does, how it is
built, what it stores and what it guarantees. Every statement in it describes behaviour that is
implemented; what is implemented and less than its description might suggest is listed in
[§17](#17-limits-of-the-implementation).

It is the single source to refer to. It refers to no other document, and it describes nothing
that is planned and not built: plans are kept in the project's roadmap, and a capability moves
from there into this document when it is implemented.

**Reading the text.** *Must*, *never* and *always* state guarantees: a behaviour that
contradicts one is a defect. Defaults are given beside the setting that changes them. Where a
number is a measurement and not a guarantee, the text says how it was measured.

**Contents**

1. [The product](#1-the-product)
2. [Concepts](#2-concepts)
3. [Architecture](#3-architecture)
4. [Recipes](#4-recipes)
5. [The control repo and configuration](#5-the-control-repo-and-configuration)
6. [Evaluation](#6-evaluation)
7. [Policies, exemptions, findings and scores](#7-policies-exemptions-findings-and-scores)
8. [Remediation](#8-remediation)
9. [Interfaces](#9-interfaces)
10. [Identity and access](#10-identity-and-access)
11. [Data model](#11-data-model)
12. [Security model](#12-security-model)
13. [Deployment and operation](#13-deployment-and-operation)
14. [Quality attributes](#14-quality-attributes)
15. [Extension points](#15-extension-points)
16. [Distribution and compatibility](#16-distribution-and-compatibility)
17. [Limits of the implementation](#17-limits-of-the-implementation)
18. [Design decisions](#18-design-decisions)

---

## 1. The product

### 1.1 Problem

An organization accumulates hundreds or thousands of Git repositories. It has standards it
expects them to meet — a README, valid code owners, a protected default branch, a license —
and no practical way to know which repositories meet them, whether that is getting better or
worse, or how to fix the same thing in eight hundred places.

### 1.2 What Lanterna Rubra is

Lanterna Rubra is a self-hosted engine that evaluates every repository of an organization
against a catalog of **recipes** the organization writes, every night; turns the results into
findings, scores and trends; and proposes fixes as pull requests.

A recipe is a small, versioned unit of policy: it *checks* one thing about a repository and may
know how to *fix* it. The product is the engine around recipes — the SDK they are written
against, the scheduler, the process they run in, the store, the API, the web UI and the command
line.

The engine is domain-neutral. It has no opinion about what a standard is: anything that can be
expressed as "inspect a repository, decide pass or fail, optionally propose a change" is a
recipe.

### 1.3 Principles

These hold throughout the product and are the reasons behind most of its rules.

| # | Principle |
|---|---|
| P1 | **Cost follows change.** A night on which nothing changed evaluates nothing and downloads nothing. Storage grows with what changes, not with the number of nights. |
| P2 | **One bad thing costs only itself.** A recipe that throws, a repository that cannot be fetched, a worker that dies: each affects its own result and nothing else. A failure never replaces good data with nothing. |
| P3 | **Read-only until told otherwise, twice.** Nothing is written to any repository unless the provider grants it *and* the installation declares it. |
| P4 | **The engine proposes; people decide.** It opens pull requests. It never merges, approves, pushes to a default branch, or overwrites a person's commits. |
| P5 | **Never a fix that does not fix.** A change is delivered only after the engine has applied it to a copy and seen the check pass. |
| P6 | **Recipe code holds no credentials.** It runs in a separate process with an empty environment and reaches the outside world only through the engine. |
| P7 | **Configuration is code.** Recipes, policies and exemptions live in a Git repository the organization owns and are changed by reviewed commits. |
| P8 | **The same answer everywhere.** A recipe, a policy and a score mean the same on a laptop and on the server: both run the same code. |
| P9 | **What is shown can be explained.** Every result is attributable to a commit, a recipe digest and a run; every score to the results and rules it was computed from; every action to who asked for it. |

### 1.4 Who it is for

| Persona | Uses it to |
|---|---|
| Platform engineer | Write recipes, define policies, roll standards out gradually, run fix campaigns, operate the installation. |
| Repository owner | See what fails in their repositories and why, merge or decline fix pull requests, ask for exemptions. |
| Engineering leadership | See the organization's posture, its trend, and how groups compare. |
| Security and compliance | Show that a control is in place across the estate, with a record of exemptions and of who did what. |
| Contributor | Write a package of recipes, or a provider, without touching the engine. |

### 1.5 What it is not, by design

- **Not a merge gate.** It evaluates the default branch after the fact. It does not run on pull
  requests and blocks nothing.
- **Not a scanner with built-in knowledge.** It ships no vulnerability database, package
  resolver or static analyzer. A recipe is free to call one.
- **Not a settings manager.** Problems that live in a repository's settings are detected and
  reported. Fixes are delivered as pull requests only, so settings are never changed.
- **Not multi-tenant.** One installation serves one organization, which may span several
  provider organizations.
- **Default branch only.** Other branches are not evaluated.
- **No telemetry.** An installation sends nothing to the project.

---

## 2. Concepts

| Term | Definition |
|---|---|
| **Connection** | A configured link to one provider organization — at Azure DevOps, to one project of one — with an identifier of the installation's choosing. |
| **Repository** | A repository discovered through a connection, identified by the provider's immutable id, so that a rename keeps its history. |
| **Attributes** | Named values of a repository — built-in ones and the provider's custom properties — used to select repositories and to group scores. |
| **Recipe** | A versioned check with an optional fix, written in TypeScript or in declarative YAML. |
| **Catalog** | The recipes available to an installation: the organization's own, and those of the packages its control repo names. The product has none of its own. |
| **Control repo** | The Git repository that holds an organization's recipes, policies, exemptions, templates and configuration. |
| **Catalog version** | An immutable build of the control repo at one commit: bundled recipes, their digests, configuration, policies, exemptions, templates. |
| **Policy** | Says which recipes apply to which repositories, at which enforcement, with which parameters, weight and fix mode. |
| **Exemption** | A recorded waiver of one recipe for some repositories, with a reason and an end. |
| **Run** | One execution of the pipeline. |
| **Evaluation** | One execution of one recipe's check on one repository at one commit. |
| **Result** | The current outcome for a (repository, recipe) pair: a raw status, the status that counts, evidence. |
| **Fingerprint** | A hash of everything a result declared to depend on. An unchanged fingerprint means the result is still valid. |
| **Finding** | One period during which a repository failed a recipe that a policy applies to it. |
| **Score** | A number from 0 to 100, and a grade, summarizing a repository's enforced results. |
| **Fix** | A verified change set produced by a recipe, delivered as one pull request. |
| **Campaign** | The fix of one recipe rolled out to selected repositories at a rate per run. |
| **Preview** | A recipe from a ref of the control repo, evaluated across the estate with nothing recorded. |
| **Snapshot** | The figures of one day — every repository's score, every group's, every recipe's compliance — from which trends are read. |

---

## 3. Architecture

### 3.1 System context

```mermaid
flowchart LR
    people["People<br/>platform engineers, repository owners"]
    automation["Automation<br/>scripts, CI, dashboards"]
    author["Recipe author<br/>on a laptop"]

    subgraph installation["A Lanterna Rubra installation"]
        server["Server<br/>one executable, several roles"]
        db[("PostgreSQL")]
        server --- db
    end

    control["Control repo<br/>recipes, policies, exemptions"]
    provider["GitHub, Azure DevOps<br/>organizations and repositories"]
    registry["Package registry<br/>of the control repo's lockfile"]

    people -- "web UI, sign-in" --> server
    automation -- "REST API, tokens" --> server
    author -- "lr: run, test, validate" --> control
    author -- "lr server, lr preview" --> server
    server -- "reads at a ref" --> control
    server -- "inventory, archives, settings, members" --> provider
    server -- "branches, commits, pull requests<br/>only where declared and granted" --> provider
    server -- "installs recipe dependencies" --> registry
```

An installation depends on three things outside itself: the provider, the control repo (which
normally lives at the provider) and the package registry the control repo's lockfile points to.
PostgreSQL is its only stateful dependency.

### 3.2 Roles

The server is one executable, `lanterna-rubra`. Its first argument selects a role.

```mermaid
flowchart TB
    subgraph clients["Clients"]
        ui["Web UI"]
        cli["lr"]
        scripts["Scripts"]
    end

    subgraph server["Server roles"]
        api["api<br/>REST API, web UI, sign-in"]
        scheduler["scheduler<br/>runs, catalog build, inventory,<br/>planning, token broker"]
        subgraph worker["worker (N)"]
            host["host<br/>trusted: content, context calls,<br/>fix verification"]
            sandbox["recipe process<br/>recipe code, no credentials"]
            host <-->|IPC| sandbox
        end
        remediator["remediator<br/>delivery and reconciliation<br/>of pull requests"]
    end

    db[("PostgreSQL<br/>state and job queue")]
    gh["The providers' APIs"]

    ui --> api
    cli --> api
    scripts --> api
    api --> db
    scheduler --> db
    host --> db
    remediator --> db
    host -- "asks for a repository token" --> scheduler
    scheduler -- "read" --> gh
    host -- "read, with a token for one repository" --> gh
    remediator -- "read and write, with a token for one repository" --> gh
```

| Role | Does | Holds |
|---|---|---|
| `api` | Serves the REST API, the web UI and sign-in. Never talks to the provider's repositories, never runs a recipe, never executes a job. | Database address, API tokens, sign-in client secret. |
| `scheduler` | Starts runs and drives them through their stages; builds catalog versions; reads the inventory; plans; derives statuses, findings and scores; issues read tokens to workers. One leads at a time. | Database address, provider credentials for reading. |
| `worker` | Takes jobs from the queue; downloads a repository's content; starts one recipe process per job; generates and verifies fixes; stores results. Any number. | Database address and a shared secret for the token broker. Short-lived read tokens, one repository each. The secrets recipes declare (§4.8). |
| `sandbox` | Internal: the **recipe process**. Started by a worker to run the recipe code of one job, at either isolation level (§12.3). Never started by an operator. | Nothing. |
| `remediator` | Everything that concerns a pull request: finding out what the provider grants, delivering verified fixes, reading what became of them, updating and closing them. One leads at a time. | Database address, provider credentials for writing. |
| `migrate` | Brings the database schema up to date, performs one-off data work a version needs, exits. | Database address. |
| `all` | `api`, `scheduler`, `worker` and `remediator` in one process; migrates at start-up. | Everything. |

**How roles talk to each other.** Through PostgreSQL only — shared state, the job queue, leases
— with one exception: a worker asks the scheduler's token broker, at an internal authenticated
address (`/internal/v1/token`), for a read token when it starts a job. No role calls the `api`
role, and the `api` role calls no other role.

**Leadership.** The `scheduler` and the `remediator` each hold a named lease in the database
and renew it. A second process of the same role stands by and takes over when the lease is not
renewed — within about half a minute. Correctness depends on leases and row locks, never on a
list of running processes.

**Workers are not registered.** A worker connects to the database and starts claiming jobs.
Any number may join or leave in the middle of a run. Each writes a heartbeat row, which is
informational: it is what the status view shows, not what correctness rests on.

### 3.3 Trust boundaries

```mermaid
flowchart LR
    subgraph outside["Not the engine's own"]
        content["Repository content<br/>untrusted"]
        recipe["Recipe code and its dependencies<br/>the organization's, reviewed in the control repo"]
    end
    subgraph confined["Recipe process"]
        run["Runs recipe code<br/>no credentials, empty environment"]
    end
    subgraph trusted["Trusted: engine"]
        hostside["Worker host<br/>a token that reads, for the job"]
        sched["Scheduler<br/>the credential that reads"]
        rem["Remediator<br/>the credential that writes"]
        apis["API server<br/>no provider credentials"]
    end

    content --> hostside
    recipe --> run
    hostside -- "files, settings, directory, proxied HTTP<br/>on request, as data" --> run
    run -- "results, change sets<br/>validated, cut to size, redacted" --> hostside
    hostside -- "verified change set, through the database" --> rem
```

- **Repository content is untrusted.** It is written by anyone who can push to a repository.
- **Recipe code is the organization's own**, reviewed in the control repo like a CI pipeline.
  It is trusted to be well-meant and not to be right: it may have bugs, its dependencies may be
  tampered with, and it reads untrusted content. So it never holds a credential of the
  server's, and the two meet only inside the recipe process.
- The recipe process holds no token and no database address. Everything it learns, it is
  handed as data by the worker host over an IPC channel. The one thing of value among it is a
  secret for a service of the organization's — handed to a recipe that declares it, when it
  asks (§4.8).
- Everything the recipe process returns is validated, cut to size and scanned for secrets by
  the host before it is stored.
- How far the operating system confines the recipe process beyond that is a setting of the
  installation: the isolation level (§12.3).
- The credential that can write exists only in the `remediator`. The process exposed to people
  (`api`) holds no provider credential at all.

### 3.4 Source layout

| Package | Contents | Published |
|---|---|---|
| `@lanterna-rubra/sdk` | `defineRecipe`, the context types, parsers, the testing helpers. | npm |
| `@lanterna-rubra/declarative` | The YAML formats — recipe, policy, exemption, configuration — their schemas and the compiler of declarative recipes. | npm |
| `@lanterna-rubra/core` | The engine shared by the server and `lr`: executor, fingerprints, dependency graph, policies and scoring, fix generation and verification, redaction, the provider and extension interfaces. | npm |
| `@lanterna-rubra/provider-github` | The GitHub provider, and a stand-in for the GitHub API used by the tests. | npm |
| `@lanterna-rubra/provider-azure-devops` | The Azure DevOps provider, and a stand-in for its API used by the tests. | npm |
| `@lanterna-rubra/standard-catalog` | Recipes the tests and the scale trials run with. No part of what is built. | no |
| `@lanterna-rubra/cli` | `lr`. | npm |
| `@lanterna-rubra/store` | The database schema, migrations and queries. | no |
| `@lanterna-rubra/server` | The `lanterna-rubra` executable: every role. | as an image |
| `@lanterna-rubra/ui` | The web UI, embedded in the server executable. | no |

### 3.5 Technology

| Area | Choice |
|---|---|
| Language and runtime | TypeScript on Bun, which is also the package manager, bundler and test runner. |
| Packaging | `bun build --compile`: the server is one self-contained executable, which its image holds. `lr` runs on Bun from its npm package, and compiles the same way from the source. |
| HTTP | Bun's own server and its routes, with no framework over them; the OpenAPI document is generated from the Zod schemas that validate requests and responses. |
| Database | PostgreSQL, accessed through Kysely. Developed and tested on PostgreSQL 18. |
| Job queue | A table in PostgreSQL, claimed with `SELECT … FOR UPDATE SKIP LOCKED` and held under a lease. |
| Validation | Zod, for recipe parameters, configuration files and API payloads. |
| Provider client | A thin typed client over `fetch`. Rate-limit state is shared across processes through the database. |
| Web UI | SolidJS, bundled by Bun, embedded in the server executable and served from memory. |
| Recipe isolation | A separate process without credentials, which on Linux gives up the file system and the network before it is handed a recipe. Optionally the operating system's sandbox: bubblewrap on Linux, `sandbox-exec` on macOS. |

### 3.6 Providers

Two providers are built, and a connection names one. An installation may hold connections at
both: a run reads and evaluates them together, each is paced and paused by its own provider's
limits, and each is written to with its own credentials. The engine asks the same things of
both (§15); what differs is what the provider has.

| | GitHub | Azure DevOps |
|---|---|---|
| Where | github.com, or a GitHub Enterprise Server named by `apiUrl` | Azure DevOps Services, `dev.azure.com` |
| A connection covers | An organization, or a personal account | One project of an organization. Another project is another connection. |
| A repository's `fullName` | `<organization>/<repository>` | `<project>/<repository>`. Neither name can hold a `/`; both may hold spaces. |
| Credentials | A GitHub App. A token in its place reads and never writes. | Two personal access tokens: one that reads, one that writes. Or, in place of either, a service principal of Microsoft Entra ID. |
| What a worker is handed | A token minted for the job: one repository, read, at most an hour | What the connection is read with, as it is: the service has no token for one repository (§12.2). A personal access token, which lasts as long as it does; or a service principal's token, which lasts at most an hour. |
| A commit by the engine | Made as the App, and shown as verified | A push by the account the token is of. Not signed. |
| Custom properties, topics, languages | Read | None: the service has none |
| A description, an archive, the time of the last push | Read | None: a repository has no description and cannot be archived, and the last push is not reported |
| Protection of the default branch | Classic branch protection and rulesets | Branch policies (§4.9) |
| Fetching a repository | A token and an archive | Three requests: the commit, its tree — an archive there has no file modes — and the archive |
| A file in LFS | Its pointer, unless the repository puts objects in archives | Its pointer |
| The text of a pull request | Up to 60,000 characters | Up to 4,000; what does not fit is posted as a comment with it |
| Labels | Only those the repository already has | Every one asked for: a label exists by being put on |
| Files that need a permission of their own | `.github/workflows/` | None |
| A fix that adds an executable file | Delivered | Refused, with that reason: a push through the service's API cannot make a file executable. One it edits stays executable. |
| A pull request whose branch is deleted | Closed by the provider | Left open by the service; the engine closes it (§8.7) |
| Sign-in | Through the GitHub App | None of its own |

A setting the provider has no counterpart for is **absent**, never `false` (§4.9), and a
recipe that has nothing to read at a provider declares the others in `providers` and is
`not_applicable` there (§4.5).

---

## 4. Recipes

### 4.1 Where a recipe lives

| File in the control repo | Kind |
|---|---|
| `recipes/<id>/recipe.ts` (or `.js`, `.mjs`) | TypeScript |
| `recipes/<id>.ts` | TypeScript, single file |
| `recipes/**/*.yml` or `.yaml` | Declarative |

Files under a `fixtures/` directory and `*.test.*` files are never recipes.

A recipe also reaches the catalog from a package the control repo names (§4.14), where it
lives in the same places under the package's own `recipes/`.

### 4.2 Manifest

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Stable, unique, kebab-case. In a catalog, a package's recipe has the namespace of its package before it (§4.14). |
| `version` | yes | Semver. |
| `title`, `description` | yes | What must be true, and why it matters. Shown to the owner of a failing repository and in fix pull requests. |
| `severity` | yes | `critical`, `high`, `medium` or `low`. Decides the default weight in the score and the order of fixes. |
| `category`, `tags`, `docsUrl` | no | Grouping, and a link to the full standard. |
| `appliesTo` | no | Which repositories the recipe is about (§4.5). |
| `dependsOn` | no | Recipes that must pass first (§4.6). |
| `inputs` | no | What the result depends on: `content`, `settings`, `org`, `external`, `clock`. Default `["content"]` (§6.4). |
| `ttl` | with `external` | How long a result that depends on the outside world stays valid: `30m`, `12h`, `7d`, `2w`. |
| `providers` | no | Restricts the recipe to named providers. A local checkout is never excluded. |
| `params` | no | A schema of parameters, each with a default (§4.7). |
| `network` | no | Hosts the recipe may call. Default: none. |
| `secrets` | no | Secrets the recipe may ask for, by name: `SONAR_TOKEN` (§4.8). Default: none. |
| `check` | yes | The rule. |
| `fix` | no | The remedy (§4.10). |

An invalid manifest fails when the recipe is defined, naming the field.

### 4.3 What a check returns

A check returns `pass` or `fail`, and nothing else.

- `pass` may carry `data` for recipes that depend on this one.
- `fail` must carry a human-readable `message`, and may carry `evidence` — a list of
  `{ path?, line?, detail }` — and `data`.
- Evidence larger than 64 KB is truncated and the result is flagged as truncated.

### 4.4 Statuses

Every (repository, recipe) pair has a **raw status** — what the evaluation produced — and an
**effective status** — the one that counts in scores, findings and history.

| Status | Meaning | Set by | Counts in the score |
|---|---|---|---|
| `pass` | The repository complies. | Recipe | Yes, for |
| `fail` | The repository does not comply. | Recipe | Yes, against |
| `not_applicable` | `appliesTo` did not match, or a dependency was not applicable. | Engine | No |
| `blocked` | A dependency failed, errored or was itself blocked. | Engine | No |
| `error` | The outcome could not be determined. | Engine | No |
| `exempt` | Effective status only: an exemption in force covers a raw `pass` or `fail`. | Engine | No |

"Warning" is deliberately not a status. A standard that should be visible without counting is
expressed by the `advisory` enforcement of a policy (§7.1).

An `error` carries a kind:

| `error.kind` | Meaning | Counts against the recipe in the circuit breaker |
|---|---|---|
| `exception` | The recipe threw, or was stopped for exceeding its memory limit. | Yes |
| `timeout` | The recipe exceeded its time limit. | Yes |
| `invalid_result` | The recipe returned something that is not a result. | Yes |
| `invalid_params` | The recipe's parameters do not satisfy its schema. | Yes |
| `provider` | The repository's content could not be fetched, after retries. | No |
| `infrastructure` | The evaluation could not be carried out: the recipe process failed, or the job's limits were reached. | No |

An `error` is a property of the engine or the recipe, never of the repository: it lowers no
score, and never stops the other recipes of the repository.

### 4.5 Applicability

`appliesTo` states which repositories a recipe is about. When it does not match, the result is
`not_applicable` and `check` is not called. It is one of:

- a declarative matcher: `attributes` (every listed attribute must match; a list means "any of
  these") and `fileExists` (at least one path or glob must exist);
- in a TypeScript recipe, a function `(ctx) => boolean | Promise<boolean>`.

Attribute values are compared as strings.

### 4.6 Dependencies

`dependsOn` declares that a recipe is meaningful only once another has passed.

| The dependency's raw status | The dependent is |
|---|---|
| `pass` | evaluated |
| `not_applicable` | `not_applicable` |
| `fail`, `error`, `blocked` | `blocked` |

- The catalog must form a directed acyclic graph. Cycles and unknown ids are rejected when the
  catalog is validated.
- Within a repository, recipes execute in dependency order.
- `ctx.dep(id)` returns the dependency's `{ status, data }`. Asking for a recipe that is not in
  `dependsOn` is an error.
- A recipe may depend on a recipe of a package the control repo names, by the id the catalog
  has for it: `<namespace>.<id>` (§4.14).
- A recipe that an applied recipe depends on is evaluated even where no policy applies it,
  and then counts nowhere (§7.2).

### 4.7 Parameters

A recipe declares its parameters as a Zod schema (`z` is re-exported by the SDK), or, in YAML,
as typed entries (`string`, `number`, `boolean`). Every parameter must have a default: a recipe
must run unconfigured, and validation rejects one that cannot. Values come from the policy
entry that applies the recipe. Invalid values produce `error` of kind `invalid_params` before
`check` runs.

### 4.8 The context

`check(ctx)` receives the only door a recipe has to the outside world. Calls that leave the
recipe are asynchronous and exchange plain data, so that a recipe behaves identically in a
separate process.

| Member | What it is |
|---|---|
| `ctx.repo` | `name`, `fullName`, `provider`, `defaultBranch?`, `headSha?`, `visibility?`, `topics`, `languages`, `attributes`. |
| `ctx.files.exists(pathOrGlob)` | True for a file or directory, or when a glob matches anything. |
| `ctx.files.read(path)` | The file as text. Rejects when it is missing or larger than 5 MB. |
| `ctx.files.readJson(path)`, `readYaml(path)` | Parsed content. |
| `ctx.files.glob(patterns)` | Paths of matching files, sorted. |
| `ctx.files.list(dir?)` | `{ path, size }` for every file, sorted. |
| `ctx.settings.get()` | The repository's settings in a provider-neutral form (§4.9). |
| `ctx.org.exists(handle)`, `team(slug)`, `members(team)` | The organization's directory. |
| `ctx.dep(id)` | `{ status, data }` of a recipe in `dependsOn`. |
| `ctx.params` | Validated parameters. |
| `ctx.http.fetch(url, init?)` | Outbound HTTP, only to hosts listed in `network`; refused before connecting otherwise. |
| `ctx.secrets.get(name)` | The value of a secret listed in `secrets`; refused otherwise. |
| `ctx.clock.now()` | The time of the run — the same for every repository of a run. |
| `ctx.log.debug/info/warn(message, fields?)` | Diagnostics, kept with the evaluation record. |
| `ctx.changes.write/delete/move` *(fix only)* | Record changes to files. |
| `ctx.templates.render(name, vars?)` *(fix only)* | Render a Handlebars template of the control repo. A missing template or variable is an error. |

Paths are relative to the repository root and use `/`. Absolute paths, `..`, anything under
`.git/`, and symbolic links that point outside the repository are refused. The view is
read-only.

A recipe never receives a credential of the server's — no provider token, no database
address —, never runs `git`, and never opens a pull request.

**Secrets.** A recipe that calls a service of the organization's has to authenticate to it. It
declares the secrets it needs by name, in `secrets`, and asks for each with `ctx.secrets.get`.

- A name is upper-case letters, digits and underscores. Whoever runs the recipe sets the
  secret `NAME` as the environment variable `LR_SECRET_NAME`, or names a file that holds it
  with `LR_SECRET_NAME_FILE`: the workers of a server, a person running `lr`. Nothing else of
  the environment can be had — no setting of the server's is under that prefix — and the
  engine reads no secret store: an installation that keeps its secrets in one fills the
  workers' environment from it.
- A recipe is handed the secrets it declares and no other, whatever the environment holds.
  The declaration is part of the manifest: reviewed in the control repo with the hosts the
  value can be sent to, shown by the API, and checked by the worker — not by the recipe
  process — each time a value is asked for.
- A recipe is evaluated only where every secret it declares is set. Where one is not, the
  recipe is not evaluated and neither is what depends on it: on a server that is an `error`
  of kind `infrastructure` naming the variable; `lr` reports the recipe as skipped.
- The values are kept out of everything stored, logged and printed: messages, evidence,
  errors, a recipe's logs, the output of a recipe process that failed, the server's own log
  lines, the title and the body of a pull request. A value is recognized as it is, in base64,
  and encoded for a URL. A fix whose change holds a value — in a file or in a file's name —
  is refused whole (§8.4).
- A value is read when a process starts. Declarative recipes declare none: they have no check
  that calls a service.

### 4.9 Repository settings

`ctx.settings.get()` returns a snapshot taken when the repositories were listed. Every field is
optional: a provider that has no such concept leaves it out.

| Path | Meaning |
|---|---|
| `visibility` | `public`, `private` or `internal`. |
| `description`, `homepage` | Absent when empty. |
| `lastPushAt` | Time of the last push to any branch. |
| `defaultBranch.name` | |
| `defaultBranch.protected` | The branch cannot be freely pushed to. |
| `defaultBranch.requiresPullRequest`, `requiredApprovals`, `requiresCodeOwnerReview` | `requiredApprovals` is 0 when pull requests are not required. |
| `defaultBranch.requiresStatusChecks`, `requiredStatusChecks` | The names of the required checks, sorted. |
| `defaultBranch.allowsForcePush`, `allowsDeletion`, `requiresLinearHistory`, `requiresSignedCommits` | |
| `merge.allowMergeCommit`, `allowSquash`, `allowRebase`, `allowAutoMerge`, `deleteBranchOnMerge` | |
| `features.issues`, `wiki`, `projects`, `discussions` | Whether the feature is enabled. |
| `raw` | Parts of the provider's own payload. A recipe that reads it declares `providers`. |

On GitHub, `defaultBranch` combines classic branch protection and rulesets: each field states
what is enforced, whichever mechanism enforces it. A recipe reads the snapshot its result is
filed under, never a live value.

At Azure DevOps the snapshot is read from the project's branch policies. A policy counts when
it is enabled, blocks, and applies to the default branch — by the branch's name, by a prefix
of it, as "the default branch", or to every repository of the project. One that only advises,
is switched off, or is on another branch protects nothing.

| Path | At Azure DevOps |
|---|---|
| `visibility` | The project's: a repository has none of its own. |
| `defaultBranch.name` | The bare name, as everywhere. |
| `defaultBranch.protected`, `requiresPullRequest` | True when at least one policy counts: with one, nothing reaches the branch but through a pull request. |
| `defaultBranch.requiredApprovals` | The least number of the *minimum number of reviewers* policies that count; 0 without one. |
| `defaultBranch.requiresStatusChecks`, `requiredStatusChecks` | *Build validation* policies, by their display name or `build/<definition>`, and *status check* policies, by genre and name; sorted. |
| `defaultBranch.requiresLinearHistory` | True when a *merge strategy* policy allows no merge commit. |
| `merge.allowMergeCommit`, `allowSquash`, `allowRebase` | The *merge strategy* policy; all true without one. |
| `raw` | The policy configurations that count, as the service gave them — among them required reviewers by path, comment resolution and linked work items, which have no field of their own. |
| `description`, `homepage`, `lastPushAt`, `features`, `defaultBranch.requiresCodeOwnerReview`, `allowsForcePush`, `allowsDeletion`, `requiresSignedCommits`, `merge.allowAutoMerge`, `deleteBranchOnMerge` | Absent. The service has no such setting, chooses it per pull request, or — force push and deletion — answers it as a permission of whoever asks. |

### 4.10 Fixes

A recipe may implement `fix(ctx, result)`. It receives everything `check` has, the failing
result, `ctx.changes` and `ctx.templates`, and returns the `title` and `body` of the pull
request that will carry the change.

A fix writes nothing. It records a **change set**, and the engine:

1. rejects it if it is empty, changes nothing, or names a path outside the repository or under
   `.git`;
2. applies it to a copy of the content in memory and runs the recipe's dependencies and the
   check itself again;
3. discards it, as a rejection recorded against the recipe, unless every one of them passes.

Only a verified change set is ever shown, written by `lr fix --apply`, or delivered by a
server (§8).

### 4.11 Declarative recipes

A declarative recipe is a YAML document (`apiVersion: lanterna-rubra/v1`, `kind: Recipe`) with
`metadata` — the manifest fields — and `spec`: `appliesTo`, `dependsOn`, `inputs`, `providers`,
`params`, `check`, `failureMessage`, `fix`. It compiles to exactly what `defineRecipe`
produces; the rest of the engine does not distinguish the two.

**Checks.** A check is exactly one of:

| Primitive | Passes when |
|---|---|
| `fileExists: <path or glob>` | Something matches. |
| `fileAbsent: <path or glob>` | Nothing matches. |
| `fileMatches: { path, pattern, flags? }` | The file exists and matches the regular expression. |
| `fileNotMatches: { path, pattern, flags? }` | The file is missing or does not match. |
| `jsonPath`, `yamlPath`, `tomlPath: { file, path, <operator> }` | The value at the path satisfies the operator. A missing or unparseable file fails the check; it is not an `error`. |
| `setting: { path, <operator> }` | The repository setting satisfies the operator. |
| `allOf`, `anyOf`, `not` | Combinators, nesting freely. |

Operators: `exists: true|false`, `equals`, `matches`, `oneOf`, `gt`, `gte`, `lt`, `lte`. Any
node may carry `message` to replace its generated failure text.

A recipe that uses `setting` depends on `settings` without declaring it, and a recipe that uses
nothing else is evaluated without downloading the repository.

**Fixes.** `spec.fix` has an optional `title` and `body` and one step, or a list of `steps`
applied in order:

| Step | Effect |
|---|---|
| `createFile: { path, content \| template, vars? }` | Does nothing if the file exists. |
| `deleteFile: { path }` | Does nothing if it is missing. |
| `setJsonPath: { file, path, value }` | Keeps indentation, key order, comments and the final newline. |
| `setYamlPath: { file, path, value }` | Keeps comments and key order; replacing a whole list or mapping may normalize spacing. |
| `appendLine: { file, line }` | Does nothing if the line is present. |
| `replaceRegex: { file, pattern, replacement }` | |

Every step is idempotent. String values may refer to `{{params.<name>}}` and
`{{repo.<field>}}`; a value that is exactly one reference keeps the parameter's type.

JSON Schemas of the four formats — recipe, policy, exemption, configuration — are part of
`@lanterna-rubra/declarative`. Errors name the file, the YAML path and the line.

### 4.12 Testing recipes

`@lanterna-rubra/sdk/testing` runs recipes through the real engine under `bun test`.

- `testRecipe(target, cases, options?)` registers one test per case. A case gives a repository
  state (`fixture`, a directory; or `files`, inline) and the expected status, and may assert on
  `message`, `evidence`, `data` and the fix (`fix: true` — a fix must be produced and must make
  the check pass; `fix: { files }` — and the resulting content). It may supply `params`,
  `settings`, `org`, `deps`, `repo` and `now`; `secrets`, the values of the secrets the recipe
  declares, which never come from the environment of the test; and `http`, a function that
  answers the requests the recipe makes to the hosts it declares, in place of the network.
- `runRecipe(recipe, state)` returns the outcome, for assertions `testRecipe` does not offer.
- Fixtures are read as they are and never modified, including by fixes.

### 4.13 Where recipes come from

The product has no recipes of its own. A catalog holds the recipes of the control repo (§4.1)
and those of the packages the control repo names (§4.14), and nothing else: neither `lr` nor
the server carries a recipe or a template.

- A control repo made by `lr init` starts with four packages of the project's library of
  recipes — `@lanterna-rubra/recipes-contents`, `-docs`, `-ownership` and `-settings` — as
  dependencies and as names under `catalog.packages`, and with a baseline policy that enforces
  fourteen of their recipes. They are the control repo's from then on, to keep, drop or add to.
- Outside a control repo and a package of recipes, `lr run` and `lr fix` have nothing to
  evaluate with, and end with a usage error that says so.
- Versions up to 0.4 carried fourteen recipes, the standard catalog, and a setting,
  `catalog.standard`. A configuration that still has the setting is refused, and the message
  says to remove it. A catalog version built by those versions may hold standard recipes: it
  stays readable, its recipes are recorded as `standard`, and no build makes one again. The
  configuration such a version stored has the setting too, and is read without it: where a
  stored configuration has a field the schema no longer has, the field is left out, and
  whatever else does not fit is an error as it is in a file.

### 4.14 Recipes from packages

A control repo may name packages of recipes: `catalog.packages` in `lanterna-rubra.yml` lists
them, each by name or as a name with a namespace and the part of the package to take. A package is an npm package laid out like a control repo — `recipes/` as in
§4.1, and `templates/`.

**What is loaded.** Each named package must be a dependency in the control repo's
`package.json`. A build of the catalog installs the control repo's dependencies exactly as its
lockfile says, running no package scripts, and then loads the recipes of each named package
from where it was installed: declarative recipes are compiled, TypeScript recipes are bundled,
and both are stored in the catalog version as the organization's own are. The version of a
package is the one the lockfile installs, so a new version arrives as a commit to the control
repo and never by itself. A package that is installed and not named contributes nothing.

The build fails, and the catalog in use stays, when a named package is not a dependency, is not
installed, or has no recipes.

**The engine a package was written for.** A package says which versions of the recipe SDK it
works with as a peer dependency on `@lanterna-rubra/sdk` in its `package.json` — a range, as
npm writes one. The recipe SDK and the engine have one version.

| The package's statement | |
|---|---|
| includes the installation's version | The package is loaded. |
| leaves it out | The build fails before any recipe of the package is loaded. The error names the package, its version, its statement and the installation's version, and says whether a newer or an older version of the package is the one to look for. |
| is absent, or names no version (`latest`, `workspace:*`) | The package is loaded, unchecked. `lr validate` reports it as a warning. |

A version on the way to a release — `0.4.0-rc.1` — is held to what the release will be.

**Namespaces.** Every named package has a namespace, and in the catalog the id of each of its
recipes is `<namespace>.<id>`: the recipe `readme-exists` of a package whose namespace is `docs`
is `docs.readme-exists`. That is the id everywhere outside the package — in a policy, an
exemption, a result, the API, the UI and `lr`. The recipes of the control repo have no
namespace.

- The namespace is the last part of the package's name, without its scope and without a leading
  `recipes-` or `lanterna-rubra-recipes-`: `@acme/recipes-node` and `recipes-node` both give
  `node`. Whatever is not a lowercase letter, a digit or a dash becomes a dash.
- An entry of `catalog.packages` may give the namespace itself: `{ name: "recipes-node", as: plain-node }`.
- Two named packages with one namespace fail the build; the message names both and says to give
  one of them another. So does a name that gives no namespace, and an `as` that is not one.
- Inside a package nothing changes: its recipes are written with their own ids, name each other
  in `dependsOn` and `ctx.dep` by those ids, and are tested by them. A name with a dot in it is
  the recipe of another package, by the namespace the control repo knows that package under.
- A recipe of the control repo and a package's recipe never share an id, so neither replaces
  the other. To use a recipe of its own in place of a package's, a control repo leaves the
  package's out (below) and names its own in its policies.

Templates are not in a namespace: they have one set of names. A template of one name in two
packages fails the build, and a template of the control repo's own replaces a package's of the
same name.

**Part of a package.** An entry of `catalog.packages` is a name, or a name with what to take:

| Entry | What enters the catalog |
|---|---|
| `"@acme/recipes-node"` | Every recipe of the package. |
| `{ name, include: [...] }` | Only the recipes named. |
| `{ name, exclude: [...] }` | Every recipe but those named. |

`include` and `exclude` hold the package's own ids — without the namespace — or globs of them
(`node-version-*`). An entry with both is refused; so is a pattern that matches no recipe of the
package, and the message lists the recipes it has. A recipe that is left out is not in the
catalog: a policy that names it fails validation, and a recipe that depends on it fails the
build with a message that says the control repo left it out.

**Where a recipe came from.** A catalog version records, for each of its recipes, whether it
is the control repo's own or a package's, and for a package's recipe the package and its
version. The API, a recipe's page and `lr validate` show it. A recipe's digest
is computed from what runs, as for any recipe (§6.3), and for a package's recipe from its
namespace as well: a new version of a package re-evaluates those of its recipes that are
documents only where they changed — the ones written as code are evaluated again after any
commit to the control repo (§6.3) — and a package given another namespace is evaluated anew.

**Installed is not applied.** A package's recipe is evaluated only where a policy names it,
or where a recipe that is applied depends on it (§7.2). The implicit policy of a control repo
without policies never covers it. Naming a package therefore changes no result and no score
until a policy is changed as well.

A package's recipes run at the isolation level and within the limits of any recipe, and their
fixes are delivered under the same guardrails.

**Writing a package.** A package of recipes says what it is in its `package.json`:
`"lanterna-rubra": { "kind": "recipes" }`. That statement is for `lr` (§9.3), which works in
such a directory as it does in a control repo; a build of the catalog does not read it, and
loads any named package that has recipes. A package has no `lanterna-rubra.yml`, no policies
and no exemptions: those are an organization's. A directory that has both the statement and a
`lanterna-rubra.yml` is a control repo.

In a package of recipes:

| Command | What it does there |
|---|---|
| `lr init --package [--name <name>]` | Creates one: a `package.json` with the statement, a name and a version, `files` that publish `recipes/` and `templates/`, the versions of the recipe SDK it works with — those compatible with the `lr` that made it — and one worked example. |
| `lr recipe new` | Scaffolds a recipe as in a control repo, and writes to no policy. |
| `lr test` | Runs the recipes' tests. |
| `lr validate` | Checks the recipes as in a control repo, the templates their fixes render, and the package: a name it can be published under, a version, at least one recipe, and `files` that leaves out neither `recipes/` nor a `templates/` that exists. A statement of SDK versions that is missing, or that leaves out this `lr`, is reported as a warning; so are `policies/` or `exemptions/`, which are not read, and a name that gives no namespace. It says which namespace the package's name gives its recipes. |
| `lr run`, `lr fix` | Evaluate a checkout with the package's own recipes, each enforced and under its own id, and with no others unless `--recipe` or `--all-recipes` asks for them. |
| `lr policy new` | Refused: it needs a control repo. |

The ids `lr init --package` and `lr recipe new` scaffold in a package say nothing of the
package — `changelog-exists` — since a catalog puts the namespace before them. The template
they scaffold begins with the package's subject — for a package named `@scope/recipes-node`,
`node-changelog.md.hbs` — since template names are one set across every package a control repo
names. Nothing requires a template's name to begin so.

---

## 5. The control repo and configuration

### 5.1 Layout

```text
control-repo/
├── lanterna-rubra.yml        connections, schedule, scope, limits, scoring
├── recipes/                  §4.1
├── policies/                 any file name, any depth; several documents per file allowed
├── exemptions/               the same
├── templates/                Handlebars templates for fixes
└── package.json, lockfile    the recipes' dependencies, and the packages of recipes (§4.14)
```

- The server follows one ref of the control repo (`LR_CONTROL_REF`; default: its default
  branch). At the start of a run it resolves the ref to a commit and builds, or reuses, the
  catalog version of that commit. A run uses exactly one catalog version from start to finish.
- A control repo that fails validation never replaces a valid one: the run that meets it fails
  in its first stage, and results, scores and exemptions stay as the last valid version left
  them.
- The control repo may be a repository at the provider or a directory.

### 5.2 `lanterna-rubra.yml`

`apiVersion: lanterna-rubra/v1`, `kind: Config`. Every section but `connections` is optional.

| Section | Setting | Default | Meaning |
|---|---|---|---|
| `connections[]` | `id` | — | A name of the installation's choosing. Never reused for another organization. |
| | `provider` | — | `github` or `azure-devops`. |
| | `organization` | — | The organization, or on GitHub a personal account. |
| | `project` | — | Azure DevOps: the project whose repositories are evaluated. Required there, and refused on GitHub. |
| | `apiUrl` | github.com | GitHub: the API of a GitHub Enterprise Server. Refused for Azure DevOps. |
| | `mode` | `read-only` | `read-write` declares that the engine may open pull requests here. |
| | `allowWorkflows` | `false` | GitHub: whether a fix may change files under `.github/workflows/`. Refused for Azure DevOps, where no file needs a permission of its own. |
| | `pacePerMinute` | `700` on GitHub, `600` at Azure DevOps | The pace at which downloads of the connection's repositories are handed out, in the unit its provider counts in: rate-limit points on GitHub, requests at Azure DevOps. `0` turns pacing off (§6.8). |
| `schedule` | `cron` | `0 1 * * *` | Five fields — minute, hour, day of month, month, day of week — with names allowed for months and weekdays, or a nickname such as `@daily`. A value out of range is refused when the configuration is read. |
| | `timezone` | `UTC` | An IANA time zone. Also the zone in which a day is a day. |
| | `fullRunEveryDays` | `7` | A scheduled run re-evaluates everything when the last full run is this old. `0` turns it off. |
| `scope.exclude` | `archived`, `disabled`, `empty`, `forks` | all `true` | Which repositories are left out. |
| `catalog` | `packages` | none | Packages of recipes that are part of the catalog: each a name, or `{ name, as, include, exclude }` — the namespace of its recipes, and which of them enter the catalog (§4.14). |
| `execution` | `isolation` | — | The least isolation recipes may run at. A requirement, not a switch (§12.3). |
| | `recipeTimeoutSeconds` | `60` | One recipe on one repository. |
| | `jobTimeoutSeconds` | `600` | All recipes on one repository. |
| | `memoryLimitMb` | `1024` | Memory the recipes of one repository may use. |
| | `maxArchiveMb` | `4096` | Largest repository, uncompressed, that is downloaded. |
| | `maxAttempts` | `3` | Tries before a repository is given up for the run. |
| `retention` | `evaluationDays` | `90` | How long evaluation records are kept. |
| | `changeSetDays` | `30` | How long the content of a fix is kept after the fix ended. |
| | `previewDays` | `7` | How long a preview's report and results are kept. |
| `remediation` | `paused` | `false` | Stops every write to every repository. |
| | `dryRun` | `false` | Fixes are generated, verified and kept; nothing is delivered. |
| | `maxOpenPerRepository` | `3` | Open pull requests of the engine's in one repository. |
| | `maxNewPerRun` | `50` | New pull requests one run may open by itself. |
| | `maxNewPerRecipePerRun` | `20` | The same, for one recipe. |
| | `declineCooldownDays` | `30` | After a declined pull request: how long nothing is proposed by itself for that finding. |
| | `declineThreshold`, `declineMinSample` | `0.3`, `10` | When a recipe's auto mode is suspended (§8.9). |
| | `maxFiles`, `maxChangeSetMb` | `100`, `1` | What one fix may change. |
| | `forbiddenPaths` | none | Globs of paths no fix may touch. |
| | `titlePrefix` | `[lanterna-rubra]` | What the title of every pull request begins with. |
| | `exemptionHelp` | empty | The installation's own words, in every pull request, on how to ask for an exemption. |
| | `labels` | `true` | Label pull requests, with labels the repository already has. |
| | `requestsPerMinute`, `requestsPerHour` | `60`, `400` | The most requests that create content on one connection (§8.12). |
| `access.signIn` | `organizationMembers` | `true` | Whether the members of every connected organization may sign in (§10.1). |
| | `users` | none | Logins that may sign in, members or not. |
| `access.session` | `idleMinutes`, `maxHours` | `720`, `168` | How long a session lasts without a request, and at most (§10.2). The first cannot be longer than the second. |
| `access` | `badges` | `false` | Whether score badges are served (§9.4). |
| `circuitBreaker` | `errorRatio`, `minSample` | `0.2`, `20` | When a recipe is suspended for the rest of a run (§6.7). |
| `scoring` | `weights` | critical 10, high 5, medium 2, low 1 | Weight by severity. |
| | `grades` | A 90, B 75, C 60, D 40 | The lowest score of each grade. |
| | `criticalCap` | `C` | The best grade while an enforced critical recipe fails; `none` turns the cap off. |
| `exemptions` | `maxDays` | `180` | The longest an exemption may still have to run. |
| `rollups` | `dimensions` | none | Attributes to keep group scores for, besides the built-in groups. |

`scoring`, `exemptions` and `rollups` are read by `lr` as well, so that a score computed on a
laptop is the score the server stores. A change to `schedule` applies from the run after the
one that picks it up.

What an organization decides about its installation is in this file; the environment of a
process (§5.3) holds its secrets, what it needs before it can read the file, and what is a
fact of one process. A change to a pace or to `access` applies from the run that reads it,
with no process started again:

- **`access`** is what the file said at the last run that read the control repo — the run of a
  preview never counts, and a file that could not be read changes nothing. The API asks for it
  at most every five seconds. Who may sign in holds from the next sign-in; the idle time of a
  session, from its next request; the longest a session lasts, for sessions opened from then
  on; badges, from the next request for one. Before an installation's first run the defaults
  hold.
- **A connection's pace** is stored with the connection at the catalog stage of a run, and
  holds for the downloads handed out after it.
- **The pace of writing** is read at every round of delivering.

### 5.3 The environment of a process

What a process needs before it can read anything else. A variable marked *secret* may also be
given as `<NAME>_FILE`, the path of a file holding the value.

| Variable | Roles | Meaning |
|---|---|---|
| `LR_DATABASE_URL` *(secret)* | all | **Required.** |
| `LR_CONTROL_REPO` | `all`, `scheduler` | **Required.** A URL of a repository in a connected organization, or a directory. |
| `LR_CONTROL_REF` | `all`, `scheduler` | Branch, tag or commit to follow. |
| `LR_GITHUB_APP_ID`, `LR_GITHUB_PRIVATE_KEY` *(secret)*, `LR_GITHUB_INSTALLATION_ID` | `all`, `scheduler`, `remediator` | The GitHub App. |
| `LR_GITHUB_TOKEN` *(secret)* | `all`, `scheduler` | A token in place of an App. It never writes. |
| `LR_GITHUB_WRITE_APP_ID`, `LR_GITHUB_WRITE_PRIVATE_KEY` *(secret)*, `LR_GITHUB_WRITE_INSTALLATION_ID` | `all`, `remediator` | Optional: a second App used for writing alone. |
| `LR_GITHUB_API_URL` | any | Overrides the API address of every GitHub connection. |
| `LR_AZURE_DEVOPS_TOKEN` *(secret)* | `all`, `scheduler`, `remediator` | The personal access token every Azure DevOps connection is read with. |
| `LR_AZURE_DEVOPS_WRITE_TOKEN` *(secret)* | `all`, `remediator` | The token pull requests are opened with there. Without it such a connection is read-only, and says so. |
| `LR_AZURE_DEVOPS_TENANT_ID`, `LR_AZURE_DEVOPS_CLIENT_ID`, and `LR_AZURE_DEVOPS_CLIENT_SECRET` *(secret)* or `LR_AZURE_DEVOPS_CERTIFICATE_FILE` *(secret)* | `all`, `scheduler`, `remediator` | In place of `LR_AZURE_DEVOPS_TOKEN`: a service principal of Microsoft Entra ID, with a client secret or a certificate. |
| The same four after `LR_AZURE_DEVOPS_WRITE_` | `all`, `remediator` | In place of `LR_AZURE_DEVOPS_WRITE_TOKEN`: the principal that writes. |
| `LR_AZURE_DEVOPS_LOGIN_URL` | `all`, `scheduler`, `remediator` | Where Microsoft Entra ID is, when not `https://login.microsoftonline.com`. |
| `LR_API_TOKENS` *(secret)* | `all`, `api` | **Required.** `name:token` pairs; each token at least 16 characters. |
| `LR_PUBLIC_URL` | `all`, `api` | The address people reach the server at. Required for sign-in through GitHub. |
| `LR_SIGNIN_GITHUB_CLIENT_ID`, `LR_SIGNIN_GITHUB_CLIENT_SECRET` *(secret)* | `all`, `api` | Switch sign-in through GitHub on. |
| `LR_INTERNAL_TOKEN` *(secret)* | `scheduler`, `worker` | **Required** for these roles: the secret a worker presents to the token broker. |
| `LR_BROKER_URL` | `worker` | **Required**: where a scheduler listens. |
| `LR_SECRET_<NAME>` *(secret)* | `all`, `worker` | The secret `<NAME>`, for the recipes that declare it (§4.8). Any number. Refused by the other roles. |
| `LR_HOST`, `LR_PORT` | any | `0.0.0.0`, `8080`. |
| `LR_WORKER_CONCURRENCY` | `all`, `worker` | Repositories evaluated at a time by the process. Default `4`. |
| `LR_WORKER_STOP_SECONDS` | `all`, `worker` | How long a worker that is asked to stop goes on with what it holds before it gives the rest back (§13.2). Default `90`. |
| `LR_ISOLATION` | `all`, `worker` | `process` (default) or `sandbox` (§12.3). |
| `LR_WORK_DIR` | any | Directory for downloaded repositories and catalog builds. |
| `LR_LOG_LEVEL` | any | `debug`, `info` (default), `warn`, `error`. |
| `NODE_EXTRA_CA_CERTS` | any | A PEM file of certificate authorities trusted besides the public ones (§13.1). Read once, at start. |
| `LR_METRICS_PORT` | any | Serves metrics on this port (§9.5). Unset: no metrics. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` *(secret)* | any | The collector traces are sent to, and the headers it asks for (§9.5). Unset: no traces. |
| `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` | any | The name spans carry — default `lanterna-rubra` — and more to say of each. |
| `LR_TRACE_JOB_RATIO` | `all`, `worker` | The share of jobs traced though nothing went wrong with them. Default `0.01`. |

- A process checks all of its settings at start-up; when any is wrong it lists every problem
  and exits with code 2.
- Nine settings of the file were variables before, and none of the variables is read: a
  process that is given one — set, and not empty — lists it among the problems of its
  settings, with the field it became, and does not start. No form of deployment hands one
  over: the chart refuses the values that used to set them, and Docker Compose stops on an
  environment file that still sets one it used to pass on. They are
  `LR_PROVIDER_POINTS_PER_MINUTE` and `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE`
  (`pacePerMinute` of a connection at that provider), `LR_WRITE_REQUESTS_PER_MINUTE` and
  `LR_WRITE_REQUESTS_PER_HOUR` (`remediation.requestsPerMinute`, `requestsPerHour`),
  `LR_SIGNIN_USERS` and `LR_SIGNIN_ORG_MEMBERS` (`access.signIn`), `LR_SESSION_IDLE_MINUTES` and
  `LR_SESSION_MAX_HOURS` (`access.session`), and `LR_BADGES` (`access.badges`).
- A `worker` or `api` process that is given provider credentials refuses to start. The
  credentials for writing are accepted by the `remediator` (and `all`) alone: any other role
  that is given the Azure DevOps token that writes refuses to start.
- A `remediator` needs credentials that write at one provider at least: a GitHub App, or the
  Azure DevOps token that writes.

### 5.4 Attributes

Every repository has the built-in attributes `provider`, `name`, `full_name`, `default_branch`,
`visibility`, `topics` and `languages`, and every custom property it has at the provider. A
repository of Azure DevOps has `project` as well, and no topics, languages or custom
properties. On a local checkout, attributes come from `--attr` and `--context`.

One selector implementation serves policies, exemptions, campaigns, previews and a recipe's
`appliesTo`:

- `attributes`: every attribute listed must match; a list of values matches when the
  repository has any of them;
- `exclude`: repositories left out by name, `<provider>:<owner>/<name>`, with `*` as a
  wildcard. The owner is the organization on GitHub and the project at Azure DevOps:
  `azure-devops:Payments Platform/billing-api`.

The API's `attribute=name:value` filter selects exactly the repositories a selector with that
attribute matches.

### 5.5 Scope

Every repository reachable through a connection is in the inventory. Archived, disabled, empty
and forked repositories are out of scope unless configured otherwise. A repository out of scope
stays in the inventory with the reason, is not evaluated, and keeps its earlier results — as
does a repository that was deleted at the provider.

---

## 6. Evaluation

### 6.1 The stages of a run

A run goes through seven stages, in order. Each is recorded on the run with when it started
and finished and what it did. A run that is interrupted — by a crash, a restart, an upgrade —
continues from the stage it was in.

```mermaid
flowchart LR
    catalog["catalog<br/>build or reuse<br/>the catalog version"]
    inventory["inventory<br/>list repositories,<br/>settings, directory"]
    plan["plan<br/>compare fingerprints,<br/>enqueue jobs"]
    evaluate["evaluate<br/>workers run<br/>the stale recipes"]
    resolve["resolve<br/>policies, exemptions,<br/>findings, scores"]
    remediate["remediate<br/>follow and open<br/>pull requests"]
    finalize["finalize<br/>health, snapshots,<br/>retention"]

    catalog --> inventory --> plan --> evaluate --> resolve --> remediate --> finalize
    catalog -. "invalid control repo:<br/>the run fails, nothing changes" .-> failed(["failed"])
```

| Stage | What happens |
|---|---|
| `catalog` | The control repo's ref is resolved to a commit. If that commit was not built before, its dependencies are installed exactly as the lockfile lists them, without running any package's install scripts; every recipe is bundled; and the whole catalog — recipes, policies, exemptions, configuration — is validated. Any error fails the run here and nothing else changes. |
| `inventory` | Each connection's repositories are listed with their settings and attributes, and the organization's members and teams are read. A repository that disappeared is marked deleted; its results are kept. A connection whose inventory cannot be read keeps its previous inventory for this run, and the run says so. |
| `plan` | For every repository in scope and every recipe a policy applies to it — and what those depend on — the fingerprint of what the result depends on is compared with that of the stored result. Pairs with an unchanged fingerprint are **carried forward** without any work. The rest become jobs: one per repository, enqueued in the same transaction as the plan. |
| `evaluate` | Workers take the jobs (§6.5). |
| `resolve` | What the policies and exemptions make of the stored results: each result's enforcement, weight and effective status; results of recipes that no longer apply are retired; findings are opened and closed; scores are computed (§7). Only repositories with new results are visited — or all of them, when policies, exemptions or scoring changed, or an exemption expired. Nothing is evaluated here. |
| `remediate` | Only where a connection can be written to, or a fix was asked for: open pull requests are read and followed, and fixes are chosen, generated, verified and delivered (§8). On a read-only installation the stage does nothing and says so. |
| `finalize` | The run's health is computed and stored; the day's snapshot is written — a later run on the same day replaces it; records past their retention are removed. |

### 6.2 Kinds of run

| Kind | Started by | What it evaluates |
|---|---|---|
| `incremental` | The schedule; a request | What changed. |
| `full` | The schedule, when the last full run is `schedule.fullRunEveryDays` old; the first run of an installation; a request | Everything, ignoring fingerprints (§6.4). |
| `rescan` | A request, for one repository | Every recipe on that repository. |
| `recipe` | A request, for one recipe | That recipe, and the recipes that depend on it, on every repository. |
| `fix` | A person asking for a fix | One repository, as far as its head moved; then the fix is generated, verified and delivered. |
| `campaign` | Beginning or resuming a campaign | Nothing. It opens the campaign's pull requests at once, at its rate, from the stored results. |
| `preview` | A request for a preview | One recipe of a catalog built from a ref, wherever that catalog applies it. Nothing it finds is recorded as a result. |

**Rules.**

- One run is in progress at a time. A run asked for meanwhile waits its turn.
- A scheduled run that comes due while another is in progress is recorded as `skipped` and is
  not made up for.
- A run is `pending`, `running`, `completed`, `failed` or `skipped`, and records what started
  it — the schedule, a request (with the person or token), or start-up.
- The time recipes see (`ctx.clock.now()`) and fingerprints are computed against is fixed when
  the run starts.
- A run that fails leaves every stored result, finding, score and snapshot as it was.

### 6.3 Change detection

A recipe declares what its result depends on. The engine tracks a version of each input:

| Input | Version | Changes when |
|---|---|---|
| `content` | Head commit of the default branch | Anything is pushed to it. |
| `settings` | Hash of the normalized settings | A setting recipes can see changes. |
| `org` | Hash of the organization's members and teams | Somebody joins, leaves or changes team. |
| `clock` | The run's date | Every day. |
| `external` | The current time bucket of the recipe's `ttl` | The `ttl` runs out. |

The **fingerprint** of a (repository, recipe) pair is a hash of:

- the recipe's digest — the code or document that runs, which includes the version of the
  engine. For a recipe written as code that is its bundle as the catalog built it, and the
  catalog is built again for every commit of the control repo: such a recipe has a new digest
  with every catalog. A recipe that is a document has a new one when the document changed;
- the parameters the policies resolve for the recipe on this repository;
- the versions of the inputs the recipe declares, and only those;
- what recipes see of the repository itself: name, visibility, topics, languages, attributes;
- the fingerprints of the recipes it depends on.

A result is evaluated again exactly when its fingerprint changed, or its last status was
`error`. Consequences, which are guarantees:

- A night on which nothing changed evaluates nothing and downloads nothing.
- A push re-evaluates only recipes that declare `content`; a settings change only those that
  declare `settings`.
- A repository whose stale recipes read no files is evaluated without being downloaded.
- A change to a recipe re-evaluates that recipe and its dependents, everywhere it applies.
- **A commit to the control repo, whatever it changes, re-evaluates every recipe written as
  code**, and its dependents, everywhere they apply: a new catalog is taken as new code. A run
  that finds the control repo at the commit the run before it read builds nothing, and
  evaluates nothing for it.
- After an upgrade of the engine every result is evaluated again by the next run.
- A change of enforcement, weight, priority, selector, exemption or scoring adds nothing to
  that: no recipe that is a document is evaluated for it (§7.7).

### 6.4 Full runs and cache inconsistencies

A full run evaluates every pair, whatever its fingerprint. Every result that would have been
carried forward is compared with its fresh evaluation:

- when they agree, the result is marked as verified, counted as `confirmed`, and no evaluation
  record is written — a full run costs time and no storage;
- when they differ, the difference is a **cache inconsistency**: the recipe's result depends
  on something it did not declare. The run's health names the recipe and the count, and the
  fresh result replaces the stored one.

A rescan of one repository does the same for that repository.

### 6.5 Jobs

A job is the evaluation of one repository in one run. It names the head commit and the stale
recipes; the worker evaluates those and the dependency closure they need, in dependency order.

```mermaid
sequenceDiagram
    participant Q as PostgreSQL
    participant W as Worker host
    participant S as Scheduler (token broker)
    participant G as GitHub
    participant X as Recipe process

    W->>Q: claim a job (row lock, lease)
    opt a stale recipe reads files
        W->>S: token for this repository
        S->>G: mint a read token for one repository
        S-->>W: token
        W->>G: download the archive at the head commit
        W->>W: unpack to a private directory, within limits
    end
    W->>X: start one process for the job
    loop each recipe, in dependency order
        X->>W: context calls: files, settings, directory, HTTP, declared secrets
        W-->>X: data
        X-->>W: result
    end
    W->>W: validate, cut to size, redact secrets
    W->>Q: store results and evaluation records, complete the job
    W->>W: delete the directory, drop the token
```

- **Delivery is at least once; evaluation is idempotent.** A job is held under a lease that the
  worker renews. A job whose worker disappears is taken by another once the lease runs out —
  about a minute. Results already stored are not evaluated again.
- A failed job is retried with a growing delay, up to `execution.maxAttempts`. A job that is
  given up produces `error` results for its stale pairs, with the cause, and its repository
  counts as failed in the run.
- The recipes of one job share one process, started for the job and ended with it.
- The worker enforces `execution.recipeTimeoutSeconds`, `jobTimeoutSeconds` and
  `memoryLimitMb`. The memory limit is enforced by measuring the process a few times a second;
  a recipe can exceed it briefly before it is stopped.
- A repository larger than `execution.maxArchiveMb`, or with a malformed archive, is not
  retried. Unpacking refuses entries that would leave the directory.

### 6.6 When something goes wrong

| What happens | What the installation does |
|---|---|
| A recipe throws, times out or returns nonsense | That evaluation is `error` with the reason. The other recipes of the repository are unaffected. |
| A recipe errors on many repositories | The circuit breaker (§6.7). |
| A recipe declares a secret the workers were not given | It is not evaluated: `error` of kind `infrastructure`, naming the variable to set. What depends on it is not evaluated either. It does not count toward the circuit breaker. |
| A repository cannot be downloaded | Retried up to `execution.maxAttempts`. Then the recipes that needed files get `error` of kind `provider`; recipes that read only settings are evaluated all the same. |
| The provider's rate limit is reached | Work on that connection pauses until the limit resets. Nothing fails. |
| A worker dies | Its jobs are taken by other workers once their lease runs out. |
| A worker is asked to stop | It takes nothing more, gives back a job that waits for a token, and finishes the rest. A job or a fix that has not ended after `LR_WORKER_STOP_SECONDS` is ended and put back, without counting an attempt, to be taken at once. |
| No scheduler answers a worker that asks for a token | The worker keeps asking for two minutes, the job in its hands simply taking longer. Then it puts the job back, without counting an attempt, to be taken again a little later. A job waits for a scheduler for as long as it takes; none fails for one's absence. |
| A job kills every worker that touches it | After `execution.maxAttempts` starts it is given up, with `error` of kind `infrastructure`. |
| The scheduler dies | A standby takes over when the lease runs out and continues the run from its stage. Without a standby, the run continues when a scheduler is back. |
| The database is unreachable | Everything waits and retries. No state is kept outside the database. |
| The control repo is invalid | The run fails in `catalog`. The API keeps serving the results of the last good run. |
| The inventory of a connection cannot be read | That connection keeps its previous inventory for the run. |

### 6.7 The recipe circuit breaker

Within a run, once at least `circuitBreaker.minSample` evaluations of a recipe have finished
and more than `circuitBreaker.errorRatio` of them ended in an error of the recipe's own
(§4.4), the recipe — and everything that depends on it — is **suspended** for the rest of the
run. Its earlier results stay as they were. The run's health names it. The next run tries it
again.

### 6.8 The provider's rate limits

The server respects the provider's limits without being told.

- **The hourly budget.** The remaining budget is read from every response and shared across
  processes through the database. When it runs out, work on that connection pauses until the
  window starts afresh, then continues.
- **The pace per minute.** GitHub allows 900 points a minute, where a read costs 1 and a write
  5. Evaluating a repository costs 6: creating its token and downloading its files. The
  scheduler hands out tokens at the connection's `pacePerMinute` (700 when it is not written)
  — 116 repositories a minute. For a GitHub organization of any size this, not the engine, bounds
  a large run (§14.2).
- **Inventory** is read in pages of 50 repositories through GraphQL.
- **Writes** are paced apart from reads (§8.12).

At Azure DevOps the limit is counted in units the service does not show until a caller comes
near it. The pace there is in requests: fetching a repository takes three, and the scheduler
hands out downloads at the connection's `pacePerMinute` (600 when it is not written) — 200
repositories a minute. Whatever is set, what the service says is kept: a delay it asks for is
waited out, and when it says nothing remains the connection pauses until it says otherwise.
The inventory there is one request for the list, one for the project's policies and one for
each repository's head. One connection's limit never holds back another's.

### 6.9 The health of a run

Every finished run carries a `health` record:

| Field | Meaning |
|---|---|
| `repositories` | `inScope`, `planned`, `evaluated`, `failed`, `carriedForward`. |
| `pairs` | `total`, `stale`, `carriedForward`, and `retired` — results removed because policies no longer apply the recipe there. |
| `scores` | Repositories `scored` and `unscored`. |
| `findings` | `opened`, `closed`, and of those opened, `regressions`. |
| `exemptions` | `defined`, `active`, `begun`, `ended`, and `unmatched` — in effect, matching no repository in scope; each a warning in the log. |
| `remediation` | What the run did about fixes (§8.13). |
| `downloads` | Repository archives fetched. |
| `evaluations` | Evaluation records written, by status. |
| `confirmed` | In a full run: results found as stored. |
| `errors` | Evaluations that ended in `error`, by kind. |
| `suspendedRecipes` | Recipes the circuit breaker stopped. |
| `inconsistencies` | Per recipe, how many carried-forward results were found wrong. |
| `inventoryErrors` | Connections whose inventory could not be read. |
| `apiCalls` | Per connection, requests made to the provider, by kind. |
| `durationsMs` | Time spent per stage. |

A healthy night has no failed repositories, no errors, no suspended recipes and no
inconsistencies.

---

## 7. Policies, exemptions, findings and scores

### 7.1 Policies

A policy is a YAML document (`apiVersion: lanterna-rubra/v1`, `kind: Policy`) under
`policies/`.

| Field | Meaning |
|---|---|
| `metadata.name` | Unique. |
| `metadata.priority` | An integer. Higher wins. |
| `spec.selector` | Which repositories (§5.4). Absent: every repository. |
| `spec.recipes[].id` | The recipe. |
| `spec.recipes[].enforcement` | `enforced`, `advisory` or `off`. |
| `spec.recipes[].params` | Parameter values for the recipe here. |
| `spec.recipes[].weight` | What the result weighs in the score, in place of the severity's weight. |
| `spec.recipes[].fix.mode` | `manual` (default), `auto` or `disabled` (§8.8). |

| Enforcement | Evaluated | Visible | Counts in the score | Opens findings |
|---|---|---|---|---|
| `enforced` | yes | yes | yes | yes |
| `advisory` | yes | yes | no | yes, counted apart |
| `off` | no | no | no | no |

### 7.2 Resolution

For one repository and one recipe:

1. Of the policies whose selector matches the repository, those with an entry for the recipe
   are considered.
2. The entry of the policy with the **highest priority wins, whole**: enforcement, parameters,
   weight and fix mode come from that entry and are never merged with another's.
3. Two matching policies of the same priority with an entry for the same recipe are an error
   that fails validation.
4. `off` removes the recipe from the repository.
5. A recipe no policy mentions for a repository is not evaluated there — unless an applied
   recipe depends on it. Then it is evaluated, its result has no enforcement, and it counts
   nowhere.

A control repo with no `policies/` directory has an **implicit policy**: every recipe of the
control repo's own is enforced on every repository, weighted by severity, with fix mode
`manual`. A recipe of a package is not part of it (§4.14). The first
policy file ends that.

### 7.3 Exemptions

An exemption is a YAML document (`kind: Exemption`) under `exemptions/`.

| Field | Meaning |
|---|---|
| `metadata.name` | Optional. |
| `spec.recipe` | The recipe waived. |
| `spec.repos` | A list of repositories, `<provider>:<owner>/<name>`, or a selector. |
| `spec.reason` | Required. |
| `spec.ticket` | Optional reference. |
| `spec.expires` | `YYYY-MM-DD`, its last day, in the time zone of the schedule. Or `spec.permanent: true`. |

Rules:

- An exempted recipe **is still evaluated**. The raw status is kept; the effective status of a
  raw `pass` or `fail` becomes `exempt`. An `error`, `blocked` or `not_applicable` result is
  not changed.
- An exempt result counts in no score and opens no finding.
- On the day after `expires` the result counts again, without anyone touching anything and
  without an evaluation, and the trend carries an annotation saying the exemption expired.
- An exemption may have at most `exemptions.maxDays` days left to run; a longer one fails
  validation. `permanent: true` is not limited, and is shown as such.
- An invalid exemption fails the catalog build. One that has expired, names a recipe that no
  longer exists, or matches no repository is a warning.
- The server keeps a **register** of every exemption it has seen: reason, ticket, end, the
  commit of the control repo that introduced it, when it was first and last in force, its
  state (`active`, `expiring`, `expired`, `permanent`, `removed`) and how many results it
  covers now.

### 7.4 Findings

A finding is one period during which a repository failed one recipe a policy applies to it.

```mermaid
stateDiagram-v2
    [*] --> Open: the effective status becomes fail
    Open --> Closed: fixed — the recipe passes
    Open --> Closed: exempted
    Open --> Closed: not applicable
    Open --> Closed: not applied — policies stopped applying the recipe
    Open --> Closed: out of scope — the repository left
    Closed --> [*]
```

- A finding records when and in which run it opened and closed, its enforcement, and why it
  closed.
- A finding that opens on a pair whose previous finding closed as *fixed* is a **regression**.
- A finding fixed after a pull request of the engine's was merged records that pull request.
- A finding whose pull request was declined records until when nothing is proposed again.
- Findings of advisory recipes are recorded and listed; the daily figures count the enforced
  ones.
- Findings are never deleted.

### 7.5 Scores

A repository's score is the weight of what it passes, out of the weight of what it passes or
fails, over its **enforced** recipes:

```text
score = 100 × Σ weight(passed) ÷ Σ weight(passed + failed)
```

- A recipe's weight comes from its severity — critical 10, high 5, medium 2, low 1 — unless the
  policy entry gives one. The weights are configurable.
- Advisory, exempt, blocked, not-applicable and error results stay out of the score.
- A repository where no enforced recipe has passed or failed is **unscored**. It is neither
  zero nor a hundred, and is left out of every average.
- **Grades** are bands of the score: A from 90, B from 75, C from 60, D from 40, F below. The
  bands are configurable.
- **The critical cap.** While an enforced recipe of severity `critical` fails, the grade is at
  most `scoring.criticalCap` (default C). The score itself is not changed, and a capped grade
  is marked as capped wherever it is shown.
- **The score of a group** is the plain mean of the scores of its scored repositories. Groups
  are: everything; each connection, organization and visibility; and each value of every
  attribute named in `rollups.dimensions`.
- **A recipe's compliance** is, of the repositories it is applied to, the share that pass.

### 7.6 History

- **Transitions.** Every change of a result's effective status is recorded with the run, the
  commit, the recipe digest, and — when the cause was not an evaluation — the cause: an
  exemption beginning or ending, the pair retired. Never pruned: past states are reconstructed
  from it.
- **Snapshots.** Every run ends by storing the day's figures: each repository's score, each
  group's score, grades and finding figures, each recipe's compliance. A second run on the same
  day replaces the first. A day is a calendar day in the time zone of the schedule. Trends are
  read from snapshots and never recomputed from results.
- **Finding figures of a day**, per group and recipe: open, opened, fixed, regressions, time to
  resolve, open findings by age (up to 7, 30, 90 days, older), exempt results and how long they
  have been exempt; and the pull requests of the day — opened, merged, declined, open, time to
  merge, findings fixed by a pull request.
- **Movers.** The repositories whose score rose and fell most between two days.
- **Annotations.** What changed in the control repo, by day, so that a step in a trend can be
  explained: a recipe added, changed or removed; a policy added, changed or removed; the
  scoring rules changed; an exemption begun, extended, ended or expired.

### 7.7 What a change costs

| Change in the control repo | What the next run does |
|---|---|
| Any commit — a policy, an exemption, `lanterna-rubra.yml`, a file nothing reads | Builds the catalog again, and evaluates every recipe written as code, and its dependents, everywhere they apply (§6.3). What the rows below say comes on top of it, and is all that a recipe that is a document costs. |
| Enforcement, weight, priority or selector of a policy; an exemption added, extended or removed; anything in `scoring` | Evaluates nothing more. Effective statuses, findings and scores are derived again from the stored results. |
| Parameters of a recipe in a policy | Evaluates that recipe again, on the repositories whose resolved parameters changed. |
| A policy starts applying a recipe to repositories it was not evaluated on | Evaluates it there. |
| A recipe stops applying to a repository | Removes its result there; the history keeps a transition to `retired`. |
| A recipe's code or document | Evaluates that recipe, and its dependents, everywhere they apply. |

---

## 8. Remediation

### 8.1 What it takes to write

An installation writes nothing until all three hold. Until then every run is exactly what it
would be on a read-only installation, and no request that can change anything is made.

1. **The provider grants it.** On GitHub, the App has *Contents: read and write* and *Pull
   requests: read and write*, approved by the organization. At Azure DevOps, the remediator
   holds a token that writes — its scope is found out by a request that changes nothing — and
   the token's account may contribute, create branches and contribute to pull requests in the
   project.
2. **The installation declares it.** The connection says `mode: read-write`.
3. **A `remediator` is running.**

The mode in effect is the lesser of what is declared and what is granted. A connection that
cannot be written to says why: not declared, a permission not granted — named — or no
remediator running. On GitHub a personal token in place of an App never writes. At Azure
DevOps the token that reads never writes either, whatever it could do: the remediator is given
one of its own, and without it the connection is read-only and names the variable.

### 8.2 Who asks for a fix

| Origin | How | Counted against the limits of a run |
|---|---|---|
| A person | For one failing recipe in one repository: the web UI, `lr server fix`, the API. Optionally only the verified change, as a diff, with nothing delivered — which works on a read-only connection too. | No |
| A policy | `fix.mode: auto`: every nightly run opens pull requests for repositories that fail the recipe. | Yes |
| A campaign | The fix of one recipe rolled out to selected repositories, at a rate per run. | Yes |

Whoever asked, it is the same fix, verified the same way and delivered as the same pull
request.

### 8.3 The life of a fix

Every fix asked for is one row that is never deleted, and every change of its state is
recorded with its cause.

```mermaid
stateDiagram-v2
    [*] --> requested
    requested --> generating: a worker takes it
    generating --> verified: the change holds
    generating --> rejected: the fix threw, was invalid or too large, or did not fix
    generating --> not_needed: the recipe passes on the current head
    generating --> failed: could not be generated
    verified --> dry_run: only the change was asked for, or dry-run mode
    verified --> delivering: the remediator takes it
    delivering --> open: the pull request is open
    delivering --> failed: could not be delivered
    open --> generating: the recipe changed, or the pull request cannot be merged
    open --> merged: people merged it
    open --> declined: a person closed it, or deleted its branch
    open --> obsolete: the finding went away otherwise
    open --> abandoned: the repository is gone, archived or out of scope
    merged --> [*]
    declined --> [*]
    obsolete --> [*]
    rejected --> [*]
    not_needed --> [*]
    failed --> [*]
    abandoned --> [*]
    dry_run --> [*]
```

`requested`, `generating`, `verified`, `delivering` and `open` are under way. The rest are
ends: a fix that reached one never leaves it. A fix generated again for an open pull request
keeps its row and its pull request.

### 8.4 Generation and verification

A fix is generated by a worker, in the recipe process, on the head of the default branch as it is at
that moment. Verification happens on the trusted side: the worker host overlays the change set
on the content and runs the recipe's dependencies and its check again.

| The fix… | Outcome |
|---|---|
| throws, or returns no title and body | `rejected` |
| changes nothing | `rejected` |
| names a path outside the repository, or inside `.git` | `rejected` |
| changes more than `remediation.maxFiles` files or writes more than `remediation.maxChangeSetMb` | `rejected` |
| touches a path matched by `remediation.forbiddenPaths` | `rejected`, with the path |
| touches a workflow file where that is not allowed (§8.12) | `rejected`, with the path |
| writes the value of a secret it was handed, into a file or the name of one | `rejected`, with the path |
| leaves the check failing, or breaks a recipe it depends on | `rejected` |
| is no longer needed: the recipe passes on the current head | `not_needed` |

A rejected fix is recorded with its reason and makes no request to the provider. The verified
change set is stored with the commit it was verified on and a hash of its net effect; the diff
is the one `lr fix` prints for the same content and catalog: a unified diff as git writes it,
with three lines around each change.

### 8.5 When a fix cannot be asked for

A request for a fix that cannot be carried out is refused at once, with one of these codes:

| Code | Meaning |
|---|---|
| `read_only` | The connection cannot be written to, and why. The change alone can still be shown. |
| `no_fix` | The recipe has no fix. |
| `fix_disabled` | A policy sets `fix.mode: disabled` for the recipe here. |
| `not_failing` | The recipe does not fail here, is exempt, or is not applied. |
| `fix_in_progress` | A fix for this recipe here is under way, or its pull request is open. |
| `declined` | A person closed the last pull request for it and the cool-down runs. A person may override on purpose; the override is audited. |
| `paused` | Everything is stopped (§8.11). |
| `repository_limit` | The repository already has `remediation.maxOpenPerRepository` open pull requests of the engine's. |

### 8.6 The pull request

| | |
|---|---|
| Branch | `lanterna-rubra/<recipe-id>`; for a package's recipe the dot is written as two dashes, `lanterna-rubra/<namespace>--<id>`. One branch and at most one open pull request per recipe and repository. |
| Commit | One commit holding exactly the change, on top of the exact commit the fix was verified on. On GitHub it is made as the App through the Git data API, and shown as verified. At Azure DevOps it is a push by the account the token is of. |
| Title | The fix's title, behind `remediation.titlePrefix`. |
| Body | What is wrong (the check's message), why the standard exists (the recipe's description and link), what the pull request changes, and what to do if the change is not wanted — with the installation's own words from `remediation.exemptionHelp`. Where the provider takes a shorter text than that (§3.6), what the fix is and the footer are kept whole and the rest is posted as a comment with it. |
| Footer | A machine-readable comment: recipe, version, the hash of the change, the number of the fix. |
| Labels | `lanterna-rubra` and the recipe's category. On GitHub only where the repository already has labels of those names: none is created. At Azure DevOps, where a label exists by being put on, both are. |
| Inert text | Text that comes from a recipe cannot mention people or close issues. |

**Delivery** is done by the remediator alone:

```mermaid
sequenceDiagram
    participant R as Remediator
    participant Q as PostgreSQL
    participant G as GitHub

    R->>Q: take a verified fix (lease)
    R->>R: paused? over the write pace? then wait
    R->>G: mint a token for this repository, contents and pull requests only
    R->>G: is the branch there? is a pull request open?
    R->>G: create the tree
    R->>G: create the commit on the verified base
    R->>G: create or move the branch
    R->>G: open the pull request, or update it
    R->>G: label, where the labels exist
    R->>Q: record the pull request, state open
    R->>R: drop the token
```

Every step first looks at what is already there. A remediator that stops in the middle
continues where it stopped; nothing is opened twice. A delivery is four requests that create
content.

### 8.7 Following pull requests

In every run the remediator reads the state of the engine's open pull requests, a hundred per
request, and acts on what it finds:

| What happened | What the engine does |
|---|---|
| **Merged** | The fix ends as `merged`. The run evaluates the new head; when the recipe passes, the finding closes as fixed and records that this pull request fixed it. If the recipe still fails, the finding stays open, the merge is recorded as without effect, and no second pull request follows by itself. |
| **Closed by a person**, or its branch deleted | The fix ends as `declined`. Nothing is proposed for that finding by itself for `remediation.declineCooldownDays`. Where the provider leaves a pull request open when its branch is deleted — Azure DevOps — the engine says so in it and closes it. One closed with the engine's own account is the engine's doing, not a refusal: at Azure DevOps that is the account the tokens are of, which is why no person should work as it. |
| **A person pushed to the branch** | From then on the branch is theirs. The engine never moves it and never deletes it. If the finding is resolved another way, it says so once in a comment and leaves the pull request open. The provider's own *Update branch* does not count as a person's commit. |
| **No longer needed** — fixed by hand, exempted, the recipe removed or no longer applied, its fix disabled | The pull request is closed with a comment that says which, and its branch is deleted. The fix ends as `obsolete`. This is not a decline: nothing cools down. |
| **The recipe changed**, or the pull request can no longer be merged | The fix is generated again on the current head and the same pull request is updated in place, with a comment. A base branch that merely moved is left alone. |
| **The repository** was archived, deleted or left the scope | The fix ends as `abandoned`. Nothing is written. |

### 8.8 Auto mode

| `fix.mode` | |
|---|---|
| `manual` | A person may ask for the fix. Nothing is opened by itself. |
| `auto` | Every nightly run opens pull requests for repositories that fail the recipe. A person may ask as well. |
| `disabled` | Nobody can ask, no campaign covers the recipe there, and a pull request that is open for it is closed. |

**Candidates.** A nightly run — `incremental` or `full` — opens a pull request for a
(repository, recipe) pair when all of this holds:

- the recipe fails there and is not exempt;
- its fix mode is `auto`, or an active campaign covers the pair;
- the connection can be written to;
- no fix for the pair is under way and none of its pull requests is open;
- no cool-down runs after a declined pull request;
- the last attempt did not already show that another would do no better: a fix that was
  rejected is not tried again until the repository's head or the recipe changes, and a pull
  request that was merged without making the check pass is not followed by a second one.

**Order.** By severity, critical first; enforced before advisory; the oldest finding first;
then by repository name and recipe id. The order is deterministic, so it can be stated
beforehand: the installation shows what the next run would open and what each limit would
hold back.

**Limits.** `maxNewPerRun` in all, `maxNewPerRecipePerRun` of one recipe,
`maxOpenPerRepository` open in one repository, and each campaign's rate. What does not fit
waits for the next run, in the same order. A pull request of an earlier night that is merged or
generated again takes nothing from what tonight may open.

**A fix that does not hold is not tried everywhere.** A run tries the fix of a recipe on three
repositories before it asks for more. When all three are rejected, the run stops asking for
that recipe and says so. No other recipe is affected, and none loses a place to it.

### 8.9 When people keep saying no

Of a recipe's pull requests decided — merged or declined — in the last thirty days, once at
least `remediation.declineMinSample` were: when more than `remediation.declineThreshold` of
them were declined, the recipe's auto mode is **suspended**.

- The run that notices says so; the suspension is shown with its figures and audited.
- Nothing else changes: open pull requests stay open, a person can still ask for the fix, a
  campaign still covers it, and no other recipe is touched.
- Auto mode resumes when an operator says so, or when the recipe changes — a new version is
  another fix. What was declined before is not counted against it a second time.

### 8.10 Campaigns

A campaign is a recipe, a selector (§5.4) and a rate: at most 500 new pull requests per run.
The recipe's fix mode does not have to be `auto`. Campaigns are stored in the database, not in
the control repo.

```mermaid
stateDiagram-v2
    [*] --> active: begun
    active --> paused: pause
    paused --> active: resume
    active --> completed: nothing is left to open
    active --> cancelled: cancel
    paused --> cancelled: cancel
    completed --> [*]
    cancelled --> [*]
```

- Before one is begun, the installation says what it would cover: the repositories covered,
  those failing now, and those a pull request could be opened for.
- A campaign opens its first pull requests at once, in a run of kind `campaign`, and more in
  every nightly run, in the order and within the limits of any run.
- The engine completes a campaign when no repository it covers is left to open a pull request
  for: each has one, passes, or has decided otherwise. A repository whose pull request was
  declined is not asked again by the campaign.
- No change of a campaign's state closes a pull request that is open. Each is audited with who
  and why. Pull requests a campaign opened are followed like any others, also after it ended.
- On an installation that cannot write, a campaign can be begun and waits.

### 8.11 Stopping everything, and dry-run mode

Two switches, either of which stops every write to every repository at once — also for work
under way, which stops before its next request and is completed after the pause, not begun
again:

- `remediation.paused: true` in the control repo, which can only be lifted there;
- an operator's pause, through the API, the UI or `lr`, audited with who and why.

While paused, runs go on: they evaluate, and they read what became of pull requests.

With `remediation.dryRun: true`, fixes are generated, verified, stored and shown as diffs, and
no request that changes anything is made.

### 8.12 Limits on writing

- **Workflow files.** On GitHub a fix may change files under `.github/workflows/` only where
  the connection says `allowWorkflows: true` *and* the App was granted *Workflows: read and
  write*. Azure DevOps has no such files: a pipeline's file is changed as any other.
- **Executable files.** A fix that adds an executable file is refused at Azure DevOps, with
  that reason (§3.6).
- **The pace.** Requests that create content are paced per connection, apart from the pace of
  reading: `remediation.requestsPerMinute` and `requestsPerHour`, 60 and 400 by default, in a
  sliding window — under the 80 and 500 the provider documents. What does not fit waits, and its fix says what for.
- **Who can write.** Only the remediator. On GitHub it mints, for each delivery, a token for
  that one repository with write access to contents and pull requests and nothing else, uses
  it and drops it; at Azure DevOps it writes with the token it was given, which no other role
  holds. Workers are only ever handed tokens that can read, whatever the App or the other
  token may do.
- **A second App.** The remediator may be given an App of its own, so that the key that can
  write exists on one machine and nowhere else. The first App then needs no write permission.

### 8.13 What a run reports about remediation

| Field | Meaning |
|---|---|
| `mode`, `connections` | Whether anything can be written; per connection the mode in effect and why it is read-only. |
| `paused`, `dryRun` | As the run found them. |
| `reconciled` | The open pull requests, read: `checked`, and of those `merged`, `declined`, `obsolete`, `updating`, `takenOver`, `abandoned`, `held`. |
| `settled` | Merged fixes after which the finding closed (`fixed`) or did not (`withoutEffect`). |
| `fixes` | The fixes the run carried, by the state it left them in. |
| `byItself` | `candidates`; `not` — failing pairs with a fix that are not candidates, by why; `asked` — what the run opened, for `auto` and for campaigns; `held` — candidates left for a later run, by the limit that held each back; `stopped` — recipes it stopped asking for. |
| `breaker`, `suspended` | Recipes whose auto mode this run suspended or resumed, and all that are suspended now. |
| `campaignsCompleted` | Campaigns the run found nothing left to do for. |
| `left` | Set when the run ended with work still under way, and why. |

### 8.14 Previews

A preview answers "what would this recipe find, and would its fix hold?" before the recipe
counts for anything.

- A catalog is built from a named ref of the control repo. That catalog version is marked as a
  preview: it is never the catalog of a run that records results.
- One recipe of it is evaluated wherever that catalog's policies apply it — or on a sample of
  that many repositories, or within a selector.
- Optionally the recipe's fix is generated and verified on up to 50 of the failures. Nothing is
  delivered.
- The report gives the split by status, the repositories that would newly fail and newly pass
  compared with what is stored, and on how many failures the fix held.
- Nothing a preview finds is written where results live: no result, transition, finding, score
  or snapshot changes.
- A preview's report and results are removed after `retention.previewDays`.

### 8.15 What the engine never does

With write access, whatever the mode and whatever a recipe says, the engine never:

- merges, approves, or turns on auto-merge;
- pushes to a default branch, or to any branch it did not make;
- overwrites a person's commits;
- opens a second pull request for the same recipe in the same repository;
- creates labels, or mentions people;
- delivers a change it did not verify, or one made on another commit than the one its pull
  request starts from;
- changes a repository's settings.

---

## 9. Interfaces

### 9.1 The REST API

The API is how results leave the server: for the web UI, for `lr`, for scripts and dashboards.
Its machine-readable contract is an OpenAPI 3.1 document generated from the code that serves
it, available from a running server without a token (`GET /api/v1/openapi.json`), from the
executable (`lanterna-rubra openapi`), and attached to every release.

**Conventions**

| | |
|---|---|
| Base path | `/api/v1`. Requests and responses are JSON. |
| Authentication | `Authorization: Bearer <token>`, or the session of a signed-in person (§10). A missing, wrong, revoked or expired token is answered with `401`. |
| Errors | One shape: `{"error": {"code": "…", "message": "…"}}`, with status `400` invalid input, `401`, `403`, `404`, `409`. |
| Permissions | Every operation needs exactly one named permission, stated in the OpenAPI document as `x-permission`. |
| Lists | `{"items": […], "nextCursor": "…" \| null}`. `limit` is 1–500, default 100. A cursor stays valid while the list changes. |
| CSV | Any list is returned as a table with `?format=csv` or `Accept: text/csv`: the same operation, filters and page size. The next cursor is in the `x-next-cursor` header. Cells a spreadsheet would read as a formula are neutralized. |
| Days and times | Days are `YYYY-MM-DD` in the time zone of the schedule. Times are ISO 8601 in UTC. |
| Actions | A `POST` that starts work is answered with `202` and the run it created; the work happens afterwards. Each is written to the audit log with who asked. |

**Resources**

| Resource | Operations |
|---|---|
| Status | `GET /status` — the run in progress, the last finished run, workers, queue, inventory counts. |
| Connections | `GET /connections` — each with its last sync and rate-limit state. |
| Repositories | `GET /repositories` (filters: `connection`, `inScope`, `q`, `topic`, `attribute`, `visibility`, `grade`, `policy`; sortable by score), `GET /repositories/{id}`, `…/results`, `…/results/{recipeId}/history`, `…/policies`, `…/trend`, `…/badge`; `POST …/rescan`. |
| Recipes | `GET /recipes`, `GET /recipes/{id}`, `…/results`, `…/trend`, `…/fixes`; `POST …/run`. |
| Policies and exemptions | `GET /policies`; `GET /exemptions` (filters: `state`, `recipe`). |
| Findings | `GET /findings` (filters: `state`, `recipe`, `repositoryId`, `severity`, `enforcement`, `regression`, `minAgeDays`, `maxAgeDays`, `fixAvailable`, `declined`, `attribute`); `GET /findings/summary`. |
| Scores over time | `GET /rollups`, `GET /rollups/{dimension}/trend`, `GET /movers`, `GET /annotations`, `GET /attributes`. |
| Fixes | `GET` and `POST /repositories/{id}/recipes/{recipeId}/fix` (body: `preview`, `override`); `GET /fixes`, `GET /fixes/{id}`, `GET /fixes/{id}/diff`. |
| Remediation | `GET /remediation` — what may be written and why not, the limits, fixes by state, suspended recipes, campaigns, and what the next nightly run would open; `POST /remediation/pause`, `…/resume`, `POST /remediation/recipes/{id}/resume`. |
| Campaigns | `GET /campaigns`, `GET /campaigns/{id}`; `POST /campaigns/coverage`; `POST /campaigns`; `POST /campaigns/{id}/pause`, `…/resume`, `…/cancel`. |
| Previews | `GET /previews`, `GET /previews/{id}`, `…/results`; `POST /previews`. |
| Runs | `GET /runs`, `GET /runs/{id}`; `POST /runs` (`incremental` or `full`). |
| Catalog | `GET /catalog-versions`, `GET /catalog-versions/{id}`. |
| Diagnostics | `GET /evaluations` — duration, logs, errors per evaluation; `GET /audit-log`. |
| Tokens | `GET /tokens`, `POST /tokens`, `POST /tokens/{id}/revoke`. |
| The caller | `GET /session` — who the caller is and what it may do. Needs no permission. |

Outside `/api/v1`: `GET /healthz`, `GET /readyz`, `GET /badges/<key>.svg`, and sign-in
(`GET /auth/methods`, `GET /auth/{provider}/start`, `GET /auth/{provider}/callback`,
`POST /auth/token`, `POST /auth/sign-out`).

**Permissions**

| Permission | Allows |
|---|---|
| `status:read` | The status, and the state of remediation. |
| `inventory:read` | Connections, repositories, attributes. |
| `catalog:read` | Recipes, catalog versions, policies, exemptions. |
| `results:read` | Results, their history, findings, evaluation records, previews. |
| `scores:read` | Trends, roll-ups, movers, annotations, a repository's badge address. |
| `runs:read` | Runs. |
| `scan:trigger` | Start a run, rescan a repository, run a recipe. |
| `fixes:read` | Fixes and their diffs — a diff is content of a repository — whether one can be proposed, campaigns and their coverage. |
| `fix:propose` | Ask for a fix, or for its change only. |
| `remediation:control` | Pause and resume everything that writes; resume a recipe's auto mode. |
| `campaigns:manage` | Begin, pause, resume and cancel campaigns. |
| `preview:run` | Start a preview. |
| `audit:read` | The audit log. |
| `tokens:manage` | List, make and revoke API tokens. No managed token can have it. |

### 9.2 The web UI

The `api` role serves a web UI at the root of its own address. It is inside the server's
executable; it needs no other server and no other host — every page loads from the server
alone, so it works on a network with no way out.

**The UI has no endpoint of its own.** Every request it makes is an operation of the OpenAPI
document, and a test fails if that stops being true.

| Page | What it answers |
|---|---|
| **Overview** `/` | The score of the whole estate today and over time, with the days on which the control repo changed marked; repositories by grade; open findings by severity; the engine's pull requests over the period; the recipes that fail in most places; the biggest movers; and the same figures for every group. |
| **A group** `/groups/<dimension>/<value>` | The overview for one group, and its repositories, lowest score first. |
| **Repositories** `/repositories` | Every repository in scope, lowest score first; by name, grade and visibility. |
| **A repository** `/repositories/<id>` | Its score and why: every recipe a policy applies to it, with status, enforcement, the deciding policy, the message, the evidence and since when; exemptions in effect; matching policies; its fixes. **Rescan**. |
| **A fix** `/repositories/<id>/fixes/<recipe>` | Whether a pull request can be proposed now and why not; **Propose fix** and **Show the change first**; the fix under way, followed as it goes, with its change as a diff. |
| **Recipes** `/recipes`, **a recipe** `/recipes/<id>` | The catalog with each recipe's compliance; one recipe's compliance over time, where it fails, how it has been running; what became of its fix's pull requests, **Resume auto mode**, its campaigns, and the form that begins one. **Evaluate everywhere**. |
| **Fixes** `/fixes` | Every fix across all repositories; by state, recipe and age. |
| **Remediation** `/remediation` | Whether anything can be written and why not; **Pause everything** and **Resume**; the limits; what the next nightly run would open; suspended recipes; campaigns. |
| **A campaign** `/campaigns/<id>` | What it covers and how far it is, day by day; **Pause**, **Resume**, **Cancel**. |
| **Findings** `/findings` | Every failure of an applied recipe, oldest first, filterable, downloadable as CSV. |
| **Exemptions** `/exemptions` | What is excused, why and until when — and which exemptions cover results that already pass. |
| **Runs** `/runs`, `/runs/<id>` | Each run's stages, timings and counts, and the error of one that failed. A run in progress is followed as it goes. |
| **API tokens** `/tokens` | Make, list and revoke tokens. |

Behaviour that holds on every page:

- A page asked for before signing in is the page shown after it. A view, with its filters, has
  an address that can be sent to someone else.
- A control the caller has no permission for is not offered; the server refuses the request in
  any case. On an installation that cannot write, no control that would write is offered, and
  the page says once why.
- A line above every page says what to know before reading the figures: a run waiting or in
  progress, the last run failed (what is shown is then the last good data), a recipe
  suspended, remediation paused or in dry-run mode, nothing evaluated yet.
- A trend has one point per day on which a run completed. A day without one is a break in the
  line, never drawn across. Every chart is also available as a table.
- "Not scored" is shown as such, never as zero. A capped grade is marked.
- The pages follow the system's light or dark appearance unless one is chosen; work with a
  keyboard alone; and fit a phone-width screen.
- Supported: current versions of Chrome, Edge, Firefox and Safari, with JavaScript. English.

**How it is served.** Every address that is not the server's own (`/api`, `/auth`,
`/internal`, `/healthz`, `/readyz`, `/assets`) answers with the page, which is never cached.
Assets carry a hash of their content in their name and are cached for good. The page is served
with a content security policy that allows scripts, styles and requests from the server's own
origin and nothing else: no inline script, no other host, no frame around it. The UI is served
at the root of its host, not under a path prefix.

### 9.3 The command line

`lr` is the author's tool: it runs recipes on a laptop with the same engine the server uses,
and it is a client of a server's API. It works in a control repo, found by its
`lanterna-rubra.yml`, or in a package of recipes, found by the statement in its `package.json`
(§4.14) — whichever is nearest, from the current directory upward.

| Command | What it does |
|---|---|
| `lr init` | Create a control repo with one worked example, the packages it starts with (§4.13) and a baseline policy. With `--package`, a package of recipes with one worked example. |
| `lr recipe new <id> [--yaml]` | Scaffold a recipe, its test and fixtures. |
| `lr policy new <name>` | Write a policy for named recipes, or for those no policy mentions yet. |
| `lr run [--repo <path\|url>]` | Evaluate a checkout, or a repository at GitHub or at Azure DevOps, under the control repo's policies and exemptions, and score it. |
| `lr fix --recipe <id> [--apply]` | Show the verified fix as a diff; write it with `--apply` — checkouts only. |
| `lr test [id]…` | Run recipe tests. |
| `lr validate` | Check configuration, schemas, ids, the dependency graph, parameter defaults, policies and exemptions; the packages the control repo names, as a build would; and that every template a fix renders exists — for the control repo's own recipes and for those of the packages it names. Reports every problem at once. |
| `lr server status \| run \| rescan \| results` | What a server is doing; ask it for a run or a rescan; a repository's results as the server has them. |
| `lr server fix \| fixes` | Ask a server for a fix, or only its change; list fixes and what became of them. |
| `lr server remediation [status\|pause\|resume]` | What a server may write and why not, what the next nightly run would open, and the switch that stops every write. |
| `lr server campaign [list\|show\|start\|pause\|resume\|cancel]` | Campaigns. `start --dry-run` only says what one would cover. |
| `lr preview --recipe <id> [--ref <ref>]` | Ask a server for a preview (§8.14). |

Guarantees:

- **Parity.** `lr run --repo <url>` evaluates exactly what the server does — the head commit of
  the default branch, its settings and its organization — and agrees with the server per
  repository on the recipes that apply, raw and effective status, enforcement, weight, deciding
  policy, exemption, score and grade. A checkout differs only in what a checkout is: it may
  have uncommitted files and has no settings unless given.
- **`lr` never writes to a remote repository.** `lr fix --apply` works on checkouts, and
  refuses to overwrite files with uncommitted changes unless forced.
- **Tokens never appear in a command line.** The server's token comes only from
  `LR_API_TOKEN`; a GitHub token only from `GITHUB_TOKEN` or `GH_TOKEN`, an Azure DevOps token
  only from `AZURE_DEVOPS_EXT_PAT` or `LR_AZURE_DEVOPS_TOKEN`, and each is sent to its
  provider's API only. Which provider a URL is of is read from its host.
- **Network is off for recipes locally** unless `--allow-network` is given, and then only to
  the hosts a recipe declares.
- **Secrets for recipes come from the environment of `lr`**, as `LR_SECRET_<NAME>`, as a
  worker reads them from its own. A recipe whose secret is not set is reported as skipped,
  with the variable to set; a value is printed nowhere.

| Exit code | `lr run` | `lr fix` | `lr validate` |
|---|---|---|---|
| 0 | Nothing failed or errored | Fix shown or applied, or nothing to fix | No problems |
| 1 | At least one enforced recipe failed | — | Problems found |
| 2 | A recipe errored or could not be loaded | The fix was rejected, or the recipe could not be evaluated | — |
| 3 | Usage error | Usage error | Usage error |

A server command exits with 2 when the run it waited for failed, a fix was rejected or
refused, or a preview could not be made.

**JSON output.** `--format json` on `run`, `fix` and `validate` produces a document carrying
`schemaVersion` (currently 2) and `command`. Within a schema version, fields are only ever
added.

### 9.4 The score badge

Where the control repo says `access.badges: true`, every repository has a badge: a picture of its grade and score for a
README. A README is fetched by the provider's image proxy, which cannot sign in — so a badge is
served to anyone who has its address, and the address contains a key that cannot be guessed,
one per repository. The picture names neither the repository nor anything a recipe said. With
badges off, every badge address answers "not found". The picture may be cached for five
minutes.

### 9.5 Health, logs, metrics and traces

- Every process answers `GET /healthz` (it is up) and `GET /readyz` (it can reach a database
  with a current schema). `lanterna-rubra healthcheck` asks the latter from inside a container.
- Every process writes one JSON object per line to standard output: `time`, `level`,
  `message`, and whatever identifies the subject — `run`, `job`, `repository`, `recipe`,
  `worker`, `connection`.
- Tokens and keys are removed from everything that is logged or stored. A recipe's own output
  is kept with its evaluation record, not in the server's log.

**Metrics.** They are off unless `LR_METRICS_PORT` is set. With it, a process serves
`GET /metrics` on that port, in the Prometheus text format, and nothing else on it: the port
is apart from the one that serves the API and the token broker, and asks for no token. With
it unset no such port is opened and nothing is counted.

- Names begin with `lr_`, are in seconds and bytes, and a counter ends in `_total`; the
  process's own start time, memory and processor time go by the names every process uses for
  them.
- A process says what it did itself: a scheduler its runs and stages, a worker its jobs,
  their steps, the evaluations of each recipe and the recipe processes it ended, a
  remediator its deliveries and what became of pull requests, every process the requests it
  answered and the requests it sent to the provider.
- What is a fact of the installation — the jobs of the run in progress and how long the
  oldest has waited, the stage in progress, when the last run of each kind ended and how many
  repositories it evaluated and gave up, the workers that report, the jobs and fixes a worker
  holds or could take now (`lr_worker_slots_wanted`), the provider's budgets, the
  fixes by state, whether writing is paused, which connections can be written to, which
  recipes had `auto` suspended — is read from the database when the page is asked for, at
  most once in ten seconds, and said by the scheduler that leads and by no other process.
- The labels are of a fixed list, none of which is a repository, a run, a job, a commit or a
  person. The number of series does not grow with the estate.
- The figures of a run agree with its health record: jobs that ended completed with the
  repositories it evaluated, jobs given up with those it failed, evaluations by status and
  errors by kind with the record's own.

**Traces.** They are off unless `OTEL_EXPORTER_OTLP_ENDPOINT` names a collector. With it,
every process sends spans there as OTLP over HTTP with a JSON body; with it unset nothing is
traced and no connection is made.

- A run is one trace: a span for the run, one for each stage, and under the stages the work
  of every process that took part — a worker's job under `evaluate`, with its token, its
  download and its evaluation; the generation of a fix, its delivery and the reconciliation
  of pull requests under `remediate`; every request to the provider under whatever made it;
  and the scheduler's answer to a worker's request for a token under that request, the
  context carried over HTTP as W3C `traceparent`. A run that passes from one scheduler to
  another stays one trace: the trace's context is stored with the run.
- A job that failed, was put back for a failure or was tried again is always sent, whole. Of
  the other jobs a share is, `LR_TRACE_JOB_RATIO`, by default one in a hundred. Runs, stages
  and fixes are always sent.
- A span names the run, job, fix, recipe, connection and repository it is about, and carries
  durations, the kind and status of a provider request, and the kind of an error. It never
  carries a token, the address or body of a request, file content or a recipe's output, and
  what it does carry passes through the redaction of log lines.
- Sending holds no work back: spans wait in a bounded queue and go in batches; a collector
  that does not answer within five seconds, or refuses, is not tried again; what is not sent
  is dropped and counted. A process that is asked to stop sends what it holds first.
- Every log line written within a span carries its `trace` and `span`.

---

## 10. Identity and access

### 10.1 Signing in

People reach the web UI by signing in. There are two ways in, and no passwords of the server's
own.

**An API token** typed into the sign-in page. This always works, and is how an installation is
entered before anything else is set up.

**GitHub**, with the GitHub App the server already reads through — once a client id and secret
are configured. Who may sign in:

- the members of every connected organization, as the nightly inventory read them; a member's
  teams become the groups of their session, as `<organization>/<team>`;
- the owner of a connected personal account;
- the logins named in `access.signIn.users` of the control repo.

`access.signIn.organizationMembers: false` leaves only the named logins. Anyone else is
refused, and the attempt is audited. Both are what the file said at the last run that read it
(§5.2), asked at each sign-in: whoever may merge into the control repo decides who signs in.
A login that is taken out cannot sign in again; a session it has open lasts to its end. A person is identified by the provider's numeric id of their account, so a
renamed account is the same person.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API server
    participant G as GitHub

    B->>A: GET /auth/github/start
    A-->>B: redirect, with a random state and a PKCE challenge
    Note over B: a short-lived cookie holds the state and the verifier
    B->>G: the person agrees
    G-->>B: redirect to /auth/github/callback with a one-time code
    B->>A: code and state
    A->>A: the state must match what this browser was given
    A->>G: exchange the code, with the client secret and the verifier
    G-->>A: a token of that user
    A->>G: who is this?
    A->>G: revoke the token
    A->>A: may this login sign in? open a session
    A-->>B: session cookie
```

The user's token is used for that one question, revoked, never stored and never logged. The
App gains no access to anything of the person's.

### 10.2 Sessions

A session is a row in the database and one cookie in the browser.

- The cookie cannot be read by scripts (`HttpOnly`), is not sent with requests other sites
  make (`SameSite=Lax`), and — when the public address is HTTPS — is sent only over HTTPS and
  bound to that exact host.
- The database holds a hash of the cookie's value. Reading the database, or a backup, does not
  let anyone become a signed-in user.
- A session ends when it has not been used for `access.session.idleMinutes`, at the latest
  `access.session.maxHours` after it began, and at sign-out. A changed idle time holds for
  every session from its next request; a changed longest time, for sessions opened from then
  on.
- A session opened with an API token ends when that token is removed, replaced, revoked or
  expired.
- **A request that changes something** is accepted from a session only when the browser says
  it comes from the server's own pages. A page on another site cannot make a signed-in browser
  act. Requests that carry a token are not subject to this: a browser never attaches a token
  by itself.

### 10.3 API tokens

| Kind | Where it comes from | Can do | Ends |
|---|---|---|---|
| Deployment token | `LR_API_TOKENS` | Everything | When the setting changes and the process restarts. |
| Managed token | Made through the API or the UI | The permissions it was made with | After the days it was given — a year at most — or when revoked. |

A managed token:

- is shown once, when it is made. The database keeps a hash of it and its last four characters;
  nobody can read it again, the server included;
- cannot be given a permission its maker does not have, and can never manage tokens;
- is refused from the next request on once revoked, and a session opened with it ends too;
- leaves a trace: making and revoking are audited, a run it starts carries its name, and the
  list shows when it was last used.

### 10.4 Authorization

Before an operation does anything, the installation's **access policy** is asked whether the
caller has the operation's permission — and, for an operation about one repository, recipe or
run, whether it has it for that one.

- A refusal of the first kind is `403`.
- A refusal of the second kind is `404`, the same answer as for something that does not exist,
  so that it says nothing about what is there.
- A list is asked about item by item: a repository the caller may not see is left out of every
  list whose items are about a repository.

The policy that ships allows a caller everything, unless the caller carries a list of
permissions, in which case it allows those. A managed token carries the list it was made with;
deployment tokens and signed-in people carry none. A different policy is an implementation of
the `AccessPolicy` interface (§15), given to the server where it is assembled.

### 10.5 The audit log

Written for every action and every change that matters, with who did it:

- runs, rescans, fixes and previews asked for — by the login and id of a person, or the name of
  a token;
- sign-ins, refused sign-ins and sign-outs;
- tokens made and revoked;
- remediation paused and resumed, a recipe's auto mode suspended and resumed, a cool-down
  overridden, campaigns begun, paused, resumed, cancelled and completed;
- changes of policies, exemptions and scoring, attributed to the commit of the control repo
  that made them;
- a change of `access` — who may sign in, how long a session lasts, whether badges are
  served — written by the run that read it as `access.changed`, with the commit and with what
  the section said before and after.

---

## 11. Data model

PostgreSQL holds all state. Workers, schedulers, remediators and API servers hold none and can
be discarded and started afresh at any time.

### 11.1 Entities

```mermaid
erDiagram
    connection ||--o{ repository : lists
    catalog_version ||--o{ catalog_recipe : contains
    recipe ||--o{ recipe_version : "has digests"
    recipe_version ||--o{ catalog_recipe : "is in"
    catalog_version ||--o{ run : "is used by"
    run ||--o{ job : plans
    repository ||--o{ job : "is evaluated by"
    repository ||--o{ result_state : has
    recipe ||--o{ result_state : produces
    result_state ||--o{ result_transition : "history of"
    run ||--o{ evaluation : records
    repository ||--|| repository_score : "is scored by"
    repository ||--o{ finding : has
    exemption }o--o{ result_state : covers
    finding ||--o{ fix_attempt : "is addressed by"
    fix_attempt ||--o{ fix_event : "history of"
    campaign ||--o{ fix_attempt : asks
    preview ||--o{ preview_result : reports
    catalog_version ||--o| preview : "is built for"
    repository ||--o{ repo_score_daily : "per day"
    recipe ||--o{ recipe_daily : "per day"

    connection {
        text id PK
        text provider
        text organization
        text mode
        jsonb write_access
        jsonb rate_limits
    }
    repository {
        int id PK
        text connection_id FK
        text provider_id "immutable at the provider"
        text full_name
        text head_sha
        jsonb attributes
        jsonb settings
        boolean in_scope
    }
    catalog_version {
        int id PK
        text control_commit
        text digest
        jsonb config
        jsonb governance "policies and exemptions"
        boolean preview
    }
    recipe_version {
        text digest PK
        text recipe_id FK
        text version
        jsonb manifest
        text source
    }
    run {
        int id PK
        text kind
        text status
        text stage
        jsonb health
        timestamp clock
    }
    job {
        int id PK
        int run_id FK
        int repository_id FK
        text status
        timestamp leased_until
    }
    result_state {
        int repository_id PK
        text recipe_id PK
        text raw_status
        text effective_status
        text enforcement
        text fingerprint
        jsonb evidence
    }
    finding {
        int id PK
        int repository_id FK
        text recipe_id
        timestamp opened_at
        timestamp closed_at
        text close_reason
        boolean regression
    }
    fix_attempt {
        int id PK
        int finding_id FK
        text origin
        text state
        text base_sha
        text change_set_hash
        int pr_number
    }
    campaign {
        int id PK
        text recipe_id
        jsonb selector
        int rate
        text state
    }
```

### 11.2 Tables

| Table | Holds | Grows with | Kept |
|---|---|---|---|
| `connection` | A provider organization: declared mode, what the provider grants, rate-limit state, the directory of members and teams, when it was last synced. | Connections | Always |
| `repository` | The inventory: identity at the provider, head commit, attributes, normalized settings and their hash, scope and the reason for exclusion, owners, badge key, when first and last seen, when deleted. | Repositories | Always, also after deletion at the provider |
| `catalog_version` | An immutable build of the control repo: commit, digest, configuration, validation issues, policies and exemptions, templates, engine version, whether it is a preview. | Commits of the control repo | Always |
| `recipe`, `recipe_version`, `catalog_recipe` | The recipes ever seen; each distinct digest of each with its manifest and its bundle or document; which digest each catalog version contains, and where that recipe came from — for a package's, the package and its version. | Changes to recipes | Always |
| `run` | Every run: kind, status, trigger, who asked, catalog version, stages with timings, health, clock, error, and — where traces are on — the context of its trace. | Runs | Always |
| `job` | The queue: one row per repository a run evaluates, with status, attempts, lease, worker, error. | Repositories evaluated | Always; small |
| `result_state` | The current result of every (repository, recipe) pair: raw and effective status, enforcement, weight, deciding policy, exemption, fingerprint, commit, recipe digest, message, evidence, error, since when. | Repositories × recipes. Updated in place. | While the pair is applied |
| `result_transition` | One row for every change of effective status, with run, commit, digest and cause. | Changes of status | **Always**: past states are reconstructed from it |
| `evaluation` | One record per evaluation whose outcome was news: status, duration, error, the recipe's log lines, whether it was a cache inconsistency. | What changes | `retention.evaluationDays` |
| `run_recipe_stat` | Per run and recipe: evaluations, errors, when the breaker suspended it. | Runs × recipes evaluated | Always; small |
| `repository_score` | The current score of every repository: score, grade, cap, weights, counts by status, matching policies. | Repositories. Updated in place. | Always |
| `exemption` | The register of every exemption seen: what it says, the commit that introduced it, when it was first, last and no longer in force. | Exemptions | Always |
| `finding` | One row per period of failure (§7.4). | Failures that begin | **Always** |
| `repo_score_daily`, `rollup_daily`, `recipe_daily` | The day's snapshot (§7.6). | Days × repositories | **Always**: they are the trends |
| `annotation` | What changed in the control repo, by day. | Changes | Always |
| `fix_attempt` | One row per fix asked for: who asked and how, state and reason, the recipe digest and basis it was generated from, base commit, change-set hash, change set and diff, title and body, branch, pull request, what is on the branch now, whether a person took it over, whether a merge had effect, timestamps. | Fixes | The row **always**; the content of the change set for `retention.changeSetDays` after the fix ended |
| `fix_event` | Every change of state of a fix, with its cause. | Fixes | Always |
| `campaign` | Campaigns: recipe, selector, rate, state, who began and last changed it and why. | Campaigns | Always |
| `preview`, `preview_result` | Previews: ref, commit, options, status, report; and per repository the previewed status beside the stored one and whether the fix held. | Previews | `retention.previewDays` |
| `remediation_switch` | What an operator switched: everything paused, or the auto mode of one recipe. A row that exists is a switch that is set. | — | While set |
| `remediation_task` | Work the scheduler asks of the remediator. | Runs | Always; small |
| `api_token` | Managed tokens: name, hash, hint, permissions, maker, expiry, last use, revocation. Never the token. | Tokens | Always |
| `session` | Sessions, found by the hash of the cookie's value. | Sign-ins | Until they end |
| `audit_log` | Who did what, to what. | Actions | Always |
| `worker` | Heartbeats: host, version, isolation level, slots, jobs in progress. Informational. | Workers | While alive |
| `lease` | Named leases with holder and expiry: leadership of the scheduler and the remediator. | — | — |
| `backfill` | Progress of one-off data work that follows a migration, so that it can be resumed and is not done twice. | Versions | Always |

### 11.3 Invariants

- A repository is identified by the provider's immutable id. A rename or a transfer within the
  connection keeps its results, findings and history.
- A catalog version is immutable. A recipe digest identifies exactly one body of code or one
  document, together with the engine version.
- `result_state` has exactly one row per applied (repository, recipe) pair, and every change of
  its effective status has a row in `result_transition`.
- At most one finding is open per (repository, recipe) pair.
- At most one fix is under way, and at most one pull request open, per (repository, recipe)
  pair.
- A snapshot exists for a day only if a run completed on it; a later run on the same day
  replaces it.
- Secrets are never stored: provider tokens are neither stored nor logged; API tokens and
  session identifiers are stored as hashes.

### 11.4 Schema changes

The schema is changed by numbered migrations that only go forward; the way back from an upgrade
is a backup. A migration that has been released is never edited. Every process other than
`all` and `migrate` refuses to start against a database whose schema is behind. Work on stored
data that a version needs and that may take long runs after the migration, resumably, and is
never done twice.

---

## 12. Security model

### 12.1 Threats considered

| Threat | Answer |
|---|---|
| A hostile repository: content crafted to attack whatever reads it | Content is unpacked by the engine's own reader, which never writes outside the target directory and drops links that point outside it. Recipes read content only through the context, which refuses absolute paths, `..`, `.git/` and outward links. Size limits bound archives and files. |
| A buggy recipe | It runs in a separate process with no credentials and an empty environment, under time and memory limits. Its output is validated, cut to size and redacted. A crash is its own. |
| A recipe made hostile: a dependency that was tampered with, or content that exploits a bug in a recipe | At every level it finds no credential in its process. At the `sandbox` level the operating system also denies it the network, the file system and other programs. At the default level, `process`, on Linux it can open no connection of its own and read no file and nothing of the server's; elsewhere it can open connections and read what the worker's user can read (§12.3). |
| A recipe sending repository content elsewhere | `ctx.http` requests are made by the worker, only to hosts the recipe's manifest declares; the manifest is reviewed in the control repo. Code that goes around `ctx.http` is stopped at the `sandbox` level only. |
| A fix smuggling in an unwanted change | The change set is verified on the trusted side, bounded in files and size, refused on forbidden paths and workflow files, delivered as a pull request that people review, on the exact commit it was verified on. |
| Text from a recipe abusing a pull request | Mentions and issue-closing keywords are made inert before anything is posted. |
| A stolen worker | It holds no provider key. On GitHub, tokens it is handed can read one repository and expire within the hour. At Azure DevOps the token it is handed reads whatever that token reaches (§12.2). |
| A stolen API server | It holds no provider credential. |
| A leaked database or backup | It contains no provider credential, no API token and no session identifier — only hashes. It does contain evidence, which may quote repository content. |
| A page on another site acting through a signed-in browser | State-changing requests from a session must come from the server's own pages (§10.2). The UI's content security policy allows nothing from elsewhere. |
| A compromised package of the control repo | Dependencies are installed exactly as the lockfile lists them, without running install scripts, and only ever execute inside the recipe process. |
| Secrets leaking through results or logs | Everything a recipe returns or logs, and everything the server logs, is scanned for tokens and keys, which are removed before storing. The secrets handed to recipes are removed by their value, whatever they look like. |
| A secret for recipes reaching a recipe that should not have it | A worker hands a value to the recipe whose manifest declares it and to no other, and only when asked; the recipe process starts with an empty environment. Between the recipes of one job, and at the `process` level, this holds against a recipe that is wrong and not against one that was made hostile (§17). |
| A secret for recipes written into a repository | A fix whose change holds the value is refused; the title and the body of a pull request are masked. |
| Metrics or traces carrying what should stay inside | Both are off until the operator switches them on, and traces go only to the address the operator names. Metrics carry counts, durations and the ids of recipes and connections — no repository, no person. Spans carry, besides, the names of repositories and the ids of runs, jobs and fixes; never a token, a request's address or body, file content or a recipe's output; and the redaction of log lines is applied to them. The metrics port asks for no token: who can reach it is the network's to decide. |

### 12.2 Credentials

| Credential | Held by | Scope | Lifetime |
|---|---|---|---|
| App private key (read) | `scheduler` | Mints installation tokens | Long-lived; rotated by the operator |
| App private key (write) | `remediator` — the same App, or a second one | Mints installation tokens | Long-lived |
| Read token for a job | `worker` host, in memory | One repository, read permissions requested by name | Minted per job, dropped after it; at most an hour |
| Write token for a delivery | `remediator`, in memory | One repository: contents and pull requests | Minted per delivery, dropped after it |
| Shared secret of the token broker | `scheduler`, `worker` | Asking for read tokens | Long-lived |
| Secrets for recipes | `worker` | Whatever the organization's own services grant them; handed to the recipes that declare them | Long-lived; changed by the operator, with a restart |
| Deployment API tokens, sign-in client secret | `api` | The API; the sign-in exchange | Long-lived |
| Database address | every role but `sandbox` | — | — |
| Nothing | `sandbox` | — | — |

A process refuses to start with a credential that is not its own: a `worker` or `api` given
provider credentials exits, and so does an `api`, a `scheduler` or a `remediator` given a
secret for recipes.

**At Azure DevOps** there is no App, and no token for one repository. The credentials are two
personal access tokens:

| Credential | Held by | Scope | Lifetime |
|---|---|---|---|
| The token that reads | `scheduler`; and a `worker` host, in memory, for the job it was handed it for | Whatever the token's scopes and its account's permissions reach, in the organization | As long as the token is valid: a year at most, by the service |
| The token that writes | `remediator` | The same, with writing | The same |

In place of either token, a **service principal** of Microsoft Entra ID: an application of the
directory the organization is connected to, with a client secret or a certificate.

| Credential | Held by | Scope | Lifetime |
|---|---|---|---|
| The principal's secret, or its certificate and key | `scheduler` for the one that reads, `remediator` for the one that writes | Asks the directory for tokens | Set where it is made |
| The principal's token | The process that asked for it, in memory; and a `worker` host, in memory, for the job it was handed it for | Whatever the principal's permissions reach, in the organization | About an hour, by the directory. Asked for again when less than five minutes are left. |

A token and a principal for the same purpose, a principal with both a secret and a
certificate, and one with neither are refused at start-up.

So the two providers differ in what a stolen worker gives away:

| In the hands of | GitHub | Azure DevOps |
|---|---|---|
| A worker, during a job | One repository, read, for at most an hour | Every repository the token that reads reaches, until the token is revoked or expires. With a service principal: for at most an hour. |
| The remediator, for a delivery | One repository: contents and pull requests | Every repository the token that writes reaches |
| A recipe process | Nothing | Nothing |

What bounds the tokens there is what they are made with: the least scopes, and an account
that is a member of the projects the installation reads and of nothing else. A worker asks for
the token through the broker, as on GitHub, and holds it in memory for the job alone; it is in
no environment, no file and no log.

### 12.3 Isolation of recipe code

**The assumption.** Recipes are the organization's own code, changed by reviewed commits to
the control repo — as its CI pipelines are. The engine does not treat them as an adversary. It
does treat them as code that reads untrusted content, pulls in dependencies and can be wrong.

Each job's recipes therefore run in a separate process — the recipe process — that is started
for the job and ends with it. At every level:

- the process has no credentials — no provider token, no database address — and an empty
  environment;
- it gets files, settings and organization data from the worker, on request, and `ctx.http`
  requests are made by the worker, only to the hosts the recipe declares;
- a secret is handed by the worker to the recipe that declares it, on request, and to no
  other;
- the worker enforces the time and memory limits;
- what a recipe returns is validated, cut to size and scanned for secrets.

**What the processes do to themselves, on Linux.** The recipe process runs as the worker's
operating-system user. Three things keep what that user holds from recipe code, and what recipe
code is handed from leaving, at either level, with no privilege and no program besides the
server:

- **Every server process closes itself to the other processes of its user** when it starts.
  From then on none of them — a recipe process least of all — can read its environment or its
  memory, or attach to it. This is what keeps the database address, a provider key and the
  secrets for recipes where they are. The recipe process does the same, so that the recipe
  processes of different jobs are closed to each other.
- **The recipe process gives up the file system** before it is handed a recipe, with Landlock
  (Linux 5.13 and later): it and whatever it starts can open, create, remove or execute no
  file. It needs none: its code is loaded, and what a recipe reads arrives over the pipe.
- **The recipe process gives up the network** before it is handed a recipe, with a system-call
  filter (seccomp, Linux 4.14 and later) that is put on every thread of the process at once:
  it and whatever it starts can create no socket — open no connection, listen nowhere, look up
  no name. It needs none: it talks to the worker over the pipes it was started with, and a
  request a recipe makes with `ctx.http` is made by the worker, to the hosts the recipe
  declared. An attempt fails as it does for a process that is not permitted (`EACCES`); the
  recipe is not ended for trying. The filter is written for x86-64 and arm64, the
  architectures the product is built for.

None of the three can be undone by the process that did it. A kernel that does not let a
process do one of them is not an error: the worker says at start what its recipe processes can
reach, with a warning for each thing that is missing, and goes on. On other systems nothing of
this is done.

What the operating system lets the recipe process do besides is the **isolation level**, set
per worker with `LR_ISOLATION`:

| | `process` (default) | `sandbox` |
|---|---|---|
| Open network connections | on Linux: **no** · elsewhere: yes | **no** |
| Read the server's environment or memory | on Linux: **no** · elsewhere: yes | **no** |
| Read files outside the recipe protocol | on Linux with Landlock: **no** · elsewhere: whatever the worker's user can read | **system libraries and the executable only** |
| Write files | on Linux with Landlock: **no** · elsewhere: wherever the worker's user can write | **nowhere** |
| Start other programs | on Linux with Landlock: **no** · elsewhere: yes | **no** |
| See or signal other processes | yes | **no** |

- **`process`** is the ordinary level. It keeps credentials out of a recipe's reach — on Linux
  also from code that goes around `ctx` to look for them, in one `all` process as much as in
  a worker — bounds its time and memory and keeps a crash to itself. On Linux the recipe
  process has no network of its own either: what it was handed — the repository it is
  evaluating, a secret it declared — can leave only through `ctx.http`, to the hosts the
  recipe declared. **Elsewhere it does not confine the network:** code in the recipe process
  that sets out to can open connections, and so send what it was handed anywhere the worker's
  network lets it.
- **`sandbox`** is the hardening, for installations that want the operating system to confine
  recipe code as well: bubblewrap on Linux — new namespaces, no network, a read-only view of
  the system libraries and the executable, no capabilities — and `sandbox-exec` on macOS.
- **No silent fallback.** A worker told to use `sandbox` that cannot — the mechanism is
  missing, or not permitted — refuses to start and says why.
- **The control repo can insist.** With `execution.isolation: sandbox`, a worker at `process`
  refuses its jobs.

At either level the recipes of one repository share one process: the isolation protects the
installation from recipes, not recipes from each other.

---

## 13. Deployment and operation

### 13.1 What is deployed

- A container image for Linux on x64 and arm64, which holds the one executable,
  `lanterna-rubra`, and bubblewrap. The executable is not released by itself: whoever wants it
  without a container builds it from the source.
- PostgreSQL.

**Certificate authorities.** A process trusts the public certificate authorities the image
carries, and besides them the certificates of the PEM file `NODE_EXTRA_CA_CERTS` names — for
a network that inspects TLS, and for a server whose certificate is of the installation's own
authority.

- The file is read once, when the process starts. A file that is named and is not there,
  cannot be read or holds no certificate is a problem of the settings: the process lists it
  and exits with code 2. One that was read is named in the log at start, with the number of
  certificates it holds.
- A request to a provider, to GitHub's sign-in or to the directory of a service principal
  that fails because the certificate is not trusted is not tried again, and its error names
  the host and the variable. It is not a transient failure.
- Every form of deployment has a place for the file and gives it to every role: a path in
  the environment file of Docker Compose, a component of the Kubernetes manifests that
  mounts a ConfigMap, and values of the chart — the certificates themselves, which the
  chart keeps in a ConfigMap and whose change starts the pods again, or the name of a
  ConfigMap that holds them.

**What a release carries.** Beside the image, the Helm chart and the npm packages:

| | |
|---|---|
| Checksums | `SHA256SUMS`, of every file attached to the release. |
| Bill of materials | `lanterna-rubra.cdx.json`, in CycloneDX, of the server and so of the image that holds it: every package the lockfile installs for it, with its version, its license and the hash the registry gave for it; the project's own packages; and the Bun runtime that is compiled in. Development dependencies are not shipped and not listed. The image carries, besides, the builder's own list of the operating system's packages. `lr` has none of its own: its dependencies are those the registry records for its package. |
| Attestations | Statements signed with the identity of the release workflow and kept by GitHub — for the image, in the registry beside it as well: that each file of the release, the image and the chart were built by that workflow from the release's commit, and that the image contains what the bill of materials lists. |
| Provenance of the npm packages | As the registry records it for a package published by a trusted workflow. |

The executable carries its code compiled to bytecode, so that a process parses nothing when it
starts: about half the time to start, for some megabytes of size. It counts most for the
recipe process, of which one is started for every job.

The build itself names what it is made from exactly: the base images by digest, and every
action of the workflows by commit. Dependabot proposes the newer ones each week, as pull
requests that CI checks like any other. The version of Bun is named in the `Dockerfile` and in
both workflows; a test holds the three together, so that a pull request that moves one of
them alone fails and says where the others are.

Two Compose deployments are provided:

| Deployment | Processes | For |
|---|---|---|
| Single | One `all` container and PostgreSQL. | The place to start. Enough for an organization of thousands of repositories. |
| By roles | `migrate`, one `scheduler`, any number of `worker`s, one `remediator`, one `api`, and PostgreSQL. | Separating credentials: workers hold no key, the API holds no provider credential, the key that writes can live in one container. |

Both run at the default isolation level, `process` (§12.3). Where recipe code is to be kept
away from every credential at that level, deploy by roles: there the process that runs recipes
holds no key.

Both take GitHub's credentials as an App and its key or as a token in the App's place, and
neither where every connection is at Azure DevOps. A token never writes: by roles, a
deployment with one runs without its remediator.

For Kubernetes, manifests deploy the same roles: a Deployment each for `scheduler`, `worker`,
`remediator` and `api`, a Service in front of the scheduler for the workers, and one in front
of the API.

- Every pod brings the schema up to date in an init container before its role starts;
  migrations take turns, so the first to come migrates and the others find nothing to do.
- The settings that are not secrets are in a ConfigMap and the secrets in a Secret, and each
  role is given only what it reads: the App's key is mounted in the scheduler and the
  remediator, and nowhere else.
- Pods run as a user that is not root, on a read-only root file system, with no capabilities
  and without a token for the cluster's API — which recipe code would otherwise find.
- PostgreSQL, and whatever makes the API reachable from outside the cluster, are the
  installation's own. A second set of manifests adds a throwaway PostgreSQL, for a trial.

The same deployment is a Helm chart, configured by values in place of edited files. It keeps
all of the above, and differs in this:

- A release carries the chart at its own version: attached to the release, and in the
  registry beside the image. Installed without naming a version of the image, the chart runs
  the one it was released with; an image may be named by digest.
- The secrets are read from a Secret the installation names, under the same keys as the
  manifests read; or they are given as values and the chart makes the Secret. Settings are
  written into each role's own Deployment, so a change to one starts that role's pods again
  and no others.
- An upgrade migrates first, as a step of its own, before any pod is replaced: if the
  migration fails, the upgrade stops and the pods that run are left as they are. The pods
  still migrate for themselves, which is what a first installation relies on.
- Values that are missing, unknown or out of range are refused before anything is installed.
- Optional: an Ingress in front of the API; network policies that let workers reach the
  scheduler, anyone the API and nobody the rest, without limiting what the pods may reach;
  no remediator at all; the throwaway PostgreSQL; metrics from every pod, with a Service
  that has all of them behind it, a rule of the network policies for whoever collects them
  and a ServiceMonitor where the Prometheus operator runs; traces to a collector; a number
  of workers that follows the work there is (§13.2).

### 13.2 Scaling

- **Workers** scale horizontally and need no registration. Add them when recipes are slow or
  repositories are large — not when there are many repositories: the provider's pace is the
  ceiling (§6.8).
- **The number of workers can follow the work there is.** The scheduler that leads serves
  `lr_worker_slots_wanted` (§9.5): the jobs and fixes a worker holds or could take now — a
  job that is queued and due, of a run in progress, whose connection is not paused if it
  needs content; a job in a worker's hands; a fix that is requested and due, or being
  generated. A job that rests is not counted, and the number is zero between runs. It is
  written from the same conditions a worker's claim is, so it is above zero whenever a worker
  that asked would be given something. Optionally, and off by default, the chart renders a
  KEDA `ScaledObject` that reads the number from a Prometheus the operator names, and keeps
  one worker for every `worker.concurrency` of it between `worker.autoscaling.minReplicas` —
  which may be zero — and `maxReplicas`; the Kubernetes manifests have the same as a
  kustomize component. While the number cannot be read there are `worker.replicas` workers.
  KEDA and the Prometheus are the cluster's, not the product's.
- **A worker that is asked to stop** takes nothing more and finishes what it holds. After
  `LR_WORKER_STOP_SECONDS` — 90 by default; thirty less than the pod's grace period, in the
  chart — it ends the recipe processes of what is still in its hands and puts each job and
  fix back with the attempt it was taken with, so that being scaled away costs a repository
  nothing.
- **API servers** are stateless; several may run behind a load balancer.
- **Scheduler and remediator**: more than one of each may run; one leads, the others stand by.
- An installation without a remediator writes nothing, and says that this is why.

### 13.3 Resources

| | Needs |
|---|---|
| A worker | About 150 MB of its own, plus what the recipes of each job in progress use, bounded by `execution.memoryLimitMb` per job. Unpacking does not hold a repository in memory. Disk under `LR_WORK_DIR`: slots × the largest repository evaluated. |
| The scheduler and the API server | A few hundred megabytes; CPU only while a run is planned. |
| PostgreSQL | §14.3. |

### 13.4 Upgrading

1. Back up the database.
2. Stop the processes. A run in progress is left as it is.
3. Run `lanterna-rubra migrate` with the new version (`all` migrates by itself at start-up).
4. Start the new version. A run that was in progress continues from the stage it was in.

After any upgrade the next run evaluates every result again (§6.3): the first night after an
upgrade is a full night.

### 13.5 Backup and recovery

Back up the database as any PostgreSQL database; nothing else is state. A database that is lost
can be rebuilt by a full run: current results come back; history — transitions, findings,
snapshots, fixes — does not.

---

## 14. Quality attributes

### 14.1 Guarantees

| Attribute | Guarantee |
|---|---|
| Incrementality | A run on which nothing changed evaluates nothing and downloads nothing. |
| Isolation of failure | One recipe, repository, worker or connection failing affects only itself (§6.6). |
| Durability of good data | A failed run, an invalid control repo or an unreachable provider never removes or replaces stored results. |
| Resumability | A run, a delivery and a data backfill each continue where they stopped after an interruption. Nothing is opened twice. |
| Determinism | The same catalog version, content, settings, directory and clock produce the same results, scores and order of fixes. |
| Parity | `lr` and the server produce the same answers from the same inputs (§9.3). |
| Auditability | Every result is attributable to a commit, a recipe digest and a run; every action to who asked (§10.5). |
| Least privilege | §12.2. |
| Read-only by default | §8.1. |

### 14.2 Measured performance

These are measurements, not guarantees. They were taken against a stand-in for the GitHub API
that answers immediately, on one Apple M3 Pro laptop that also ran PostgreSQL 18, with four
workers of four job slots each, 10,000 small generated repositories, 200 recipes, 50 policies
and 1,000 exemptions. Treat them as an order of magnitude.

**The engine**

| | |
|---|---|
| Evaluating repositories | About 22 a second |
| A night on which nothing changed, 10,000 repositories | About 5 seconds, no downloads |
| A night with 1% of repositories changed | 9 to 11 seconds |
| A night with 10% changed | About 50 seconds |
| A full run, 10,000 repositories × 200 recipes | About 7 minutes |
| Deciding what is stale among 2 million pairs | Under 3 seconds |
| Deriving statuses, findings and scores: everything; on a night with 1% changed | 8 seconds; 0.4 seconds |
| An API request during a full run | 5 ms median, 14 ms at the 95th percentile |
| The overview page's requests during a full run | 66 ms median, 105 ms at the 95th percentile |
| Starting the recipe process of a job (macOS) | About 60 ms |

**Remediation**

| | |
|---|---|
| A quiet night with 2,000 pull requests open | 1.5 seconds and 23 provider requests spent on remediation |
| A night after people merged 100, closed 40 and pushed to 20 of them | 3.6 seconds; 321 requests more than the quiet night |
| A run that opens 50 pull requests at the default pace | A little over 3 minutes; 200 requests that create content; 56 in the busiest minute |

**Against GitHub itself**, the provider's pace is the ceiling, however many workers there are:

| | At the default pace |
|---|---|
| Inventory of 10,000 repositories | About 15 minutes |
| Evaluating repositories | 116 a minute |
| A night with 1,000 changed repositories | About 9 minutes, plus the inventory |
| A full run of 10,000 repositories | About 86 minutes, plus the inventory |
| Opening 50 pull requests | 3 to 4 minutes; about a hundred an hour is what the hourly limit allows |

### 14.3 Storage

Measured at 10,000 repositories × 200 recipes — 1.9 million results:

| | Size |
|---|---|
| After the first full run | 2.1 GB |
| Each night with 1% of repositories changed | + 11 MB |
| Each day's snapshot, whatever happened | + 3.5 MB: about 1.3 GB a year |
| Each later full run | No rows; about 100 MB of space that is reused |
| Each fix, with its history and a small change set | About 3 KB |

The size follows the number of results, so 1,000 repositories with the same catalog need a
tenth of it.

### 14.4 How it is held

The guarantees in this document are held by automated tests that run on every change:

- whole runs against an in-memory provider and against a stand-in that plays the GitHub API as
  GitHub documents it, including its rate limits, failures and write endpoints;
- a simulation of thirty nights over a generated estate, in which every stored result, score,
  grade, group score, compliance figure and finding is compared, every night, with a
  computation that shares no code with the engine;
- parity of `lr` and the server;
- recipes that do what a recipe must not, at both isolation levels — among them recipes that
  ask for a secret they did not declare, and that report, print and write the one they were
  handed — after which every row of every table and every log line is searched for the value;
- the web UI in a real browser — every view, every state, keyboard, narrow screen, contrast —
  and a check that it calls nothing outside the OpenAPI document;
- metrics read by a reader of the Prometheus text format that shares no code with what writes
  it, and compared with the health record of the run they describe; the same series at ten
  times the repositories; a run of a scheduler and two workers as separate processes received
  by a stand-in collector as one trace; and a collector that is away, slow or refusing;
- the samples of the user guides, executed;
- the built executables and the container image, started and exercised.

Against GitHub itself, the project has run: complete read-only runs over real organizations,
sign-in through a real App, and the delivery of a fix as a pull request — opened, updated,
closed and its branch removed — in a real repository.

Against Azure DevOps itself: complete runs over a real project whose repositories were given
policies that differ, with the settings compared with what was configured and the content
with a checkout; and fixes as pull requests — opened, updated in place, merged, abandoned,
their branch deleted under them, closed by the engine — in real repositories.

---

## 15. Extension points

The engine is extended through interfaces in `@lanterna-rubra/core`. An implementation is given
to the server where it is assembled.

| Interface | Purpose | What ships |
|---|---|---|
| `ScmProvider` | Everything the engine asks of a source-control host: list repositories, read settings and the directory, resolve a commit, materialize content, mint a repository token, report usage and what may be written, open a writer for a repository, read pull requests in bulk. | GitHub (github.com and GitHub Enterprise Server addresses); Azure DevOps (Azure DevOps Services); an in-memory provider for tests. |
| `RepositoryWriter` | The write side of a provider for one repository: read a branch, commit a change set on a base, open, update, comment on, label and close a pull request, delete a branch, list changed files. | GitHub; Azure DevOps. |
| `AttributeSource` | Where a repository's attributes come from. | Built-in attributes and the provider's custom properties. |
| `OwnershipResolver` | Who a repository belongs to. Its answer is stored with the repository and returned by the API. | One that answers nobody. |
| `AccessPolicy` | Whether a subject may perform an action on a resource (§10.4). | Allow by the permissions a caller carries. |
| `SignInProvider` | A way to sign in: where to send the browser, and who came back. | GitHub. |

A provider declares its **capabilities** — repository-scoped tokens, custom properties, pull
requests — and what is true of it whatever credentials it is given: the paths that need a
permission of their own, how long the text of a pull request may be, whether a commit can
make a file executable, whether labels are a list the repository keeps. The engine adapts: a
recipe restricted by `providers` is `not_applicable` elsewhere, and a provider that cannot
deliver pull requests is read-only.

A provider implementation is held to a **conformance suite** that ships with the core: the
same assertions the built-in providers pass.

---

## 16. Distribution and compatibility

### 16.1 What a release contains

A release is a version tag; every package carries the same version.

| Artifact | Platforms |
|---|---|
| Container image `ghcr.io/lanterna-rubra/lanterna-rubra` | linux/amd64, linux/arm64 |
| Helm chart `ghcr.io/lanterna-rubra/charts/lanterna-rubra` | — |
| npm packages under `@lanterna-rubra` | `sdk`, `declarative`, `core`, `provider-github`, `provider-azure-devops`, `cli` |
| `openapi.json`, the bill of materials, `SHA256SUMS` | — |

The server is run from its image, and `lr` from its npm package, on Bun. A release carries no
executable of either. Both compile to one self-contained file from the source, and every
change is tested on what that gives: `lr` on Linux and Windows, the server on Linux. The npm
packages are published from the release workflow through the registry's trusted publishing,
without a long-lived token.

### 16.2 Compatibility

| Surface | Promise |
|---|---|
| REST API | Versioned in its path (`/api/v1`). |
| `lr` JSON output | Versioned by `schemaVersion`; within a version, fields are only added. |
| File formats | `apiVersion: lanterna-rubra/v1` on recipes, policies, exemptions and configuration; unknown fields are errors, so a typo is never silently ignored. |
| Database | Forward-only migrations; released migrations are never edited. |
| Stored results | Never trusted across engine versions: the engine version is part of every recipe digest. |
| Recipes | Versioned by the author with semver; the digest, not the version, decides re-evaluation. |

### 16.3 License and telemetry

MIT. The product sends nothing to the project or to anyone else: its only outbound traffic is
to the provider, to the control repo's package registry, to hosts that recipes declare, and —
where the operator names one — to the operator's own collector of traces (§9.5).

---

## 17. Limits of the implementation

What is built, and is less than its description might suggest. Each is a known property of
this version, not a defect.

**Providers**

- GitHub and Azure DevOps are the providers. Everything measured at scale was measured against
  a stand-in for GitHub's API.
- Against GitHub Enterprise Server, the API address is configurable and nothing has been tried.
- Azure DevOps is Azure DevOps Services alone, with personal access tokens or service
  principals: no Azure DevOps Server, no managed identity. A personal access token is a
  person's or a service account's, and expires: from that day the service refuses it, and runs
  fail saying that the token was not accepted.
- A service principal was run against a stand-in for Microsoft Entra ID and for the service,
  never against either itself.
- At Azure DevOps a worker is handed the token that reads, not one for its repository (§12.2).
- Against Azure DevOps itself, the provider has read and written one small project of one
  person's organization. Not tried: a pull request closed by another account, tokens with the
  least scopes, the service over its limit, and a project of thousands of repositories.
- A file in LFS is read as its pointer at both providers, unless a GitHub repository puts its
  objects in archives.
- There is no sign-in through Azure DevOps or its directory: people sign in through GitHub or
  with a token of the API.
- A pipeline that is defined at Azure DevOps and not in the repository is invisible to
  recipes, which read files.
- Problems in settings are detected and never fixed: fixes are pull requests.

**Isolation**

- On Linux the sandbox does not stop a recipe from forking copies of itself. The copies are as
  confined as the original, and the time and memory limits apply to all of them together.
- The memory limit is enforced by sampling; a recipe can exceed it briefly. The worker reads
  what a recipe process and its children hold from the kernel's process table on Linux, and
  from `ps` elsewhere. A worker that can measure neither way says at start that the limit is
  not enforced.
- What a recipe process is kept from at the `process` level depends on the kernel. Closing the
  server's environment and memory needs Linux; giving up the file system needs Landlock, which
  a kernel older than 5.13 lacks and which a kernel or a container's system-call filter can
  leave switched off; giving up the network needs system-call filters that cover every thread
  of a process, which a kernel older than 4.14 lacks and a container's own filter can refuse.
  Where one is missing the worker warns at start, and the recipe process can read what the
  worker's user can read — in a single `all` process, a key given as a file — or open
  connections. Nothing makes a worker refuse to start for it.
- On a system other than Linux the recipe process can open network connections at the
  `process` level.
- A recipe that opens a connection of its own — `fetch`, a client library — where it should
  have used `ctx.http` fails on Linux, at either level, and works on macOS at `process`.
- Giving up the file system covers the thread that asks and the threads started after it, so
  it is done first, at the very start of the recipe process, before the runtime starts a
  thread that opens files. Nothing but that order holds it.
- The calls to the kernel are made through the runtime's foreign-function interface, which its
  authors call experimental. They are made once per process, at start; a failure there is
  the warning above, and never a recipe that does not run.
- The `sandbox` level inside a container usually needs a change to the container's security
  settings, and that combination has not been validated by the project.
- A recipe reaches other systems through `ctx.http` only: HTTP and HTTPS, to declared hosts,
  without following redirects.
- A secret for recipes is as confined as the recipe process is. Off Linux, at the `process`
  level, code that goes around `ctx` can read the worker's environment, secrets included,
  whatever it declared.
- The recipes of one job share a recipe process, at either level. A recipe that was made
  hostile can ask the worker in the name of another recipe of its job, and so be handed what
  that one declares. What the workers are given is therefore given to the catalog: a
  declaration keeps a secret from a recipe that is wrong, not from one that is hostile.
- A secret is masked as it is, in base64 and encoded for a URL. A recipe that reports it in
  another form — hashed, split, reversed — is not caught. A very short value is masked
  wherever those characters occur.
- A changed secret reaches a worker when it starts again. The engine reads environment
  variables and files, and integrates with no secret store.
- Building a catalog installs dependencies in the scheduler, whose own network access the
  server does not restrict.

**Access**

- What an access policy hides is hidden from lists and by id, but still **counted**: in the
  status, in a recipe's results by status, and in every roll-up and trend. An exemption that
  names a hidden repository still shows that name.
- Without an access policy of the installation's own, everyone who may sign in may read
  everything, start runs, ask for fixes and make tokens.
- Whether someone may sign in is decided from the directory the inventory last read: someone
  who joined an organization since the last run is refused until the next one. Removing someone
  takes effect at their next sign-in.
- Who approved an exemption is not recorded — only the commit that introduced it.
- A repository's owners are an empty list unless the installation supplies a resolver.

**Remediation**

- One fix is one pull request in one repository. A moved file is delivered as a deletion and an
  addition.
- A pull request is opened and labelled; reviewers and assignees are the repository's own
  matter.
- A campaign has a rate per run and no schedule of its own.
- Merges and declines are counted on the day the engine learned of them, which is the day of
  the next run.

**Web UI**

- Nothing about the estate can be changed from it except asking for a run, asking for a fix,
  running a campaign and pausing what writes. Policies, exemptions and recipes are written in
  the control repo; they cannot be created through the API either.
- A cool-down after a declined pull request can be overridden through `lr` and the API, not
  from the UI.
- Previews, the audit log, the list of policies, and a repository's settings and attributes are
  in the API and have no page.
- A recipe's health is computed from its most recent 200 evaluation records.
- A group that is an organization read through several connections shows its figures and not
  its list of repositories.
- English only. Tested in WebKit and Chrome; not tested with a screen reader.

**Recipes from packages**

- Every recipe of a named package enters the catalog; a part of a package cannot be named.
- Ids are not qualified by their package. Two packages that use one id cannot both be named.
- A package that says nothing of the versions of the recipe SDK it works with is loaded
  unchecked. One that does not suit the installed version then fails as any recipe that does
  not load.
- A package that is refused for its statement is told which way to look, not which version:
  a build asks no registry what other versions exist.
- Validation finds the templates a code recipe's fix renders where their names are written as
  text in a call to `ctx.templates.render`. A name that is computed is not checked.
- `lr validate` in a package checks what its `package.json` says is published. It does not
  build the package or look inside what a registry holds.
- Nothing requires the recipe ids or the template names of a package to begin with its subject.
- Where the control repo is a directory, its installed dependencies are not part of what
  identifies its content: a package changed in place, with no change to the control repo's
  files, builds no new catalog version.

**Verification**

- Resuming a run that was interrupted in its `resolve` stage is built like the resumption of
  the other stages and is not exercised by a test of its own.
- Auto mode, campaigns and a pull request closed by a person have run against the stand-in for
  GitHub only; against GitHub itself, one fix was delivered, updated and closed.
- The deployment by roles has run against GitHub with connections that only read: full runs
  shared between workers, a worker killed and the scheduler stopped in the middle of a run,
  an orderly stop and a restart on the same database. Its remediator has delivered nothing
  there.
- The Kubernetes manifests have run on one single-node cluster, against GitHub, with
  connections that only read, a PostgreSQL inside the cluster and the control repo as a
  directory: full runs, a scheduler away for longer than a worker waits, and the leader of two
  schedulers and a busy worker deleted in the middle of a run. Not tried: a cluster of several
  nodes, an upgrade from one version to the next, a control repo fetched from the provider,
  and an Ingress.
- The Helm chart has been installed on the same single-node cluster with its throwaway
  PostgreSQL and its network policies: every role became ready, the API answered through its
  Service, an upgrade ran its migration step and replaced the pods, and a pod outside the
  release was refused by the database while one inside was not. It ran with an App that does
  not exist, so no run got past reading the control repo. Not tried: its Ingress, an upgrade
  between two versions of the product, and the chart as a release publishes it.
- Metrics are read by the tests' own reader of the text format, and a Prometheus has read an
  installation on the single-node cluster through whole runs. Traces have been received only
  by a stand-in collector written for the tests: no OpenTelemetry Collector or tracing
  backend has received its spans. The chart's ServiceMonitor and its rule for whoever
  collects metrics have been rendered and not installed.
- Workers that follow the work have been tried on the same single-node cluster, from the
  Kubernetes manifests, with KEDA 2.21 and that Prometheus: a run that began with no worker,
  workers deleted in the middle of a run, and a Prometheus stopped. Not tried: the chart's
  `ScaledObject` installed — it is rendered, and is the same object — a cluster of several
  nodes or one that adds them, a Prometheus that asks who is reading, and two schedulers. A
  worker that stops gives back what it holds but does not interrupt a download: one that is
  still downloading when its time is over is left behind, and its job is taken by another
  worker all the same.
- Recipes from packages have run through whole runs with a package placed beside a control repo
  that is a directory, and through a build that installs a package from the lockfile of a
  fetched control repo — a package that is a directory of that control repo. The authoring
  end-to-end makes a package with `lr init --package`, packs it as it would be published,
  installs that tarball in a control repo and names it there, with the compiled `lr`. No
  package has been installed from a registry by a test, and none has been named by an
  installation.

**History**

- Daily figures count enforced findings; advisory findings are recorded and listed.
- For an installation upgraded from a version without policies, history before the upgrade is
  derived from the record of status changes, using today's attributes, severities and scoring
  rules.

---

## 18. Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | Recipes in TypeScript, plus declarative YAML for the common cases. | One runtime for engine, SDK and recipes; the SDK's types are the documentation. Most standards need no code. |
| D2 | Self-hosted, one organization per installation. | Repository content and write access stay inside the organization. |
| D3 | A policy assigns enforcement per recipe: `enforced`, `advisory`, `off`. | Standards have to be rolled out gradually; "visible but not counted" replaces a warning status. |
| D4 | The highest-priority policy entry wins whole; entries are never merged. | What applies to a repository can be read off one entry. |
| D5 | Recipes declare their inputs; unchanged fingerprints are carried forward. | The only way a nightly run over thousands of repositories costs what changed. A weekly full run verifies the declarations. |
| D6 | The job queue is a PostgreSQL table. | One stateful dependency; planning and enqueueing in one transaction. |
| D7 | Writing takes a credential of its own, the narrowest the provider has: on GitHub an App, never a personal token; at Azure DevOps a second token, never the one that reads. | On GitHub: short-lived tokens scoped to one repository, and commits attributed to the App and verified. At Azure DevOps, which has neither: the credential that writes is in one role and no other, and the engine's behaviour is the same at both — the difference is in what a credential reaches, and is stated (§12.2). |
| D8 | Recipe code never holds a credential and runs in a separate process. | Repository content is untrusted, and recipes are code that reads it — with dependencies, and with bugs. This costs little and holds at every level. |
| D9 | Recipes are treated as the organization's own reviewed code: a separate process is the default, and the operating system's sandbox is a hardening an installation asks for — never a silent fallback. | Organizations run their recipes as they run their CI. A sandbox that every containerized installation must first make room for costs more than it protects by default; where it is asked for, a boundary that is quietly absent is worse than none. |
| D10 | Content is fetched as an archive of one commit, not cloned. | One request, no Git history, no credentials on disk; nothing to configure about depth. |
| D11 | A job re-evaluates the dependency closure of its stale recipes instead of storing what a dependency handed over. | Dependency data is never stored, and a dependency's cached result is checked for free. |
| D12 | Policies, exemptions, findings and scores are derived from stored results in a stage of their own. | Changing what counts is derived in seconds from what is stored, and is no reason of its own to evaluate. The rules exist once, in the code `lr` shares. |
| D13 | Trends are read from daily snapshots. | A trend cannot change after the fact, and reading one does not depend on how many results there are. |
| D14 | Fixes are pull requests, verified before delivery, one per recipe and repository. | People decide; a fix that does not fix is never shown to them; the unit of review is one standard. |
| D15 | Writing needs the provider's grant, the installation's declaration and a role of its own. | No single mistake makes an installation write. |
| D16 | Only the remediator writes, and it talks to the other roles through the database alone. | The credential that can write exists in one place. |
| D17 | A declined pull request is respected: a cool-down per finding, and a breaker per recipe. | A tool that argues gets switched off. |
| D18 | Campaigns live in the database; policies and exemptions in the control repo. | A campaign is an operation with a beginning and an end; a policy is a standing rule that deserves review. |
| D19 | The web UI is a client of the public API and nothing more, embedded in the executable, loading nothing from another host. | Everything it shows can be scripted; it works on a closed network; a strict content security policy is possible. |
| D20 | Sign-in through the GitHub App the server already has, and API tokens; no passwords of the server's own. | Nothing new to administer; who may sign in follows the organization. |
| D21 | Authorization is one interface asked before every operation, with a permissive default. | Installations differ in who may see what; the engine fixes where the question is asked, not the answer. |
| D22 | Own provider client over `fetch`; own queue; dependencies bundled into one executable. | Few moving parts, and one artifact to deploy. |
| D23 | Bun as runtime, bundler, type checker, linter, formatter and test runner. | One tool; the server and `lr` compile to self-contained executables. |
| D24 | Open source under MIT, with no telemetry. | The product reads everything an organization writes; it has to be inspectable and silent. |
| D25 | A secret for recipes is an environment variable of the workers under a prefix of its own, declared by name in the recipe's manifest; no secret store is integrated. | A recipe cannot name a setting of the server's; what a recipe may have is reviewed with the recipe; and every platform already has its way of putting a secret in an environment. |
| D26 | On Linux the processes confine themselves — closed to others of their user, and the recipe process without a file system — by asking the kernel directly. | The recipe process runs as the worker's user, and a user of its own would need a privilege the locked-down container does not have; a helper program would be one more thing to build, sign and trust. Both calls need no privilege, work inside a pod, and cannot be undone. |
