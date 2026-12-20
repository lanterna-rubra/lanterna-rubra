# Lanterna Rubra — Roadmap

| | |
|---|---|
| **Document** | What is planned, deferred or considered, and not built |
| **Companion of** | [The specification](SPEC.md), which describes what is built |
| **Date** | 2026-12-20 |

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
| **Azure DevOps provider** | Planned | A second implementation of the provider interface: inventory, settings, directory, content, tokens, pull requests. With it, the normalization of settings across providers — which fields of branch policies map to which normalized setting — and provider-specific attributes. |
| **Notifications** | Planned | Messages driven by what *changed* in a run, never by unchanged state: new failures, regressions, exemptions about to expire, a run that failed, a recipe that was suspended. Channels: Slack, Microsoft Teams, e-mail, a generic webhook. Digests per run, routed by attribute selectors. |
| **Traces against a real backend, and the chart's ServiceMonitor** | Owed | A Prometheus has read an installation through runs, and workers were scaled on what it read. Traces are still held only by tests with a collector of their own: no OpenTelemetry Collector or tracing backend has received a run. The chart's ServiceMonitor has been rendered and not installed. |
| **Workers that follow the work, beyond one node** | Owed | Tried on a single-node cluster, from the Kubernetes manifests. Not tried: the chart's own `ScaledObject` installed, a cluster that adds nodes for the workers, a Prometheus that asks who is reading, and two schedulers changing places while workers are scaled. |
| **A recipe process of its own for a recipe that holds a secret** | Considered | The recipes of one job share a process, so a recipe that was made hostile can be handed a secret another recipe of its job declares. Evaluating each recipe that declares secrets in a process of its own would make the declaration hold against that too — at the `sandbox` level, where the process cannot reach the worker's environment either. It costs a process for each such recipe and repository. |
| **No network at the `process` level** | Considered | On Linux the recipe process gives up the file system by itself; Landlock, from Linux 6.7, lets it give up TCP connections in the same way. It would leave a recipe that was made hostile nowhere to send what it was handed, without the sandbox — and would break a recipe that opens a connection of its own where it should have used `ctx.http`, on some kernels and not on others. |
| **A worker that insists on what its recipe processes gave up** | Considered | Where the kernel lets a recipe process neither close itself nor give up the file system, a worker warns and goes on. A setting that makes it refuse to start instead, as it does for a sandbox it cannot have. |

---

## 2. Recipes from packages

A control repo can name packages of recipes, and the recipes of a named package enter its
catalog ([the specification](SPEC.md), §4.14). What that leaves is the library those packages
come from, and what would make packages easier to live with. `lr` works in a package's own
repository as it does in a control repo, and `lr init --package` starts one.

| Item | Status | What it is |
|---|---|---|
| **The library** | Planned — committed | A repository of the project's, apart from this one, that holds packages of recipes by subject — a language, a build tool, a platform — each published under the project's scope. A directory for each recipe, with its tests and fixtures; an id that begins with its package's subject, which the library's checks require; declarative recipes preferred, since they run no code of their own; no dependency a recipe needs when it runs. Each package has named owners, and the checklist a standard recipe is reviewed against is run as a check on every contribution. |
| **A package installed from a registry, verified** | Owed | The tests install a package from a directory, and the authoring end-to-end from the tarball a publish would upload. Nothing has installed one from a registry, and no installation has named one. |
| **Part of a package** | Considered | Naming the recipes of a package that enter the catalog, or those that do not. Today a package's recipes are all in the catalog and a policy decides which count. |
| **Namespaces for recipe ids** | Considered | Ids qualified by their package in the engine, in place of a prefix kept by convention. |
| **An index of recipes** | Considered | A page built from the manifests of the library's packages: what each recipe checks, its severity and category, whether it has a fix. |
| **Levels of maturity** | Considered | Marking a recipe of the library as experimental or stable, and a path by which a recipe most organizations want moves to the standard catalog. |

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
| **Live runs of auto mode and campaigns** | Owed | One fix has been delivered, updated and closed against GitHub itself. Auto mode, a campaign, and a pull request closed by a person have run against the stand-in only. |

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
| **Azure DevOps** | Planned | See §1. |
| **GitHub Enterprise Server, verified** | Owed | The API address is configurable; nothing has been tried against a server. |
| **GitLab, Bitbucket** | Considered | Further implementations of the provider interface. |

---

## 10. Project

| Item | Status | What it is |
|---|---|---|
| **Checks required on the main line** | Owed | The CI workflow runs on every push; the repository does not yet require it. |
| **Pinned versions kept current, in practice** | Owed | Dependabot is configured to propose newer actions and base images each week. It has proposed none yet: the first pull requests are where it is seen to move a digest and a commit as the pins are written here. |
| **What processes do to themselves, across kernels** | Owed | Tried on Linux 6.8 on arm64, in a container under Docker's default settings, and by CI on its runners. Not tried: a kernel without Landlock, a hardened runtime's system-call filter, a C library other than glibc. |
| **The Helm chart, from a release** | Owed | The release workflow packages the chart, attaches it to the release, pushes it to the registry and attests it. No release has been made with it yet. The first one is where the chart is installed from the registry — whose package has to be made public once, by hand, as the image's was — and where the chart takes an installation from one version of the product to the next. Its Ingress has not been tried either. |
| **Attestations of a release, verified** | Owed | The release workflow writes the bill of materials of the server and attests the files of the release, the image and the chart. No release has been made with it yet: the first one is where `gh attestation verify` is tried on what it produced, and where a scanner is given the bill of materials. |
| **A scale measurement against GitHub** | Deferred | Everything measured at ten thousand repositories was measured against a stand-in. No estate of that size is available to the project. |
