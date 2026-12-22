# The GitHub App

Lanterna Rubra reads an organization through a GitHub App that you create and own. Nothing is
shared with anyone else: the App exists only in your organization, and its key stays on your
server.

## Create it

In the organization: **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field | Value |
|---|---|
| GitHub App name | Anything; for example `Lanterna Rubra (your-organization)`. |
| Homepage URL | Anything; for example the URL of your control repo. |
| Webhook | **Uncheck "Active".** This version does not use webhooks. |
| Where can this GitHub App be installed? | **Only on this account.** |

Permissions — all of them **read-only**, and no others. (To let the server open pull
requests later, two of them are raised: see [Fixes](fixes.md#from-a-read-only-installation-to-the-first-pull-request).)

| Scope | Permission | What it is used for |
|---|---|---|
| Repository | **Metadata** | The list of repositories and their settings. |
| Repository | **Contents** | Downloading the files of each repository's default branch. |
| Repository | **Administration** | Branch protection of the default branch. |
| Organization | **Members** | Members and teams, for recipes that check ownership. |
| Organization | **Custom properties** | Repository attributes. |

Create the App. On its page:

1. Note the **App ID**.
2. Under **Private keys**, choose **Generate a private key**. A `.pem` file is downloaded. This
   is the only copy; store it like a password.

## Install it

On the App's page: **Install App**, choose the organization, and **All repositories** — or
select repositories, if only some are to be evaluated. The control repo must be among them.

Repositories the App is not installed on do not exist as far as Lanterna Rubra is concerned.

## Several organizations

One App can serve several organizations, and personal accounts too. Create it with **Where can
this GitHub App be installed?** set to **Any account**, install it on each of them, and name
each as a connection in `lanterna-rubra.yml`:

```yaml
connections:
  - id: platform
    provider: github
    organization: first-organization
  - id: research
    provider: github
    organization: second-organization
```

- The App ID and the private key are the same for all of them. **Leave
  `LR_GITHUB_INSTALLATION_ID` unset**: the server finds each organization's installation by
  its name, and with the setting it would use one installation for everything.
- GitHub's limits are counted per installation, and so are the server's: each connection has
  its own hourly budget and its own pace.
- An App that can be installed on any account is public: anyone can find it and install it on
  their own account. That gives them nothing of yours, and the server reads only the
  connections it is told about. Once it is installed elsewhere, GitHub does not let it be made
  private again until those installations are removed.
- A personal account is named under `organization` like any other. It has no teams and no
  custom properties, and its owner is its only member.

## Give it to the server

| Setting | Value |
|---|---|
| `LR_GITHUB_APP_ID` | The App ID. |
| `LR_GITHUB_PRIVATE_KEY_FILE` | The path of the `.pem` file. With Docker Compose, set `LR_GITHUB_PRIVATE_KEY_PATH` in `.env` and the file is mounted for you. |
| `LR_GITHUB_INSTALLATION_ID` | Optional. Without it, the server looks up the installation of each organization named in `lanterna-rubra.yml`. |

The key may also be given directly in `LR_GITHUB_PRIVATE_KEY`; line breaks written as `\n` are
understood.

## What the server does with it

- The **scheduler** holds the key. It lists repositories and reads their settings, the members
  and the teams.
- For each repository to evaluate, the scheduler creates an installation token that can read
  **that repository only**, valid for an hour, and hands it to the worker that holds the job.
  Workers never see the key.
- Recipe code never sees a token at all: the worker downloads the files, and the recipe runs in
  a separate process without credentials.
- Tokens and keys are never written to the database or the logs.

## GitHub Enterprise Server

Set `apiUrl` on the connection in `lanterna-rubra.yml`:

```yaml
connections:
  - id: main
    provider: github
    organization: your-organization
    apiUrl: https://github.example.com/api/v3
```

## Signing in with it

The same App can sign people in to the server's pages. That takes a callback URL and a client
secret on the App, and no permission: see [Signing in](sign-in.md).

## Without an App

For a trial, a token works in place of the App: set `LR_GITHUB_TOKEN` (or `LR_GITHUB_TOKEN_FILE`)
instead of the App's ID and key. The server then uses that one token for everything, and every
worker job receives it. Use a fine-grained token with the same read-only permissions, and move
to an App before the installation matters.

With Docker Compose, in `.env`: `LR_GITHUB_TOKEN`, with `LR_GITHUB_APP_ID` and
`LR_GITHUB_PRIVATE_KEY_PATH` both left empty — the second too, since it names a file to
mount and there is none. A token never writes, so with `compose.roles.yml` the remediator
has nothing to start with: leave it out, with `--scale remediator=0`.

## What has been verified

A complete run with an App created by these steps — the five permissions above and no others,
installed on an organization and on a personal account — read everything the recipes of the
community library's `settings` and `ownership` packages need, branch protection and rulesets
included, and GitHub refused nothing
([measurements](validations/v6-inventory-cost.md#what-a-github-app-showed)).

## Letting it open pull requests

Reading needs nothing more than the five permissions above. For [fixes](fixes.md), raise
**Contents** to *Read and write* and add **Pull requests: Read and write** — and **Workflows:
Read and write** only if fixes are to change workflow files. An organization owner approves
the change for each organization. The server finds out what was granted within a minute and
shows it: `lr server remediation`.

Whatever the App may do, the tokens the server hands to its workers can only read: it asks
GitHub for read permissions by name. A token that can write is minted for one repository, by
the `remediator`, for one delivery ([measured](validations/v12-writing-to-github.md)).

## Changing permissions later

When a later version needs another permission, GitHub asks an organization owner to approve it;
until then the App keeps working with what it has.
