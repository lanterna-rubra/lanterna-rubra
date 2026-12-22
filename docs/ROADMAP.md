# Lanterna Rubra — Roadmap

| | |
|---|---|
| **Document** | What is planned, deferred or considered, and not built |
| **Companion of** | [The specification](SPEC.md), which describes what is built |
| **Date** | 2026-12-22 |

## About this document

The [specification](SPEC.md) is the contract: it describes only what is implemented. This
document holds everything else — what was specified at some point and not built, what was
deferred, and what is only being considered.

**How an item leaves this document.** When something here is implemented and held by tests, it
is described in the specification and removed from here. Nothing is described in both.

**What an entry promises.** Nothing about dates. The order of the sections is the order of
intent — what stands between the product and a first stable version comes first — and within a
section entries are unordered.

| Status | Meaning |
|---|---|
| **Planned** | Intended for the first stable version. *Committed* marks what the project's owner has decided will be built. |
| **Deferred** | Decided, by the project's owner, not to be done at this stage. |
| **Considered** | An idea with a known shape and no commitment. |
| **Owed** | Built and described in the specification, with a verification still outstanding. |

---

## 1. Toward a first stable version

What separates the product as built from a version 1.0.

| Item | Status | What it is |
|---|---|---|
| **The nine variables that became fields of the control repo are no longer read** | Planned · *Committed* | `LR_PROVIDER_POINTS_PER_MINUTE`, `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE`, `LR_WRITE_REQUESTS_PER_MINUTE`, `LR_WRITE_REQUESTS_PER_HOUR`, `LR_SIGNIN_USERS`, `LR_SIGNIN_ORG_MEMBERS`, `LR_SESSION_IDLE_MINUTES`, `LR_SESSION_MAX_HOURS` and `LR_BADGES` are still read where the file does not have their field. In 1.0 they are not: a process that is given one refuses to start and names the field, and the values that set them leave the chart, the Compose files and the Kubernetes files. |
| **Settings in the control repo, the rest of the trial** | Owed | Badges, a connection's pace, the audit entries and a named login signing in were seen to follow the control repo on a cluster, with nothing started again. Not tried there: a login the file keeps out; the two session times; the pace of writing while fixes are delivered; a connection at Azure DevOps; an invalid file; the chart; more than one API process. |
| **An installation behind TLS inspection** | Owed | Every form of deployment gives the roles a certificate authority of the organization's own. Seen: the server's runtime reaching a provider from a container, through a gateway that inspects TLS, once it was given the authority; and, against a site with a certificate nobody trusts, a run that fails with the reason, the start refused for a file that cannot be used, and the same run getting through with the certificate given — with Docker Compose. Not tried: a whole run through such a gateway; a package registry behind one; the chart and the Kubernetes component installed on a cluster, where they were only rendered. |
| **Notifications** | Planned | Messages driven by what *changed* in a run, never by unchanged state: new failures, regressions, exemptions about to expire, a run that failed, a recipe that was suspended. Channels: Slack, Microsoft Teams, e-mail, a generic webhook. Digests per run, routed by attribute selectors. |
| **Traces against a real backend, and the chart's ServiceMonitor** | Owed | A Prometheus has read an installation through runs, and workers were scaled on what it read. Traces are still held only by tests with a collector of their own: no OpenTelemetry Collector or tracing backend has received a run. The chart's ServiceMonitor has been rendered and not installed. |
| **Workers that follow the work, beyond one node** | Owed | Tried on a single-node cluster, from the Kubernetes manifests. Not tried: the chart's own `ScaledObject` installed, a cluster that adds nodes for the workers, a Prometheus that asks who is reading, and two schedulers changing places while workers are scaled. |
| **A recipe process of its own for a recipe that holds a secret** | Considered | The recipes of one job share a process, so a recipe that was made hostile can be handed a secret another recipe of its job declares. Evaluating each recipe that declares secrets in a process of its own would make the declaration hold against that too — at the `sandbox` level, where the process cannot reach the worker's environment either. It costs a process for each such recipe and repository. |
| **A worker that insists on what its recipe processes gave up** | Considered | Where the kernel does not let a recipe process close itself, or give up the file system or the network, a worker warns and goes on. A setting that makes it refuse to start instead, as it does for a sandbox it cannot have. |

---

## 2. Recipes from packages

A control repo can name packages of recipes, take all of a package or part of it, and the
recipes that enter its catalog go by their package's namespace ([the specification](SPEC.md),
§4.14). `lr` works in a package's own repository as it does in a control repo, and
`lr init --package` starts one. What that leaves follows from the namespaces.

| Item | Status | What it is |
|---|---|---|
| **Templates in a namespace** | Considered | Template names are still one set across every package a control repo names, kept apart by a prefix by convention. A package's templates under its namespace would need a way for the control repo to replace one, as it can today by name. |

---

## 3. Identity and access

| Item | Status | What it is |
|---|---|---|
| **Sign-in through OpenID Connect** | Deferred | A second sign-in provider beside GitHub, for organizations with their own identity provider. The interface it would implement exists. |
| **Roles** | Considered | Named sets of permissions for people — reader, operator, administrator — assigned by group. Today every signed-in person can do everything unless the installation supplies its own access policy as code. |
| **Visibility mirrored from the provider** | Considered | An access policy that shows a person the repositories they can see at the provider. |
| **Hiding counts** | Considered | What an access policy hides is still counted in the status, in a recipe's results by status, and in roll-ups and trends. Aggregates that respect the policy would close that. |
| **Who approved an exemption** | Considered | The author and reviewers of the commit that introduced an exemption, recorded with it. Today only the commit is. |
| **Membership at sign-in** | Considered | Asking the provider whether a person is a member when they sign in, instead of going by the directory the last run read. |
| **Ending sessions** | Considered | An operation to end a person's sessions. Today that is a statement run on the database. |

---

## 4. Ownership and attributes

The interfaces exist and the engine stores what they answer; nothing that implements them
ships.

| Item | Status | What it is |
|---|---|---|
| **Ownership resolvers** | Considered | Who a repository belongs to — from CODEOWNERS, a custom property, a service catalog. |
| **Team roll-ups and "my repositories"** | Considered | Scores and findings by owning team, and a view of what the signed-in person owns. They follow from a resolver. |
| **Notifications routed by owner** | Considered | Follows from a resolver and from notifications. |
| **More attribute sources** | Considered | Attributes from a file in the repository, or from an external catalog, beside the provider's custom properties. |

---

## 5. Evaluation

| Item | Status | What it is |
|---|---|---|
| **Event-driven rescans** | Considered | Webhooks from the provider, so that a push or a change of settings is evaluated within minutes and not at night. |
| **Evaluation of pull requests** | Considered | A recipe's result as a status check on a pull request, before a change reaches the default branch. Today the engine is deliberately not a merge gate. |
| **Fingerprints scoped to paths** | Considered | A recipe declaring which paths it reads, so that a push that touches none of them re-evaluates nothing. Today any push re-evaluates every recipe that reads content. |
| **Results per sub-project** | Considered | For monorepos: a recipe evaluated once per package or service, with results of their own. |
| **Stored dependency data** | Considered | Keeping what a dependency hands over, so that a job need not re-evaluate dependencies whose inputs did not change. |

---

## 6. Isolation of recipe code

The default level is `process`: recipes are an organization's own reviewed code. The operating
system's sandbox is a hardening an installation asks for. None of what follows stands between
the product and a first stable version.

| Item | Status | What it is |
|---|---|---|
| **The sandbox inside a container** | Owed | The `sandbox` level works on Linux and macOS hosts. In a container with Docker's default security settings a worker told to use it refuses to start, as designed. With the container's seccomp and AppArmor profiles lifted, on a host that restricts unprivileged user namespaces, bubblewrap still could not set up its network namespace. Which settings of a container and of its host make it work, and what it costs at start-up on Linux, is not established. |
| **Limiting forks in the Linux sandbox** | Considered | A recipe can fork copies of itself, each as confined as the original and all under the same time and memory limits. A limit on the number of processes closes that. |
| **`container` isolation level** | Considered | Each job's recipes in a container of their own, for platforms where the operating-system sandbox cannot be used. It was part of the first plan for version 1 and is no longer. |
| **Protocols other than HTTP for recipes** | Considered | A recipe reaches other systems through `ctx.http` alone. A database client or a gRPC call would need a door of its own through the worker. |

---

## 7. Remediation

| Item | Status | What it is |
|---|---|---|
| **One pull request for several recipes** | Deferred | Grouping the fixes of one repository into a single pull request. Every guardrail and outcome is defined per repository and recipe today; what a grouped pull request means when it is declined, or half-fixed by hand, has to be defined first. |
| **Remediation of settings** | Considered | Changing a repository's settings — protecting a branch, say — through the provider's API, behind an approval. Today a problem in settings is reported and never fixed. |
| **Issues for failures without a fix** | Considered | Opening an issue in the repository where a recipe fails and has no fix. |
| **Reviewers and assignees** | Considered | Asking named people or teams to review a pull request of the engine's. |
| **Fixes that span repositories** | Considered | A change that needs pull requests in several repositories, and pull requests that depend on one another. |
| **Scheduling campaigns** | Considered | By time of day, by day of the week, by team. Today a campaign has a rate per run. |
| **Moves as moves** | Considered | A moved file is delivered as a deletion and an addition. |
| **Fixes written with a language model** | Considered | A recipe can already ask a model for the content of its fix: through `ctx.http`, to a host it declares, with a key it is handed as a secret — and the check, run again on the result, decides whether the fix is kept. What that leaves is what would make it something the product offers and not something each recipe assembles: a model named once for the installation and reached through the context, so that a recipe names no host and holds no key; a time limit for a fix apart from a check's; a pull request that says a model wrote its change; and a record of what content was sent out to the model. |
| **Overriding a cool-down from the web UI** | Considered | Possible through the command line and the API today. |
| **A live run of a campaign, and a pull request that is declined** | Owed | Against GitHub itself, fixes have been asked for by a person and opened by a run in auto mode, and their pull requests merged by a person. A campaign, and a pull request closed without merging — with the cool-down that follows — have run against the stand-in only. |

---

## 8. Interfaces

| Item | Status | What it is |
|---|---|---|
| **A page for previews** | Considered | A preview is printed by the command line and returned by the API. |
| **Pages for the audit log, the policies, and a repository's settings and attributes** | Considered | All are in the API. |
| **Writing policies and exemptions outside the control repo** | Considered | Creating or proposing them through the API or the UI — most likely as a pull request against the control repo, so that review stays where it is. |
| **A recipe's health from all its records** | Considered | Computed from the most recent 200 evaluation records today. |
| **A group across connections** | Considered | An organization read through several connections shows its figures and not its list of repositories. |
| **Languages other than English** | Considered | |
| **A screen-reader pass of the web UI** | Owed | Structure, names, focus, keyboard and contrast are held by tests; no person with a screen reader has been through it. |
| **Walkthroughs by newcomers** | Owed | Somebody who has not seen the project following the installation and the path from a first fix to a first campaign. |
| **Export for business intelligence** | Considered | Snapshots and findings in a form a warehouse loads, beyond CSV. |
| **A Backstage plugin** | Considered | Scores and findings on a component's page. |

---

## 9. Providers

| Item | Status | What it is |
|---|---|---|
| **Azure DevOps, what was not tried** | Owed | The provider has read and written one small project of one person's organization. Not tried: a pull request abandoned by another account than the engine's; tokens with the least scopes the guide names; the service over its limit, which is answered and was never seen; a project of thousands of repositories, and how large an archive the service makes; the chart installed with its tokens. |
| **A service principal at Azure DevOps, tried** | Owed | A principal of Microsoft Entra ID in place of the personal access tokens is built, and was run against a stand-in for the directory alone. Owed: a run against an organization that is connected to a directory, reading as one principal and writing as another. |
| **The time of the last push at Azure DevOps** | Considered | The service does not give it with a repository. It can be had from the list of pushes, at a request more for each repository every night. |
| **Azure DevOps Server; a managed identity; workload identity federation** | Considered | The server product at an address of the installation's; and credentials that are nobody's and are not kept: the identity of the machine the server runs on, or of its workload in a cluster. |
| **A recipe that answers which provider a repository is at** | Considered | A recipe others depend on, so that what differs by provider is decided in one place. `ctx.repo.provider` says it to a recipe written in code today. |
| **GitHub Enterprise Server, verified** | Owed | The API address is configurable; nothing has been tried against a server. |
| **GitLab, Bitbucket** | Considered | Further implementations of the provider interface. |

---

## 10. Project

| Item | Status | What it is |
|---|---|---|
| **Checks required on the main line** | Owed | A change reaches the main line through a pull request only, and the CI workflow runs on each. The repository does not yet require any of its checks to pass. |
| **Pinned base images kept current, in practice** | Owed | Dependabot has moved the pin of an action — the commit and the version beside it — as the pins are written here. It has proposed no newer base image yet: the first such pull request is where it is seen to move a digest the same way. |
| **What processes do to themselves, across kernels** | Owed | Tried on Linux 6.8 on arm64, in a container under Docker's default settings and in a pod under the `restricted` Pod Security Standard, and by CI on its runners. Not tried: a kernel without Landlock, a kernel older than 4.14, a hardened runtime's system-call filter, a C library other than glibc. |
| **The Helm chart, installed from a release** | Owed | A release has been made with the chart: it is attached to the release, in the registry, public and attested. Nobody has installed it from there yet, nor has it taken an installation from one version of the product to the next. Its Ingress has not been tried either. |
| **The bill of materials, read by a scanner** | Owed | The attestations of a release's image and chart have been checked with `gh attestation verify`. Not tried: the same for the files attached to a release, and a scanner given the server's bill of materials. |
| **A scale measurement against GitHub** | Deferred | Everything measured at ten thousand repositories was measured against a stand-in. No estate of that size is available to the project. |
