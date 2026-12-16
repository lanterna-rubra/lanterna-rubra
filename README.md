# Lanterna Rubra

Repository hygiene as code. An organization writes its standards as small, tested **recipes** —
a check, and optionally a fix — and Lanterna Rubra runs them across every repository it owns,
scores the results, tracks them over time and proposes fixes as pull requests.

> **Status: milestone M0.** What exists today is the authoring experience: the recipe SDK, the
> declarative (YAML) format, the `lr` command line and the first standard recipes, all running
> against local checkouts. The server — nightly scans of GitHub and Azure DevOps, scoring, the
> web UI, fix pull requests — is designed in [docs/SPEC.md](docs/SPEC.md) and not built yet.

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

- **[Getting started](docs/getting-started.md)** — from nothing to your own recipe running
  against a repository on your machine.
- **[Reference](docs/reference.md)** — recipes, the context API, the declarative format, test
  helpers, the command line and its JSON output.
- **[Example control repo](examples/control-repo)** — a small, complete set of recipes.
- **[Specification and architecture](docs/SPEC.md)** — the whole product, including what is not
  built yet. [M0 tasks and status](docs/m0-tasks.md).

## Repository layout

| Path | What it is |
|---|---|
| `packages/core` | The engine: recipe model, catalog loading, evaluation, change sets and fix verification. |
| `packages/declarative` | The YAML recipe format and its compiler. |
| `packages/sdk` | What recipe authors import: `defineRecipe`, parsers, test helpers. |
| `packages/standard-catalog` | The recipes that ship with the product. |
| `packages/cli` | `lr`. |
| `examples/control-repo` | An example of an organization's control repo. |
| `docs/validations` | Outcomes of the technical spikes the design depends on. |

## Development

Requires [Bun](https://bun.sh) 1.4 or later.

```bash
bun install
bun run check       # type-check, lint, tests
bun run build:cli   # dist/lr-<os>-<arch>
bun run e2e         # the authoring loop with the compiled executable and packed packages
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Lanterna Rubra is intended to be open source. The license has not been chosen yet
(Apache-2.0 is the working assumption, see SPEC §11.2), and until a `LICENSE` file is added no
license is granted.
