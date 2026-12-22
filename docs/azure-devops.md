# Azure DevOps

Lanterna Rubra reads the repositories of a project of Azure DevOps Services — `dev.azure.com`
— and, where you say so, opens pull requests there. It does this with two personal access
tokens that you make: one that reads, and one that writes, which only the role that opens
pull requests is given. In place of either token it can work as
[a service principal](#a-service-principal) of Microsoft Entra ID, which is nobody's account.

An installation may have connections at Azure DevOps and at GitHub at once. Everything else in
these guides — recipes, policies, exemptions, scores, fixes — is the same for both; what
differs is on this page.

- [The account](#the-account) · [The two tokens](#the-two-tokens) ·
  [The connection](#the-connection) · [Give them to the server](#give-them-to-the-server)
- [Letting it open pull requests](#letting-it-open-pull-requests) ·
  [A service principal](#a-service-principal) ·
  [What is different from GitHub](#what-is-different-from-github) ·
  [What a token reaches](#what-a-token-reaches)
- [The control repo at Azure DevOps](#the-control-repo-at-azure-devops) ·
  [From the command line](#from-the-command-line) · [The pace](#the-pace) ·
  [When a token runs out](#when-a-token-runs-out) · [What has been verified](#what-has-been-verified)

## The account

A personal access token is somebody's: what it does, it does as that account, and it reaches
what that account reaches. Make the tokens for **an account of the engine's own** — a service
account that no person works as — and not for yours:

- A pull request the engine opens is opened by that account, and its commits are that
  account's pushes.
- A pull request that is abandoned **by that account** is taken for the engine's own doing,
  not for a refusal. If a person works as it and abandons one, nothing cools down and the
  engine may propose the same fix again.
- What the tokens reach is bounded by what the account is a member of. Add it to the projects
  the installation reads, and to nothing else.

In each project it reads, the account needs to be able to read the repositories — the
*Readers* group is enough. To open pull requests it needs, on the repositories of the project,
*Contribute*, *Create branch* and *Contribute to pull requests* — the *Contributors* group has
all three. The server asks the service whether it has them, and a connection that lacks one
is read-only and names it.

## The two tokens

Signed in as that account: **User settings → Personal access tokens → New Token**, twice. Choose
the organization, an expiry you will remember (see
[When a token runs out](#when-a-token-runs-out)), and **Custom defined** scopes.

| Token | Scopes | Given to |
|---|---|---|
| The one that reads | **Code: Read** · **Project and Team: Read** | The scheduler, as `LR_AZURE_DEVOPS_TOKEN`. Workers are handed it for the job they do. |
| The one that writes | **Code: Read & write** · **Project and Team: Read** | The remediator alone, as `LR_AZURE_DEVOPS_WRITE_TOKEN`. |

*Code* reads the repositories, their branches and files, the branch policies and the pull
requests, and with *write* pushes branches and opens pull requests. *Project and Team* reads
the project and its teams and their members, for recipes that ask who is in the organization.

> These are the scopes the service documents for what the server asks of it. The server has
> been run against the service with tokens broader than these, not with tokens this narrow: if
> a request is refused with them, the run says which, and the token needs the scope that
> request names. See [What has been verified](#what-has-been-verified).

One token for both is possible — give the same value twice — and gives up what the second
token is for: that the credential that can write is in one process and nowhere else.

## The connection

In `lanterna-rubra.yml` of the control repo:

```yaml
connections:
  - id: payments
    provider: azure-devops
    organization: contoso            # as in https://dev.azure.com/contoso
    project: Payments Platform       # one project; its name, as the service shows it
```

A connection is **an organization and one project of it**. For another project, write another
connection with another `id`; the tokens are the same for all of them, so the account has to
be a member of each. `apiUrl` and `allowWorkflows` are GitHub's and are refused here.

What follows from that:

- A repository's full name is `<project>/<repository>`: `Payments Platform/billing-api`.
  Names may hold spaces.
- A policy or an exemption names one as `azure-devops:Payments Platform/billing-api`, and a
  selector can pick a project or the provider by attribute:

  ```yaml
  selector:
    attributes:
      provider: azure-devops
      project: Payments Platform
  ```

- A repository that is disabled at the service, or has no commit, is listed and left out of
  the scope, with that reason, as an archived or empty one is on GitHub.

## Give them to the server

| Variable | Role | |
|---|---|---|
| `LR_AZURE_DEVOPS_TOKEN` | `all`, `scheduler` | The token that reads. A `remediator` may be given it as well, and reads with it what it does not write. |
| `LR_AZURE_DEVOPS_WRITE_TOKEN` | `all`, `remediator` | The token that writes. Optional: without it every connection there is read-only. |

Either may be given as a file instead, `LR_AZURE_DEVOPS_TOKEN_FILE` and
`LR_AZURE_DEVOPS_WRITE_TOKEN_FILE`, as every secret may. A `worker` or an `api` that is given
either refuses to start, and so does a `scheduler` that is given the one that writes: a
credential in a process that has no use for it is a mistake worth stopping for.

- **Docker Compose.** Both are lines of `.env`; `compose.roles.yml` hands the first to the
  scheduler and the second to the remediator. The Compose files ask for a GitHub App as well:
  for an installation with Azure DevOps alone, take the `LR_GITHUB_*` lines and the
  `github_private_key` secret out of your copy.
- **Kubernetes manifests.** Two more keys in the Secret, `azure-devops-token` and
  `azure-devops-write-token`; the scheduler reads the first and the remediator the second.
- **The Helm chart.** The same two keys, and `azureDevOps.enabled: true` — with
  `azureDevOps.write: true` for the second. With `azureDevOps.enabled`, `github.appId` is no
  longer required.

A remediator needs credentials that write at one provider at least: a GitHub App, or this
token.

## Letting it open pull requests

As on GitHub, three things have to hold, and until they do nothing is written
([Fixes](fixes.md)):

1. The remediator holds the token that writes, and its account may contribute, create
   branches and contribute to pull requests in the project.
2. The connection says `mode: read-write`.
3. A remediator is running.

`GET /api/v1/remediation`, and the Fixes page, say for each connection whether it is written
to and, if not, why: not declared, no token that writes (with the variable's name), a scope
the token lacks, or a permission the account lacks.

## A service principal

Where the organization is connected to a directory of Microsoft Entra ID, the engine can work
as an application of that directory instead of as an account with tokens. Nobody signs in as
it, nothing of it is a person's, and the tokens it is given by the directory last about an
hour: the server asks for one when it needs one and again before it runs out.

> This is built and tested against a stand-in for the directory and the service. It has not
> been run against Microsoft Entra ID itself: see [What has been verified](#what-has-been-verified).

1. **In Microsoft Entra ID**: *App registrations → New registration*. A name, a single
   tenant, no redirect address. Note the **Directory (tenant) ID** and the **Application
   (client) ID**. Under *Certificates & secrets*, make a **client secret**, or upload a
   **certificate**. It needs no API permission there: what it may do is decided in Azure
   DevOps.
2. **In Azure DevOps**: *Organization settings → Users → Add users*, and look the application
   up by its name. Give it access level *Basic* and add it to the projects the installation
   reads — as *Readers* for the one that reads, as *Contributors* for the one that writes.
   What [The account](#the-account) says of permissions holds for it as it is.
3. **Give it to the server**, in place of the token it replaces:

| Variable | |
|---|---|
| `LR_AZURE_DEVOPS_TENANT_ID` | The directory's id. |
| `LR_AZURE_DEVOPS_CLIENT_ID` | The application's id. |
| `LR_AZURE_DEVOPS_CLIENT_SECRET` | Its client secret. Or as a file, `LR_AZURE_DEVOPS_CLIENT_SECRET_FILE`. |
| `LR_AZURE_DEVOPS_CERTIFICATE_FILE` | In place of a secret: a file that holds the certificate and its private key, both in PEM, the key an RSA key without a passphrase. |

The same four after `LR_AZURE_DEVOPS_WRITE_` are the principal that writes, which only the
remediator is given. Two applications, one that reads and one that writes, keep what the two
tokens keep: that what can write is in one process. One kind of credential at a time: a
token and a principal for the same purpose are refused at start-up, and so is a principal
with both a secret and a certificate, or with neither. A token for reading and a principal
for writing, or the other way, is allowed.

In the Helm chart: `azureDevOps.principal.tenantId` and `.clientId` — with
`azureDevOps.principal.certificate: true` for a certificate — and the Secret holds
`azure-devops-client-secret` or `azure-devops-certificate` in place of `azure-devops-token`;
`azureDevOps.writePrincipal` and `azure-devops-write-client-secret` or
`azure-devops-write-certificate` for the one that writes. In Compose, the six variables are
lines of `.env`. For a directory of another cloud than the public one, name its sign-in
address in `LR_AZURE_DEVOPS_LOGIN_URL` (`azureDevOps.loginUrl`).

A worker is then handed the principal's token for the job — one that the service refuses
within the hour — and not a credential that lasts a year. It still reaches every repository
the principal does. The secret and the certificate run out too, on the day you chose when
making them: from then the directory gives no token, and runs fail saying so.

## What is different from GitHub

The service is not GitHub, and the engine does not pretend it is. A setting the service has
no counterpart for is **absent** — never `false` — and a recipe that has nothing to read
there is `not_applicable`, with that reason.

| | At Azure DevOps |
|---|---|
| Protection of the default branch | Read from **branch policies**. A policy counts when it is enabled, blocks, and applies to the default branch — by name, by a prefix, as "the default branch", or to the whole project. With one, the branch is protected and needs a pull request. |
| Required approvals | The *minimum number of reviewers* policy. |
| Required checks | *Build validation* and *status check* policies. |
| Merge methods | The *merge strategy* policy; all allowed without one. |
| A description, topics, languages, custom properties | None: a repository there has none. |
| The time of the last push | Not reported. |
| An archived repository | None: the service has no archive. A disabled repository is left out as an archived one is. |
| Code owners | No CODEOWNERS file. Reviewers by path are a branch policy, and are in the settings' `raw`. |
| A pull request template | Read from `.azuredevops/`, `.vsts/`, `docs/` and the root — not from `.github/`. |
| A pipeline | Recipes read files: a pipeline defined in the service and not in the repository is not seen. |
| A file in LFS | Read as its pointer. |

And of fixes:

| | At Azure DevOps |
|---|---|
| The commit | A push by the tokens' account. It is not signed. |
| The text of a pull request | The service takes 4,000 characters. What the fix is and the engine's footer are always whole; what does not fit is posted as a comment with it. |
| Labels | `lanterna-rubra` and the recipe's category are put on: a label there exists by being put on. |
| A fix that adds an executable file | Refused, with that reason: a push through the service's API cannot make a file executable. A fix that edits one leaves it executable. |
| A pipeline's file | Changed as any other file. There is nothing like `allowWorkflows`. |
| A branch deleted under an open pull request | The service leaves the pull request open. The engine takes the deleted branch for the refusal it is, says so in the pull request and closes it. |
| Closed by whom | Abandoned by another account: declined, and nothing is proposed there for a while. Abandoned by the tokens' account: the engine's own doing. |

The recipes of the [community library](https://github.com/lanterna-rubra/recipes) say in its
index which of them are for which provider.

## What a token reaches

On GitHub a worker is handed a token made for its job: one repository, read, for an hour.
Azure DevOps has no such token. There, **a worker is handed the token that reads**, as it is,
for the job, and holds it in memory until the job ends.

| In the hands of | GitHub | Azure DevOps, with tokens | Azure DevOps, with service principals |
|---|---|---|---|
| A worker, during a job | One repository, read, for at most an hour | Every repository the token that reads reaches, for as long as the token lives | Every repository the principal that reads reaches, for at most an hour |
| The remediator | One repository for each delivery | Every repository the token that writes reaches | Every repository the principal that writes reaches; and its secret or certificate |
| The recipe process | Nothing | Nothing | Nothing |

What a recipe runs with is the same at both: nothing. The difference is in what a worker's
own process gives away if it is taken over, and what bounds it is how the token is made — the
least scopes, a short life, and an account that is in the projects the installation reads and
in no other. A service principal bounds it in time as well: what a worker holds is good for an
hour, and the secret that makes more of them never leaves the scheduler.

## The control repo at Azure DevOps

`LR_CONTROL_REPO` may be a repository there:

```sh
LR_CONTROL_REPO=https://dev.azure.com/contoso/Platform/_git/lr-control
```

It is read with the token that reads, so that token's account has to reach it. A URL at
GitHub is read with the GitHub App: which credentials a URL needs is read from its host.

## From the command line

`lr run --repo` and `lr fix --repo` take the same kind of URL:

```sh
AZURE_DEVOPS_EXT_PAT=… lr run --repo https://dev.azure.com/contoso/Payments%20Platform/_git/billing-api
```

The token comes from `AZURE_DEVOPS_EXT_PAT` — the variable Azure's own command line reads — or
from `LR_AZURE_DEVOPS_TOKEN`, never from the command line itself.

## The pace

The service counts its limit in units of its own and shows nothing of it until a caller comes
near. The server paces itself in requests: fetching a repository takes three, and
`pacePerMinute` of the connection, in `lanterna-rubra.yml` — `600` when it is not written, two
hundred repositories a minute — says how many a minute the connection may spend on that. Whatever is set, what the service says is
kept: a delay it asks for is waited out, and when it says nothing remains, the connection
pauses until it says otherwise and the run goes on with the others. Lower the number if runs
are told to wait; raise it if they are held back by the pace and never by the service.

## When a token runs out

A personal access token lasts a year at most. From the day one runs out the service refuses
it: runs fail at the inventory and say the token was not accepted, and nothing stored is
lost. Make a new one, give it to the server, and restart the roles that hold it. Nothing in
the server reminds you: put the date where you will see it.

## What has been verified

Against the service itself, in a project kept for tests
([the record](validations/azure-devops.md)): complete runs through the server; the settings of
repositories whose policies were made to differ; the content of a commit against a checkout
of it; and fixes as pull requests — opened, updated in place, merged, abandoned, their branch
deleted under them, closed by the engine.

Not verified there: a pull request abandoned by another account than the engine's; tokens
with the least scopes above; the service over its limit; and a project of thousands of
repositories. A service principal is shown against a stand-in for Microsoft Entra ID and
never against the directory itself: that it is given a token, and that the service takes that
token for the application's, is not verified. Azure DevOps Server and managed identities are
not supported.
