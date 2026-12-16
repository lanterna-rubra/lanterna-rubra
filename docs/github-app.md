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

Permissions — all of them **read-only**, and no others:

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

## Without an App

For a trial, a token works in place of the App: set `LR_GITHUB_TOKEN` (or `LR_GITHUB_TOKEN_FILE`)
instead of the App's ID and key. The server then uses that one token for everything, and every
worker job receives it. Use a fine-grained token with the same read-only permissions, and move
to an App before the installation matters.

## Changing permissions later

When a later version needs another permission, GitHub asks an organization owner to approve it;
until then the App keeps working with what it has.
