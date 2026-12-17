# Lanterna Rubra

Repository hygiene as code. An organization writes its standards as small, tested **recipes** —
a check, and optionally a fix — and Lanterna Rubra runs them across every repository it owns,
scores the results, tracks them over time and proposes fixes as pull requests.

> **Status: milestone M2, in progress.** What exists today: the authoring experience — the
> recipe SDK, the declarative (YAML) format, the `lr` command line, the first standard recipes —
> and a server that evaluates a GitHub organization every night, re-evaluating only what
> changed, and serves the results through a REST API. In the working tree, not yet released:
> policies, exemptions, scores, findings and trends, in `lr` and in the API; sign-in through
> GitHub; a web UI over all of it; and the first half of fixes — a person asks for the fix of
> a failing recipe and gets one verified pull request, which the server then follows. An
> installation writes nothing until it is told it may. Fixes opened by policy, campaigns,
> OpenID Connect sign-in and Azure DevOps are designed in [docs/SPEC.md](docs/SPEC.md) and not
> built yet.

## What it looks like

A recipe:

```yaml
apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: readme-exists
  version: 1.0.0
  title: Repository has a README
  severity: medium
spec:
  check:
    fileExists: README.md
  fix:
    createFile:
      path: README.md
      template: readme.md.hbs
```

Running the catalog against a checkout:

```
$ lr run --repo ~/code/billing-api
billing-api  /Users/you/code/billing-api  (main @ 4f2a91c)

  FAIL     codeowners-members-valid  Everyone in CODEOWNERS is a current member of the organization
           .github/CODEOWNERS names 1 owner not in the organization: @mallory
           .github/CODEOWNERS:1  @mallory is not in the organization
           fix available: lr fix --repo ~/code/billing-api --recipe codeowners-members-valid
  pass     readme-exists             Repository has a README
  ...
```

Recipes that need logic are written in TypeScript against a small SDK; both kinds are tested
with the same helper and run by the same engine. A fix is never trusted: the engine applies it
to a copy and re-runs the check before showing it to anyone.

## Start here

Writing recipes:

- **[Getting started](docs/getting-started.md)** — from nothing to your own recipe running
  against a repository on your machine.
- **[Reference](docs/reference.md)** — recipes, the context API, the declarative format, test
  helpers, the command line and its JSON output.
- **[Policies, exemptions and scores](docs/policies.md)** — which recipes apply to which
  repositories, how a standard is rolled out, how a repository is excused, what the score is.
- **[Example control repo](examples/control-repo)** — a small, complete set of recipes.

Running the server, which evaluates a whole GitHub organization every night:

- **[Installation](docs/installation.md)** — from nothing to a first completed run with Docker
  Compose. **[GitHub App](docs/github-app.md)** — the read-only App the server reads through.
- **[Signing in](docs/sign-in.md)** — through GitHub or with an API token; sessions; tokens
  for automation.
- **[The web UI](docs/ui.md)** — where to find which answer; the score badge.
- **[Fixes](docs/fixes.md)** — from a read-only installation to a first pull request; what
  the server does with a pull request afterwards; how to stop everything.
- **[Configuration](docs/configuration.md)** · **[Operations](docs/operations.md)** ·
  **[API](docs/api.md)** · **[Upgrading](docs/upgrading.md)**

The project:

- **[Specification and architecture](docs/SPEC.md)** — the whole product, including what is not
  built yet. [M0 tasks and status](docs/m0-tasks.md); [M1 tasks and status](docs/m1-tasks.md);
  [M2 tasks and status](docs/m2-tasks.md); [M3 tasks and status](docs/m3-tasks.md).

## Repository layout

| Path | What it is |
|---|---|
| `packages/core` | The engine: recipe model, catalog loading, evaluation, change sets and fix verification. |
| `packages/declarative` | The YAML recipe format and its compiler. |
| `packages/sdk` | What recipe authors import: `defineRecipe`, parsers, test helpers. |
| `packages/standard-catalog` | The recipes that ship with the product. |
| `packages/cli` | `lr`. |
| `packages/provider-github` | The GitHub provider, and a stand-in for the GitHub API that the tests run against. |
| `packages/store` | The PostgreSQL schema and everything that reads or writes it. |
| `packages/server` | `lanterna-rubra`: scheduler, workers, sandbox, REST API. |
| `deploy/compose` | Docker Compose deployments. |
| `examples/control-repo` | An example of an organization's control repo. |
| `docs/validations` | Outcomes of the technical spikes the design depends on. |

## Development

Requires [Bun](https://bun.sh) 1.4 or later.

```bash
bun install
bun run check          # type-check, formatting, tests
bun run build:cli      # dist/lr-<os>-<arch>
bun run build:server   # dist/lanterna-rubra-<os>-<arch>
bun run e2e            # the authoring loop with the compiled executable and packed packages
bun run scale          # a whole installation against a generated estate, with measurements
```

The server's tests start a private PostgreSQL from a development dependency; nothing needs to
be installed or running.

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE).
