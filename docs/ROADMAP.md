# Lanterna Rubra — Roadmap

| | |
|---|---|
| **Document** | What is planned, deferred or considered, and not built |
| **Companion of** | [The specification](SPEC.md), which describes what is built |
| **Date** | 2026-12-17 |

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
| **Helm chart** | Planned | Manifests for a Kubernetes deployment by roles exist. Still to come: a chart, so that an installation is configured by values and not by editing files; the migration as a step of its own before an upgrade; and workers scaled on the depth of the queue, which needs the metrics below. |
| **Metrics and traces** | Planned | Prometheus metrics for runs, jobs, the queue, provider budgets and remediation; OpenTelemetry traces through a run and a job. Today a run's health record and the JSON logs carry this. |
| **Secrets for recipes** | Planned — committed | A recipe that calls a service of the organization's needs to authenticate to it, and today has nowhere to get a credential from but the control repo. A recipe will declare the secrets it needs by name, and the worker will hand it the values of exactly those, from the worker's own environment — never the rest of that environment, and never a setting of the server's. Values are redacted from everything stored and logged. Where the values come from is the deployment's matter: the engine reads environment variables and integrates with no secret store; an installation that keeps its secrets in one fills the worker's environment from it, or reads it in a recipe's own code. |
| **Credentials out of reach at the `process` level** | Planned | At the default isolation level the recipe process runs as the worker's operating-system user, and in a single `all` process that user can read the App's private key. The recipe process is to run without access to what the server holds — as a user of its own, or with the key no longer readable once it is loaded — so that the default level keeps its promise in the one-container deployment too. |

---

## 2. Recipes from packages

A catalog today has two sources: the standard catalog, which ships inside the product, and the
`recipes/` of the organization's control repo. A recipe that suits many organizations and not
most of them — about one language, one build tool, one platform — belongs in neither, and can
be shared only by copying its directory. A control repo will be able to name packages of
recipes, and the project will keep a library of them that anyone can contribute to.

A package is an npm package laid out like a control repo: `recipes/` and `templates/`. The
control repo already has a `package.json` and a lockfile, and a build of the catalog already
installs from them exactly what the lockfile says, running no package scripts. Nothing else
fetches anything.

| Item | Status | What it is |
|---|---|---|
| **Naming packages in the control repo** | Planned — committed | `catalog.packages` in `lanterna-rubra.yml` lists packages by name. Each must be a dependency in the control repo's `package.json`; its version is the one in the lockfile. A build of the catalog loads the recipes of each named package after the install, bundles them and stores them in the catalog version, as it does the organization's own. A package that is installed and not named contributes nothing. A new version of a package arrives as a commit to the control repo, reviewed like any other, and never by itself. |
| **One catalog, one set of ids** | Planned — committed | A recipe id is unique in a catalog, whatever its source. The same id in two packages, or in a package and the standard catalog, fails the build and names both. A recipe of the control repo's own with the id of a package's recipe replaces it, with a warning, as it replaces a standard recipe today. A recipe may depend on a recipe of a named package. A template of a package is replaced by one of the same name in the control repo. |
| **Where a recipe came from** | Planned — committed | A stored recipe records its package and that package's version beside `standard` and `local`, and the API, a recipe's page and `lr` show it. Its digest is computed from what runs, as for any recipe, so a new version of a package re-evaluates only the recipes it changed. |
| **Installed is not applied** | Planned — committed | A package's recipe is evaluated only where a policy names it. The implicit policy of a control repo without `policies/` covers the standard catalog and the organization's own recipes, and no package's: naming a package must never change a score by itself. |
| **A package and the engine it was written for** | Planned | A package states the versions of the recipe SDK it works with. A build refuses a package whose statement leaves out the installation's version, and says which version of the package to look for. |
| **The command line and packages** | Planned | `lr validate`, `lr run` and `lr fix` read the named packages from the control repo's installed dependencies, so that what passes on a laptop is what the server accepts. In a package's own repository `lr test` and `lr validate` work as they do in a control repo, the layout being the same. |
| **The library** | Planned — committed | A repository of the project's, apart from this one, that holds packages of recipes by subject — a language, a build tool, a platform — each published under the project's scope. A directory for each recipe, with its tests and fixtures; an id that begins with its package's subject, which the library's checks require; declarative recipes preferred, since they run no code of their own; no dependency a recipe needs when it runs. Each package has named owners, and the checklist a standard recipe is reviewed against is run as a check on every contribution. |
| **Part of a package** | Considered | Naming the recipes of a package that enter the catalog, or those that do not. Without it, a package's recipes are all in the catalog and a policy decides which count. |
| **Namespaces for recipe ids** | Considered | Ids qualified by their package in the engine, in place of a prefix kept by convention. |
| **An index of recipes** | Considered | A page built from the manifests of the library's packages: what each recipe checks, its severity and category, whether it has a fix. |
| **Levels of maturity** | Considered | Marking a recipe of the library as experimental or stable, and a path by which a recipe most organizations want moves to the standard catalog. |

The standard catalog stays inside the product: an installation without a package registry
still has a catalog. A package's recipes run under the isolation level and the limits of any
recipe, and its fixes are delivered under the same guardrails. They are nonetheless code that
somebody else wrote: naming a package is the organization's decision, made where its other
decisions are reviewed.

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
| **A scale measurement against GitHub** | Deferred | Everything measured at ten thousand repositories was measured against a stand-in. No estate of that size is available to the project. |
