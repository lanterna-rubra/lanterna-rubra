# Lanterna Rubra

[![CI](https://github.com/lanterna-rubra/lanterna-rubra/actions/workflows/ci.yml/badge.svg)](https://github.com/lanterna-rubra/lanterna-rubra/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/lanterna-rubra/lanterna-rubra)](https://github.com/lanterna-rubra/lanterna-rubra/releases/latest)
[![npm](https://img.shields.io/npm/v/@lanterna-rubra/cli?label=npm)](https://www.npmjs.com/package/@lanterna-rubra/cli)
[![License](https://img.shields.io/github/license/lanterna-rubra/lanterna-rubra)](LICENSE)

**Repository hygiene as code.** An organization writes its standards as small, tested
_recipes_ — a check and, where it makes sense, a fix — and Lanterna Rubra holds every
repository it owns to them. It evaluates the repositories every night, scores them, shows how
they change over time, and proposes fixes as pull requests.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="The overview page of the web UI: the score of an organization, its open findings, the score over time and its repositories by grade.">
</picture>

## What it does

- **Standards as recipes.** A recipe checks one thing: that a repository has a license, that
  its default branch is protected, that everyone in its CODEOWNERS file still works here.
  Simple recipes are a few lines of YAML; the rest are TypeScript against a small SDK. Recipes
  are tested against fixtures like any other code, and fourteen come with the product.
- **Every repository, every night.** The server reads a whole GitHub organization through a
  GitHub App that the organization owns. After the first run it evaluates again only what
  changed.
- **Policies and exemptions.** Policies say which recipes apply to which repositories, and
  whether a recipe counts yet or is only shown — which is how a new standard is rolled out
  without surprising anyone. An exemption excuses a repository for a stated reason, until a
  stated date.
- **Scores and history.** Every repository has a score and a grade, and so does every group
  and the organization. Findings are followed from the day they open to the day they are
  fixed, and the trend says whether things are getting better.
- **Fixes as pull requests.** Where a recipe knows the fix, a person asks for it and gets one
  pull request with one verified commit. The server follows it afterwards: merged, declined,
  taken over by a person, or no longer needed.
- **A web UI and an API.** Everything the server knows is on a page and behind a documented
  REST API. People sign in through GitHub; scripts use tokens; a repository can carry its
  score as a badge.
- **Yours to run.** Self-hosted and open source. The server is one executable and a
  PostgreSQL database, and what it learns about your repositories stays with you.

## How it works

1. **The control repo.** The organization keeps its recipes, policies and exemptions in a Git
   repository of its own. Changing a standard is a pull request there, reviewed like any other
   change.
2. **The nightly run.** The server reads the control repo, discovers the organization's
   repositories, and evaluates each of them against the recipes its policies apply — in a
   process of their own, because a recipe is code.
3. **The results.** Statuses become findings, scores and trends, kept in the database and
   shown in the web UI and through the API.
4. **The fixes.** For a failing recipe that knows its fix, the server makes the change on a
   copy, checks that the recipe passes with it, and only then offers it as a pull request.

## Built to be trusted with an organization

- **Read-only until told otherwise.** An installation writes nothing to any repository until
  it is given the permission and says that it will use it.
- **It never merges.** It does not approve, merge, push to a default branch, or overwrite a
  person's commits. What is merged is decided by people and by each repository's own rules.
- **A fix is never taken on trust.** Every change is applied to a copy and checked before
  anyone is shown it, and delivered as a commit that GitHub marks as verified.
- **Recipes run apart.** In a process of their own, without the server's credentials and held
  to limits of time and memory — and, where an installation asks for it, inside the operating
  system's sandbox, with no network and no file system.
- **One switch stops it.** Remediation can be paused for the whole installation, from the
  control repo or by an operator.
- **Releases can be checked.** Every release carries checksums, and the npm packages carry
  provenance that ties them to the commit they were built from.

More in [What it never does](docs/fixes.md#what-it-never-does) and
[The GitHub App](docs/github-app.md).

## Get it

| | For | Comes as |
|---|---|---|
| **`lr`, the command line** | People who write and test recipes, on their own machine. | The npm package [`@lanterna-rubra/cli`](https://www.npmjs.com/package/@lanterna-rubra/cli), which runs on [Bun](https://bun.sh), or a single executable for Linux, macOS and Windows from the [releases](https://github.com/lanterna-rubra/lanterna-rubra/releases/latest). |
| **The recipe SDK** | Recipes written in TypeScript, and their tests. | The npm package [`@lanterna-rubra/sdk`](https://www.npmjs.com/package/@lanterna-rubra/sdk). A new control repo already depends on it. |
| **The server** | Whoever runs Lanterna Rubra for an organization. | The container image [`ghcr.io/lanterna-rubra/lanterna-rubra`](https://github.com/lanterna-rubra/lanterna-rubra/pkgs/container/lanterna-rubra), or a Linux executable from the [releases](https://github.com/lanterna-rubra/lanterna-rubra/releases/latest). It needs PostgreSQL. |

Start with [Getting started](docs/getting-started.md) to write a first recipe, or with
[Installation](docs/installation.md) to bring up a server.

## Documentation

### Writing standards

| Guide | What it covers |
|---|---|
| [Getting started](docs/getting-started.md) | From nothing to a recipe of your own, tested and running against a repository on your machine. |
| [Reference](docs/reference.md) | Recipes, the declarative format, the SDK, the test helpers, and the `lr` command line. |
| [Policies, exemptions and scores](docs/policies.md) | Which recipes apply where, how a standard is rolled out, how a repository is excused, and what the score is. |
| [Example control repo](examples/control-repo) | A small, complete set of recipes and policies to read or to start from. |
| [Contributing a standard recipe](docs/contributing-recipes.md) | What a recipe needs to be accepted into the catalog that ships with the product. |

### Running the server

| Guide | What it covers |
|---|---|
| [Installation](docs/installation.md) | From nothing to a first completed run, with Docker Compose. |
| [The GitHub App](docs/github-app.md) | The App the server reads through, its permissions, and what it takes to let it open pull requests. |
| [Signing in](docs/sign-in.md) | Sign-in through GitHub, sessions, and API tokens for automation. |
| [Configuration](docs/configuration.md) | Every setting, in the environment and in the control repo. |
| [Operations](docs/operations.md) | How a running installation behaves, how to read what it tells you, and how to size it. |
| [Upgrading](docs/upgrading.md) | Moving an installation to a new version, and what that does to what is stored. |

### Using it

| Guide | What it covers |
|---|---|
| [The web UI](docs/ui.md) | Where to find which answer, how to read the charts, and the score badge. |
| [Fixes](docs/fixes.md) | From a read-only installation to a first pull request, what happens to it afterwards, and how to stop everything. |
| [The API](docs/api.md) | The REST API: what it answers, who may ask, and its OpenAPI document. |

### The project

| Document | What it covers |
|---|---|
| [Specification](docs/SPEC.md) | The contract: what the product does, its architecture, its data model and what it guarantees — as built. |
| [Roadmap](docs/ROADMAP.md) | What is planned, deferred or considered, and not built. |
| [Technical validations](docs/validations/README.md) | The questions that were answered by trying rather than by reasoning, and their outcomes. |
| [Contributing](CONTRIBUTING.md) | Setting up, how the code is organized, and how a release is made. |
| [Security policy](SECURITY.md) | How to report a vulnerability privately, what is in scope, and which versions are fixed. |

## Status

Version 0.2. Before 1.0, formats and the API can still change between versions;
[Upgrading](docs/upgrading.md) says what each change asks of an installation.

| | |
|---|---|
| Recipes in YAML and TypeScript, the SDK, `lr`, the standard catalog | Available |
| Nightly, incremental evaluation of a GitHub organization | Available |
| Policies, exemptions, scores, findings and trends | Available |
| Web UI, REST API, sign-in through GitHub | Available |
| Fixes as pull requests, asked for by a person | Available |
| Fixes opened by policy, campaigns across repositories, and trying a recipe on the whole estate before it counts | In the next release |
| Sign-in through OpenID Connect | Planned |
| Azure DevOps | Planned |

## Contributing

Recipes for the standard catalog, bug reports with a failing fixture, and feedback on the
authoring experience are the most useful contributions today. [CONTRIBUTING.md](CONTRIBUTING.md)
says how to set up and how the code is organized; participation is covered by the
[code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE).
