# Installation: from nothing to a first completed run

This guide brings up a Lanterna Rubra server with Docker Compose. When you are done, the server
has built your catalog, discovered your organization's repositories, evaluated all of them, and
serves the results through its API — and it will do so again every night.

You need:

- A machine with Docker and the Compose plugin.
- A GitHub organization, and the right to create a GitHub App in it.
- About half an hour.

The server only reads. It needs no write permission on any repository, and it opens no pull
request until you let it: [Fixes](fixes.md) says what that takes.

## 1. Create the control repo

The control repo holds your configuration and your recipes. Create it on your own machine with
the `lr` command line ([Getting started](getting-started.md) shows how to install it):

```bash
lr init lanterna-control
```

Open `lanterna-control/lanterna-rubra.yml` and name the organization to evaluate:

```yaml
apiVersion: lanterna-rubra/v1
kind: Config
connections:
  - id: main
    provider: github
    organization: your-organization
```

Check it, then push it to a repository **in that organization** — private is fine:

```bash
cd lanterna-control
bun install          # writes bun.lock; the server installs exactly what it lists
lr validate
git init -b main && git add . && git commit -m "Control repo"
git remote add origin https://github.com/your-organization/lanterna-control.git
git push -u origin main
```

Commit `bun.lock`. A control repo with a `package.json` and no lockfile is refused: every build
must install the same dependencies. A control repo that has only declarative (YAML) recipes
needs no `package.json` at all.

The server has no recipes of its own: it evaluates those of the control repo and of the
[packages of recipes](configuration.md#recipes-from-packages) it names. A control repo made by
`lr init` names four packages of the [community library](https://github.com/lanterna-rubra/recipes)
and applies their recipes in `policies/baseline.yml`, so there is something to evaluate from
the first run. The server installs them from the registry the lockfile points to.

## 2. Create the GitHub App

Follow [GitHub App](github-app.md). You come back with an **App ID** and a **private key file**.

For repositories at Azure DevOps — instead of GitHub's, or beside them — follow
[Azure DevOps](azure-devops.md): you come back with two tokens, and the connection names a
project.

## 3. Configure

Get the Compose files — they are in [`deploy/compose`](../deploy/compose) of this repository —
and, in that directory:

```bash
cp .env.example .env
```

Fill in `.env`:

| Variable | Value |
|---|---|
| `POSTGRES_PASSWORD` | A password for the database. Letters and digits only. |
| `LR_CONTROL_REPO` | The URL of the control repo, for example `https://github.com/your-organization/lanterna-control`. |
| `LR_GITHUB_APP_ID` | The App ID. |
| `LR_GITHUB_PRIVATE_KEY_PATH` | Where the private key file is. Default: `./github-app.pem`. |
| `LR_GITHUB_TOKEN` | Only [without an App](github-app.md#without-an-app), for a trial: a token in its place, with the two lines above left empty. |
| `LR_API_TOKENS` | At least one `name:token`, for example `me:` followed by the output of `openssl rand -hex 24`. |

The private key is mounted into the container as a file. The server runs as user `10001`, which
must be able to read it.

On a network that inspects TLS — where a browser shows your organization's own authority
behind `github.com` — the container needs that authority's certificates as well:
`LR_CA_CERTIFICATES_PATH`, the path of a PEM file. See
[a certificate authority of your own](operations.md#a-certificate-authority-of-your-own).

## 4. Start

```bash
docker compose up -d
docker compose logs -f server
```

The server migrates its database, then starts its first run without waiting for the schedule.
The log shows one line per stage:

```
{"level":"info","message":"server started", ...}
{"level":"info","message":"run started","run":1,"kind":"full", ...}
{"level":"info","message":"stage finished","stage":"catalog", ...}
{"level":"info","message":"stage finished","stage":"inventory", ...}
{"level":"info","message":"stage finished","stage":"plan", ...}
{"level":"info","message":"stage finished","stage":"evaluate", ...}
{"level":"info","message":"run completed","run":1, ...}
```

If the configuration is wrong the server says what is wrong and stops — every problem at once,
not one per attempt.

## 5. Look at the results

Open `http://127.0.0.1:8080/` in a browser and sign in with the token you put in
`LR_API_TOKENS` ([The web UI](ui.md)). To let people sign in with their GitHub accounts
instead, see [Signing in](sign-in.md).

From a terminal, with the same token:

```bash
export LR_SERVER_URL=http://127.0.0.1:8080
export LR_API_TOKEN=<the token>

lr server status
lr server results your-organization/some-repository
```

or directly over the API ([API guide](api.md)):

```bash
curl -s -H "Authorization: Bearer $LR_API_TOKEN" $LR_SERVER_URL/api/v1/status
```

`lr server status` shows the run, how many repositories were evaluated and how many failed to
be. From now on a run starts every night at 01:00 UTC and evaluates only what changed; change
the time in `lanterna-rubra.yml` ([Configuration](configuration.md)).

## What next

- **Write recipes.** Add them to the control repo and push; the next run builds the new catalog
  and evaluates what changed. [Getting started](getting-started.md), [Reference](reference.md).
- **Check one repository as the server sees it**, from your own machine and with your own token:
  `lr run --repo https://github.com/your-organization/some-repository`.
- **Run more workers, or run the roles separately:** [Operations](operations.md).
- **Let it open pull requests.** The installation is read-only and stays so until you say
  otherwise: [Fixes](fixes.md).

## When it does not work

| What you see | What it means |
|---|---|
| `the configuration is not valid`, followed by a list | A variable in `.env` is missing or malformed. The list names each one. |
| The run fails in stage `catalog` | The control repo could not be fetched or is not valid. The run's `error` is what `lr validate` would print; fix it in the control repo and push. The server tries again every five minutes until its first run completes. |
| The run fails with `the certificate of … is not trusted` | TLS is inspected on the way out, or the server asked has a certificate of your own authority. Set `LR_CA_CERTIFICATES_PATH`: see [a certificate authority of your own](operations.md#a-certificate-authority-of-your-own). |
| The run fails in stage `inventory`, with `401` or `403` | The App is not installed on the organization, lacks a permission, or the key does not belong to the App ID. See [GitHub App](github-app.md). At Azure DevOps: the token ran out, lacks a scope, or its account is not in the project. See [Azure DevOps](azure-devops.md). |
| `Isolation level "sandbox" is not available here` | See [isolation levels](operations.md#isolation-levels). |
| `lr server status` shows no workers | The process is not running, or cannot reach the database. `docker compose ps`. |
