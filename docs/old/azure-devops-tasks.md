# Azure DevOps provider: tasks and completion conditions

| | |
|---|---|
| **Roadmap entry** | [*Azure DevOps provider*](../ROADMAP.md#1-toward-a-first-stable-version) — Planned |
| **Builds on** | `main` after 0.6.1 |
| **Date** | 2026-12-21 |
| **Status** | A plan. Nothing of it is built. The decisions of §2 were put to the project's owner on 2026-12-21; the table says which were answered and how. |

This document is the plan for the work. What is built is described in the
[specification](../SPEC.md), which says nothing of Azure DevOps today beyond naming it as a
provider id.

Identifiers do not collide with those of the earlier task documents: exit conditions are
**AX**, decisions are **AD**, what is not known yet is **AU**, and the task groups have their
own prefixes.

## 1. What this is

**The entry.** A second implementation of the provider interface: inventory, settings,
directory, content, tokens, pull requests. With it, the normalization of settings across
providers — which fields of branch policies map to which normalized setting — and
provider-specific attributes.

**What carries this today.**

| What | Where it is today |
|---|---|
| The interface a provider implements | `ScmProvider` and `RepositoryWriter` in `@lanterna-rubra/core`: eleven methods to read and deliver, ten to write in one repository |
| What a provider is held to | The conformance suite of the core: ten assertions on reading, four on writing, run against a harness the provider's tests supply |
| The provider's name | `azure-devops` is a provider id: a connection and a recipe's `providers` may say it, and both validate. A server given such a connection answers that it does not support the provider yet |
| A recipe that is one provider's | `providers` in its manifest; elsewhere its result is `not_applicable` |
| What a provider cannot do | `capabilities`: tokens for one repository, custom properties, pull requests. Declared; nothing in the server reads the first |
| A provider without tokens for one repository | GitHub with a personal token in place of the App: a worker is handed that token. The path exists and is the one Azure DevOps takes (AD5) |
| The seam in the server | `ProviderKit`. One module, `wiring.ts`, imports a provider, and it builds one kit: GitHub's |

**What is missing.** Three things, and the provider is only the first.

1. *The provider.* A package beside `provider-github`, with a fake of the service to test
   against.
2. *The places where the product is GitHub's in more than name.* The interface is neutral;
   what stands around it was written with one provider to look at.

   | Where | What it assumes |
   |---|---|
   | `wiring.ts`, `main.ts` | One kit for every connection; a connection of another provider is refused |
   | `settings.ts` | Credentials are `LR_GITHUB_*`, and there are no others |
   | `controlSourceFor` | A control repo named by a URL is at GitHub |
   | The connection in `lanterna-rubra.yml` | `organization` and an `apiUrl` that defaults to GitHub's; `allowWorkflows` |
   | A repository's name | Two parts, `owner/name`, with no spaces — in policies' references, the command line, the API. Azure DevOps has three levels: organization, project, repository; a project's name and a repository's may hold spaces |
   | `remediation/fixes.ts` | The paths a fix needs a permission of its own for are `.github/workflows/` |
   | The broker's pacing | Points per minute, 700 by default, six for a repository: GitHub's numbers. Azure DevOps counts load over a sliding five minutes, and says so in headers |
   | Content | A gzipped tar of a commit. Azure DevOps gives a zip |
   | A pull request's text | Written for a body of 65,536 characters. Azure DevOps keeps 4,000 |
   | Labels | Those that exist in the repository are put on, and none is created. In Azure DevOps a label exists by being put on |
   | `lr run --repo <url>` | The URL is GitHub's |
   | Redaction | The token shapes it knows are GitHub's |
   | The recipes library | Nine places marked `TODO(providers)`: where CODEOWNERS lives and how it is written, where a pipeline is defined, what the directory answers for, what a setting means where the provider has no such setting |

3. *What a setting means there.* A branch of GitHub has one protection rule. A branch of
   Azure DevOps has policy configurations — several, of several types, some for the branch
   and some for the whole project — and permissions beside them. The mapping is the
   contract recipes are written against, and it has to be decided, not discovered (AD6).

**In scope.** The provider, read and write, with personal access tokens; its fake; the
changes around the interface that let a second provider in without changing the first;
configuration and deployment files; the recipes library; the guides; a trial against a real
organization, recorded. After those, as a step of its own: a service principal in place of
the tokens (SP).

**Not in scope.**

- Azure DevOps Server, the product an organization hosts itself (AD1).
- Repositories under Team Foundation Version Control. Git repositories only.
- Signing in through Microsoft Entra ID. It is the roadmap's *Sign-in through OpenID
  Connect*, an entry of its own. Until then — and this is meant to be temporary — people of
  an installation sign in through GitHub or with an API token.
- A recipe that answers which provider a repository is at, for other recipes to depend on.
  The owner raised it on 2026-12-21 and left it for later. A recipe written in TypeScript
  reads `repo.provider` today; such a recipe would give the same to one that is declared.
- Ownership read from Azure DevOps — required reviewers of a policy, as owners of a
  repository. The resolver stays the one that answers nobody.
- Pipelines, work items, wikis and artifacts as things to evaluate. A recipe reads the files
  of a repository and its settings.
- Service hooks. The engine asks at night; nothing calls it.
- GitLab and Bitbucket.

## 2. Decisions

**Decided** is the owner's answer of 2026-12-21. **Proposed** is what the work goes by unless
the owner turns it back before the work it governs begins.

| | Question | Answer | |
|---|---|---|---|
| **AD1** | Which Azure DevOps? | **Azure DevOps Services** — `dev.azure.com` — and nothing else. `apiUrl` on such a connection is refused. Azure DevOps Server becomes a roadmap entry, Considered. | Decided |
| **AD2** | What is a connection? | One **organization and one project** of it: `organization`, and a new field, **`project`**, which an Azure DevOps connection must have and a GitHub connection may not. An organization with several projects has a connection for each. | Decided |
| **AD3** | What is a repository's name? | `fullName` is **`<project>/<repository>`**, and `owner` is the project. Spaces and case are kept as the service has them; a policy's reference is `azure-devops:<project>/<repository>`, compared without regard to case as now; on the command line a name with a space is quoted. The attribute `org` is the organization, and a new attribute, **`project`**, is offered to selectors and roll-ups. | Decided |
| **AD4** | What does the engine sign in to Azure DevOps with? | **Two personal access tokens**: one that reads — `LR_AZURE_DEVOPS_TOKEN` — and one that writes — `LR_AZURE_DEVOPS_WRITE_TOKEN` — which the remediator alone is given. Without the second a connection is read-only whatever it declares. A **service principal of Microsoft Entra ID** follows as a step of its own (SP), and is what an organization would run with; nothing before it depends on it. A token belongs to a person: the guide says to make both for an account that is the engine's own, since a pull request that the account's person closes by hand is otherwise taken for one the engine closed. | Decided |
| **AD5** | How does a worker get content, when no token reads one repository only? | **With the connection's read token**, handed to it by the broker for the job it holds — the path a GitHub connection with a personal token takes today. Nothing in how the system works changes. What is given up is said where the two providers are compared: at GitHub with the App a worker can reach the one repository of its job for an hour; at Azure DevOps it can reach whatever the read token reads, for as long as that token lives. The write token never leaves the remediator. | Decided |
| **AD6** | Which policy is which setting? | The table of §2.1. What has no counterpart is **absent**, never `false`: a recipe that reads an absent setting has to say what that means, and the library's recipes are changed to (LB2). `settings.has-description` and the recipes over CODEOWNERS become GitHub's. | Decided |
| **AD7** | What is the directory? | **Members** are the users of the organization, by principal name, lower-cased. **Teams** are the teams of the connection's project, by name, with their members. If reading it turns out to cost more than a run should pay (AU7), it is read only when a recipe of the catalog declares the directory as an input. | Proposed |
| **AD8** | Labels. | Every label a fix asks for is put on. There is no list to check against. The interface's promise is reworded: none is created *where labels are a list the repository keeps*. | Proposed |
| **AD9** | A pull request's text. | The provider says how long a body may be. The text is made to fit: the part that says what the fix is and the footer the engine recognizes its own by are kept whole, and what does not fit goes into a comment that is posted with it. | Proposed |
| **AD10** | Paths a fix needs a permission of its own for. | The provider names them: `.github/workflows/` at GitHub, none at Azure DevOps, where a pipeline's file may be anywhere and has no permission of its own. `allowWorkflows` on an Azure DevOps connection is refused with a message that says so. | Proposed |
| **AD11** | Pacing. | A kit says what its budget is and what a download costs, in its own unit. For Azure DevOps: requests per minute, a default to be set from measurement (AX7), and the headers of the service always obeyed — `Retry-After`, and a pause of the connection when what remains reaches nothing. `LR_PROVIDER_POINTS_PER_MINUTE` stays GitHub's. | Proposed |
| **AD12** | The control repo. | `LR_CONTROL_REPO` may name a repository of Azure DevOps — `https://dev.azure.com/<organization>/<project>/_git/<repository>`, with or without `.git` at its end — and the host of the URL decides which credentials are needed. `lr run --repo` takes the same URL, with the read token. | Proposed |
| **AD13** | The package. | `@lanterna-rubra/provider-azure-devops`, published as the GitHub provider is, since the command line depends on it for AD12. Its first publication and its trusted publisher are the owner's to do. | Decided |

### 2.1 Settings, normalized (AD6)

"Blocking" is a policy configuration that is enabled and blocks. A configuration applies to
the default branch when its scope names the repository and the branch — exactly, or by a
prefix — or names no repository, which is the whole project.

| Setting | From |
|---|---|
| `defaultBranch.name` | The repository's default branch |
| `defaultBranch.requiresPullRequest`, `protected` | True when at least one blocking configuration applies to the branch: with one, nothing reaches the branch but through a pull request |
| `defaultBranch.requiredApprovals` | The least number of reviewers of the *minimum number of reviewers* policy; 0 without one |
| `defaultBranch.requiresStatusChecks`, `requiredStatusChecks` | Blocking *build validation* policies, by the name of the pipeline, and blocking *status check* policies, by genre and name; sorted |
| `defaultBranch.requiresLinearHistory` | True when a *merge strategy* policy allows no merge commit |
| `defaultBranch.requiresCodeOwnerReview` | Absent. Required reviewers by path are near it and are not it; they are in `raw` |
| `defaultBranch.allowsForcePush`, `allowsDeletion` | Absent in the first version. They are permissions, not policies, and are answered per identity (AU6) |
| `defaultBranch.requiresSignedCommits` | Absent. There is no such policy |
| `merge.allowMergeCommit`, `allowSquash`, `allowRebase` | The *merge strategy* policy; all true without one |
| `merge.allowAutoMerge`, `deleteBranchOnMerge` | Absent. Both are chosen per pull request |
| `visibility` | The project's: a repository has none of its own |
| `description`, `homepage`, `features` | Absent. A repository has none |
| `lastPushAt` | Absent unless it comes with a request that is made anyway (AU3) |
| `raw` | The policy configurations that apply to the default branch, as the service gave them |

And of the inventory: `archived` is always false — there is no archive — and `disabled` is
the service's own; `fork` is the service's own; topics, languages and custom properties are
empty, and the capability says there are no custom properties.

## 3. Exit conditions

**AX1.** The conformance suite of the core — reading and writing — passes for the provider
against its fake, with the suite's estate expressed in a project.

**AX2.** An installation with a GitHub connection and an Azure DevOps connection, both
faked, goes through a night: both are inventoried, evaluated and scored, a fix is delivered
as a pull request in each, and a merged one and a declined one are recognized in each. A
limit reached at one provider pauses that connection and not the other.

**AX3.** No test of the GitHub provider or of a GitHub-only installation changes what it
expects. The changes around the interface (SM) are merged before any Azure DevOps code, and
pass with one provider.

**AX4.** The write token is in the remediator's hands and in no other's: a scheduler, a
worker and an API process that are given it do not read it, and nothing the broker answers
carries it. What a worker is handed is the read token, and the specification and
`SECURITY.md` say what that reaches, beside what the App's token reaches at GitHub.

**AX5.** A process that is given an Azure DevOps connection and no token says which variable
is missing and stops, as it does for GitHub. A connection that declares `read-write` where
there is no write token is read-only, and the server says why wherever it says a
connection's mode. A configuration with `apiUrl` or `allowWorkflows` on such a connection,
without `project` on one, or with `project` on a GitHub one, is refused with a message that
says why.

**AX6.** Against a real organization (LV): the inventory lists what the project's own pages
list; the normalized settings of at least ten repositories, made to differ, are compared by
hand with the policies the pages show; the content of a commit is, file for file and byte
for byte, what a `git` checkout of it holds, for a repository with an executable, a link, a
file in LFS and a submodule; the directory names the members and teams the pages name.

**AX7.** Against the same organization: a full inventory and a full run are measured — the
requests by kind, the time, what the service's headers said — and the default budget of AD11
is set from it. No delay or refusal of the service goes unanswered.

**AX8.** Against the same organization, with the write token: a fix opens a pull request; a
second run finds it and opens no other; a change of the recipe moves its branch; one closed
by another account is counted as declined and one closed by the engine is not; a merged one
ends the fix. Nothing is left open, and no branch of the engine is left behind.

**AX9.** Every recipe of the library either passes its tests on a repository of Azure DevOps
as the provider presents it, or says `providers: [github]`. No `TODO(providers)` is left.
The library is released, naming the minor of the product that carries the provider, before
that minor is.

**AX10.** The chart and the Kubernetes and Compose files carry the tokens from a secret to
the roles that read them — the read token to the scheduler, the write token to the
remediator — and to no other. Rendered, and installed once.

**AX11.** The specification describes the provider as built, the roadmap no longer plans
it, and a guide takes an operator from nothing to a connection that is read and one that is
written to: which account, which two tokens, the least scopes of each (AU10), which
variables.

**AX12.** `bun run check` and `bun run e2e` pass.

**AX13.** *For the step SP alone.* With a service principal in place of the tokens, AX1 and
AX2 pass, and AX6 and AX8 are repeated in an organization that is connected to a directory
of Entra ID.

## 4. Tasks

### Around the interface (SM)

Before any Azure DevOps code, and with no change to what GitHub does (AX3).

- **SM1.** Kits by provider. `ProviderKit` stays; the server holds one per provider id and
  asks the one a connection names. `wiring.ts` becomes one module per provider and a small
  one that chooses. A connection whose provider has no kit is refused as today.
- **SM2.** Names. Say in the interface what `fullName` is — two parts, the first the
  provider's container of repositories — and hold with tests that a name with a space and
  with upper case goes through policies' references, selectors, the API's addresses, the
  command line and the UI's links unharmed.
- **SM3.** Paths that need a permission of their own come from the provider (AD10).
  `WORKFLOWS` leaves `remediation/fixes.ts`.
- **SM4.** The limit of a pull request's body comes from the provider, and the text is made
  to fit it (AD9).
- **SM5.** Labels (AD8): the interface's words, and the remediator's use of the answer.
- **SM6.** Pacing by kit (AD11): the budget and the unit are the kit's; the broker's pacer
  is given them per connection.
- **SM7.** The control repo by the host of its URL (AD12).
- **SM8.** The conformance suite: what it asks of topics, properties and a description is
  asked only of a provider whose capabilities have them; the estate's owner is whatever the
  harness says a container is called.
- **SM9.** Redaction knows the shapes of Azure DevOps' tokens.

### The provider, reading (RD)

- **RD1.** The package, its client: the base addresses, the API version pinned in one
  place, retries for what may succeed later, the observer the server counts and traces
  requests with, the service's limit headers turned into `RateLimit` and
  `RateLimitedError`.
- **RD2.** The credential: a personal access token, behind one small interface that answers
  "the token to send now" — so that a principal's token, which runs out and is renewed, can
  take its place (SP1). Never logged.
- **RD3.** Inventory: the repositories of the connection's project and the head of each
  default branch, in pages the engine can pause between. The identifier is the repository's
  own, which survives a rename.
- **RD4.** Settings: the policy configurations of the project, read once and laid over its
  repositories as §2.1 says. `getSettings` of one repository reads the same and gives the
  same hash.
- **RD5.** The directory (AD7).
- **RD6.** `resolveCommit`: a branch, a tag, a commit.
- **RD7.** `materialize`: the zip of a commit, unpacked as it arrives under the limits of
  size and number that the tar is held to; a path that leaves the directory, a link and a
  special file are not written and are reported; executables are named where the archive
  says which they are (AU4).
- **RD8.** `mintToken` answers with the read token, and the capability says that tokens are
  not for one repository (AD5); `usage`.

### The provider, writing (WT)

- **WT1.** `writeAccess`: whether the write token may create a branch, push to it and open a
  pull request in the project, asked in one request, and what is missing in the service's
  own words. Without a write token: not granted, and the reason says which variable.
- **WT2.** `commit`: one push of a change set on a base, refused with `BranchMovedError`
  when the branch is not where the caller said; `replace`, a branch moved from its head to a
  commit that is not its descendant (AU1); a file's mode (AU2).
- **WT3.** Pull requests: find by branch, open, update, close, comment, label, the files one
  changes with the Git name of each; `mergeable` from the service's merge status, with
  "not worked out yet" kept apart from "no"; `closedBySelf` from who closed it.
- **WT4.** `pullRequests`: the state of many at once, at a cost that does not grow by one
  request for each (AU5).
- **WT5.** `deleteBranch`, and `readBranch`.

### The fake (FK)

- **FK1.** A fake of the service, in the package as GitHub's is: a project, repositories,
  refs, pushes, items as zip, policy configurations, the graph, pull requests with their
  threads and labels, the limit headers, and tokens with scopes. It records what was
  written, for tests to read.
- **FK2.** The harness of the conformance suite on it (AX1).

### The server and the command line (WI)

- **WI1.** `settings.ts`: `LR_AZURE_DEVOPS_TOKEN` and `LR_AZURE_DEVOPS_WRITE_TOKEN`, each
  with a `_FILE` form; which role reads which (AX4); what is said when one is missing (AX5).
- **WI2.** The kit of Azure DevOps and its place in `main.ts`, for reading and for the
  remediator.
- **WI3.** The connection's schema: `project`; what is refused on which provider (AX5); the
  JSON Schema regenerated.
- **WI4.** The attribute `project`, in selectors, roll-ups and the API.
- **WI5.** `lr run --repo` and `lr fix --repo` with an Azure DevOps URL (AD12); the words
  of the usage texts that say `<owner>/<name>`.
- **WI6.** The UI: nothing is expected to change beyond a provider's name where a
  connection is shown. Looked at, with a connection of each.
- **WI7.** The test of AX2.

### Deployment (DY)

- **DY1.** The chart: values and secret keys for the two tokens, the read one to the
  scheduler and the write one to the remediator.
- **DY2.** The Kubernetes files and the Compose files, the same.

### The recipes library (LB)

- **LB1.** Each of the nine `TODO(providers)`: decided, done, removed.
- **LB2.** Recipes over settings — the default branch's name, its protection, its required
  review, a description, recent activity: what each answers where a setting is absent.
  `settings.has-description` has nothing to read at Azure DevOps and becomes GitHub's.
- **LB3.** `ownership.*`: CODEOWNERS is GitHub's file and GitHub's syntax; the recipes say
  so with `providers`.
- **LB4.** `contents.ci-pipeline-exists`: the places a pipeline is defined at Azure DevOps.
- **LB5.** Fixtures of a repository as the Azure DevOps provider presents it, for the tests
  of every recipe that stays neutral. The index says which provider a recipe is for.
- **LB6.** The release (AX9).

### Documentation (DC)

- **DC1.** `docs/azure-devops.md`: the guide of AX11, beside `github-app.md`.
- **DC2.** The specification: the providers that ship, the capabilities, a repository's
  name, the settings as §2.1, and decision D7 in words that hold for both providers — with
  a table of what each credential can reach at each provider, in a worker's hands and in the
  remediator's (AD5).
- **DC3.** `configuration.md`, `installation.md`, `operations.md`, `reference.md`,
  `SECURITY.md`: the connection, the variables, the limits, what a worker can reach.
- **DC4.** The roadmap: the entry leaves; what was not tried stays as Owed; Azure DevOps
  Server, a managed identity and workload identity federation enter as Considered, and a
  recipe that answers which provider a repository is at.
- **DC5.** `docs/validations/azure-devops.md`: the trial, as it went.

### The trial (LV)

- **LV1.** Reading (AX6), and the measurement (AX7).
- **LV2.** Writing (AX8).

### A service principal (SP)

After everything above, and nothing above waits for it.

- **SP1.** The token of a principal of Entra ID, from its tenant, client id, and a secret or
  a certificate: asked for, kept, renewed before it runs out; behind the interface of RD2.
- **SP2.** `LR_AZURE_DEVOPS_TENANT_ID`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_CERTIFICATE_FILE`,
  and the same under `LR_AZURE_DEVOPS_WRITE_` for a second principal; one kind of credential
  at a time, and what is said when two are given.
- **SP3.** What a worker is handed then: the principal's token, which lasts about an hour.
  The comparison of DC2 gains a row.
- **SP4.** The fake's token endpoint; the chart and the files of DY; the guide.
- **SP5.** The trial of AX13.

## 5. Suggested order

Each step is a pull request, and the product can be released after any of them.

1. **SM**. GitHub alone, nothing changed for it.
2. **RD**, **FK**, the read half of AX1.
3. **WI**, **DY**: an Azure DevOps connection that is read, end to end, against the fake.
   Then **LV1**, which settles AD11's number and AU3 to AU10.
4. **LB**, released.
5. **WT**, the write half of AX1, AX2. Then **LV2**.
6. **DC**, and the roadmap.
7. **SP**.

A release after step 4 has Azure DevOps read-only; the connection's `mode: read-write` is
refused there until step 5.

## 6. Needed from the project owner

- For the trial, in the organization of Azure DevOps Services the owner keeps for tests, in
  which, by the owner's word of 2026-12-21, every repository may be read and written to:
  two personal access tokens — one that reads, one that writes — placed where the GitHub
  credentials are, outside the repository.
- npm: the first publication of the new package and its trusted publisher, as was done for
  the others.
- For SP5: an organization that is connected to a directory of Entra ID, and a principal
  added to it. An organization that is not connected cannot take one.
- A word on any of AD7 to AD12, if one of them is not to stand.

## 7. What is not known yet

Each is settled by trying it against the service, in the step that needs it. None is
believed to change the plan; AU1 and AU5 may change its cost.

| | What | Why it matters |
|---|---|---|
| **AU1** | Whether a branch can be moved to a commit that is not its descendant in one request, and which permission that asks for. | `commit` with `replace`. Two requests leave a moment in which the pull request shows another change. |
| **AU2** | Whether a push through the API can make a new file executable, and whether it keeps the mode of one it changes. | A fix that adds a script. If not, such a fix fails there with a reason, and the guide says so. |
| **AU3** | Whether the head of every default branch, and the time of the last push, can be had for less than a request per repository. | The inventory's cost: a request per repository every night, or a handful per project. |
| **AU4** | What the zip of a commit does with executables, links, files in LFS and submodules, and how large an archive the service will make. | `materialize`, and what `MaterializeResult` can honestly report. |
| **AU5** | Whether pull requests can be listed by who opened them, across a project, with all that `PullRequest` needs. | `pullRequests`: otherwise it is a request for each one that is open. |
| **AU6** | What it costs to ask whether a branch may be force-pushed or deleted, and for whom the answer is. | Two settings that are absent until this is known. |
| **AU7** | How many requests the graph and the teams take for an organization of a few thousand people. | AD7's fallback. |
| **AU8** | Whether the service answers over the limit with a delay or with a refusal. Its guide says a delay; people report 429. | RD1 handles both; the test of AX2 needs to know which to fake. |
| **AU9** | Which characters a project's and a repository's name may hold. `/` is believed to be refused in both. | AD3 stands on it. |
| **AU10** | The least scopes with which the read token does all of RD, and the write token all of WT. | The guide of AX11, and what AD5 hands a worker. |

## 8. Sources

- [Authenticate to Azure DevOps with Microsoft Entra ID](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/entra?view=azure-devops)
- [No new Azure DevOps OAuth apps beginning April 2025](https://devblogs.microsoft.com/devops/no-new-azure-devops-oauth-apps/)
- [Rate and usage limits](https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits?view=azure-devops)
- [Items - Get](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/items/get?view=azure-devops-rest-7.1)
- [Pull Requests - Update](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/update)

## 9. As built

What was decided while building, where the plan left it open or where what was built is not
what the plan says. The record of the trial is
[validations/azure-devops.md](../validations/azure-devops.md).

**Where the plan was changed**

- **A file in LFS is its pointer** (AX6 asked for the file). The service's archive holds the
  pointer, and so does GitHub's unless a repository is set otherwise. Recipes read three lines
  of text at both.
- **A role that is given the token that writes and is not the remediator refuses to start**
  (AX4 said it does not read it). A credential where it has no use is a mistake worth stopping
  for, as it is for a worker that is given a key.
- **A deleted branch does not close its pull request** at this service. Found in the trial:
  the provider now says, of every pull request the engine holds open, whether its branch is
  there — a request each — and the engine takes a missing branch for a refusal and closes the
  pull request itself.
- **A run counts a download as the requests it is.** A kit says what a download is in requests
  by kind (`contentRequests`): three there, and no token.
- **The comparison of AX6 "by hand with the pages"** was with the configuration as it was sent
  to the service through its API, written down beforehand — not with the pages read by eye.
- **The library** (LB): six recipes declare `providers: [github]` and keep their ids, with an
  allowance of the library's own rule that a recipe for one provider names it; the pull
  request template recipe reads each provider's places and became code.

**What the plan left open**

| | Settled as |
|---|---|
| AD11, AX7 | `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE`, default 600. Fetching costs three. The service's headers are obeyed whatever is set. |
| AU1 | No. The commit is made on a ref beside the branch, the branch is moved to it in one update that names where it was, and the other ref is deleted. |
| AU2 | A push cannot make a new file executable: such a fix is refused with that reason. One it edits stays executable. |
| AU3 | No: a request for each repository's head. The time of the last push is absent. |
| AU4 | No modes in the zip, so the tree is read with it; a link is a file holding its target, a submodule a file holding a commit — written as a link and an empty directory; a file in LFS is its pointer. |
| AU5 | Yes: active pull requests by who created them, across the project; one request more for each that is no longer among them, and one for each open one's branch. |
| AU6 | A permission of whoever asks, not a setting: both are absent. |
| AU7 | The teams of the project and the union of their members. Not measured at size. |
| AU8 | Not seen: 4,500 requests in a minute drew nothing. Both a delay and a refusal are answered. |
| AU9 | A repository's name cannot hold `/`, `\`, `#`, `%`, `?`, `:` or end in a dot; it may hold spaces and end in `.git`. |
| AU10 | Not shown with narrow tokens. The guide names the scopes the service documents; a token whose scope does not write is found out by a request that changes nothing. |
| `writeAccess` | The scope first, then one question for the three permissions a delivery needs: *Contribute*, *Create branch*, *Contribute to pull requests*. |
| Who abandoned a pull request | Read from the thread the service writes for the change of status; the pull request does not say. |
| A token with two dots | Sent as a bearer token; any other, as a personal access token. |
| Compose | The files still ask for a GitHub App. An installation with Azure DevOps alone takes those lines out of its copy; the chart needs no App with `azureDevOps.enabled`. |

**Not done**

- AX8's "closed by another account": the test organization has one account.
- AX10's "installed once": the chart was rendered and linted with the tokens, not installed.
- AX13, the trial of SP5: the test organization is connected to no directory.

**WI6, as done**

The UI was looked at over a stand-in for the service, not over the service: the overview, the
repositories of a project under their `<project>/<repository>` names, a repository's page and
its link to the provider, a fix proposed from its page and its pull request's link, and the
remediation page. One thing was wrong and is changed: a connection's "Workflow files" said
"Never changed", which is GitHub's rule. The status now names each connection's provider, and
the page says of a connection elsewhere that such a file is changed as any other.

**The service principal (SP), as built**

- SP1: `servicePrincipal()` of the provider's package — the client-credentials grant of the
  directory, with a secret or with a statement signed by a certificate's key (PS256, the
  certificate named by the SHA-256 of its DER encoding, as the directory documents it). A token is kept until five minutes before it
  runs out; several requests at once wait for one answer; a failure is not kept.
- SP2: the four variables, and the same after `LR_AZURE_DEVOPS_WRITE_`; `_CERTIFICATE_FILE`
  holds the certificate and its key in one PEM. A token and a principal for the same purpose
  are refused, each purpose on its own: a token that reads beside a principal that writes is
  allowed. `LR_AZURE_DEVOPS_LOGIN_URL` names another cloud's directory, or a stand-in.
- SP3: `mintToken` hands over the principal's token with the time it runs out. Nothing else
  in the broker or the worker changed.
- SP4: the stand-in plays the directory under its own address (`loginUrl`), checks a secret
  or a signed statement, and refuses a token whose time has passed. The chart has
  `azureDevOps.principal` and `azureDevOps.writePrincipal`; the Compose files pass a secret,
  and a certificate there is a file of the installation's own to mount.
- The command line takes a token alone: `AZURE_DEVOPS_EXT_PAT`. A token of the directory
  given there is sent as a bearer token.
