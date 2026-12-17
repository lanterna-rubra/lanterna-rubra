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
| **Planned** | Intended for the first stable version. |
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
| **Helm chart** | Planned | A Kubernetes deployment by roles, with workers scaled on the depth of the queue. |
| **Metrics and traces** | Planned | Prometheus metrics for runs, jobs, the queue, provider budgets and remediation; OpenTelemetry traces through a run and a job. Today a run's health record and the JSON logs carry this. |
| **`container` isolation level** | Planned | A third level beside `process` and `sandbox`: each job's recipes in a container of their own, for platforms where the operating-system sandbox cannot be used. |
| **The sandbox inside a container** | Owed | The operating-system sandbox works on Linux and macOS hosts. Inside a container it usually needs a change to the container's security settings; that combination, and its start-up cost on Linux, has not been validated. The Compose deployments run at `process` until it is. |
| **The Compose deployments, started** | Owed | Both are written and their images are built and smoke-tested; neither has been brought up end to end by the project on a Docker host. |
| **Limiting forks in the Linux sandbox** | Planned | A recipe can fork copies of itself, each as confined as the original and all under the same time and memory limits. A limit on the number of processes closes that. |
| **Releasing what is on the main line** | Planned | Auto mode, campaigns, the fix figures and previews are built and on the main line, after version 0.2.0. Before the next release tag, the macOS jobs of the CI workflow, switched off for a provider outage, are switched back on. |

---

## 2. Identity and access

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

## 3. Ownership and attributes

The interfaces exist and the engine stores what they answer; nothing that implements them
ships.

| Item | Status | What it is |
|---|---|---|
| **Ownership resolvers** | Considered | Who a repository belongs to — from CODEOWNERS, a custom property, a service catalog. |
| **Team roll-ups and "my repositories"** | Considered | Scores and findings by owning team, and a view of what the signed-in person owns. They follow from a resolver. |
| **Notifications routed by owner** | Considered | Follows from a resolver and from notifications. |
| **More attribute sources** | Considered | Attributes from a file in the repository, or from an external catalog, beside the provider's custom properties. |

---

## 4. Evaluation

| Item | Status | What it is |
|---|---|---|
| **Event-driven rescans** | Considered | Webhooks from the provider, so that a push or a change of settings is evaluated within minutes and not at night. |
| **Evaluation of pull requests** | Considered | A recipe's result as a status check on a pull request, before a change reaches the default branch. Today the engine is deliberately not a merge gate. |
| **Fingerprints scoped to paths** | Considered | A recipe declaring which paths it reads, so that a push that touches none of them re-evaluates nothing. Today any push re-evaluates every recipe that reads content. |
| **Results per sub-project** | Considered | For monorepos: a recipe evaluated once per package or service, with results of their own. |
| **Stored dependency data** | Considered | Keeping what a dependency hands over, so that a job need not re-evaluate dependencies whose inputs did not change. |

---

## 5. Remediation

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

## 6. Interfaces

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

## 7. Providers

| Item | Status | What it is |
|---|---|---|
| **Azure DevOps** | Planned | See §1. |
| **GitHub Enterprise Server, verified** | Owed | The API address is configurable; nothing has been tried against a server. |
| **GitLab, Bitbucket** | Considered | Further implementations of the provider interface. |

---

## 8. Project

| Item | Status | What it is |
|---|---|---|
| **Checks required on the main line** | Owed | The CI workflow runs on every push; the repository does not yet require it. |
| **Server tests on macOS in CI** | Planned | Back on before the next release (§1). |
| **A scale measurement against GitHub** | Deferred | Everything measured at ten thousand repositories was measured against a stand-in. No estate of that size is available to the project. |
