<p align="center"><img src="https://avatars.githubusercontent.com/u/369867622?s=200" width="120" alt=""></p>

# Lanterna Rubra

[![CI](https://github.com/lanterna-rubra/lanterna-rubra/actions/workflows/ci.yml/badge.svg)](https://github.com/lanterna-rubra/lanterna-rubra/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/lanterna-rubra/lanterna-rubra)](https://github.com/lanterna-rubra/lanterna-rubra/releases/latest)
[![npm](https://img.shields.io/npm/v/@lanterna-rubra/cli?label=npm)](https://www.npmjs.com/package/@lanterna-rubra/cli)
[![License](https://img.shields.io/github/license/lanterna-rubra/lanterna-rubra)](LICENSE)

**Define repository standards in Git. Check them across your GitHub organization. Open pull requests for fixes.**

Lanterna Rubra is a self-hosted, open-source platform for Standards as Code. Your team defines each engineering standard as a testable recipe in YAML or TypeScript, with an optional fix. You version and review recipes in Git, share them as packages, and use policies to decide which standards apply to which repositories. Before rolling out a change, you can preview its impact across your GitHub organization. Once it’s live, Lanterna Rubra tracks compliance over time and can open pull requests for fixes it has verified by running the check again.

[Write your first check](docs/getting-started.md) · [Explore the example](examples/control-repo) · [Deploy the server](docs/installation.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/overview-dark.png">
  <img src="docs/assets/overview-light.png" alt="Organization dashboard showing open findings, score history, and repositories grouped by grade.">
</picture>

## Quick start

You'll need [Bun](https://bun.sh) 1.5 or later and Git. The CLI creates a **control repository**
for your standards, complete with a sample check, tests, and a fix. You can run it without a server.

```sh
bun add --global @lanterna-rubra/cli@0.6
lr init acme-standards
cd acme-standards
bun install
lr test
lr validate
```

Run the checks against a local Git checkout. Replace the path with one of your repositories.

```sh
lr run --repo ~/code/my-service
```

If the repository has no `CHANGELOG.md`, look for `FAIL changelog-exists` in the output.
The sample check is advisory, so the finding won't lower the score.

## Anatomy of a recipe

A **recipe** checks one standard and can include a fix. Here's the `spec` section of
[the changelog recipe](examples/control-repo/recipes/changelog-exists/recipe.yml).

```yaml
spec:
  check:
    fileExists: CHANGELOG.md
  failureMessage: No CHANGELOG.md found at the repository root.
  fix:
    title: Add a changelog
    createFile:
      path: CHANGELOG.md
      template: changelog.md.hbs
```

The check looks for a file at the repository root. The fix creates it from a template.
The included test fixtures cover both a repository with a changelog and one without it.

Use YAML for file and configuration checks, or the [TypeScript SDK](https://www.npmjs.com/package/@lanterna-rubra/sdk)
for custom logic. You can also [share recipes as packages](docs/configuration.md).
Adding a package makes its recipes available. A policy determines where they run.

## Roll out a standard

Suppose you want every library your organization publishes to include a changelog.

1. **Choose the repositories.** In the control repository, write a policy that applies the
   changelog recipe to your libraries. Keep it advisory while teams review the findings.
2. **Preview the change.** Before merging, run a preview from your branch to see which
   repositories would newly fail and where the proposed fix would pass.
3. **Give teams time to adopt it.** Merge the policy and track findings on the dashboard.
   If a library needs an exemption, record the reason and an expiration date in Git.
4. **Make it count.** When teams are ready, change the policy so failures affect scores.
   Track progress by repository, group, or organization.

The server discovers repositories through your own GitHub App. After the first full run,
nightly checks re-evaluate only what changed. You can follow progress in the [web UI](docs/ui.md),
display a score badge in a repository, or query the [REST API](docs/api.md).

## Fixes go through pull requests

Lanterna Rubra is **read-only by default**. To let it open pull requests, grant the GitHub App
write access and enable remediation. You can request a single fix, let a policy open pull
requests during nightly runs, or use a campaign to roll out fixes at a controlled pace.

For each fix, Lanterna Rubra applies the change to a copy of the repository and reruns the
check. Only if the check passes does it open a pull request with a single verified commit.
It tracks the pull request until it is merged, declined, taken over by a person, or no longer needed.

- Lanterna Rubra never approves or merges pull requests, pushes to a default branch, or overwrites human commits.
- Limits cap automated pull requests per run, recipe, and repository. Repeated declines pause the recipe for review.
- Operators can pause all fixes across the installation. You can also pause them in the control repository.

See [Fixes and campaigns](docs/fixes.md) and [GitHub App permissions](docs/github-app.md).
Repositories at Azure DevOps are read and fixed the same way: see [Azure DevOps](docs/azure-devops.md).

## Self-hosting

Run the [server image](https://github.com/lanterna-rubra/lanterna-rubra/pkgs/container/lanterna-rubra)
with PostgreSQL. Follow the [Docker Compose guide](docs/installation.md) for your first run,
or deploy to Kubernetes with the [Helm chart](deploy/helm/lanterna-rubra) or
[manifests](deploy/kubernetes). Run the server in one container or split it into roles to
keep write credentials separate from the web UI and recipe workers.

- **Access.** Use [GitHub sign-in](docs/sign-in.md) for people and [API tokens](docs/api.md) for automation.
- **Recipe isolation.** Recipes run in separate processes with time and memory limits.
  Review the [isolation options](docs/operations.md#isolation-levels) before running third-party recipes.
- **Recipe secrets.** Recipes can declare secrets to query internal services. Give workers only
  read-only credentials you trust the entire catalog to use. See [secrets for recipes](docs/operations.md#secrets-for-recipes).
- **Release verification.** Check [checksums, signed attestations, and the server SBOM](docs/operations.md#checking-a-release)
  to verify the artifacts and inspect their dependencies. The npm packages include provenance.

## Documentation for v0.6

| Task | Guides |
| --- | --- |
| Write and test checks | [Recipe, SDK, and CLI reference](docs/reference.md) · [Example control repository](examples/control-repo) |
| Manage standards | [Policies, exemptions, and scoring](docs/policies.md) · [Configuration](docs/configuration.md) |
| Run the server | [Operations](docs/operations.md) · [Upgrading](docs/upgrading.md) |
| Review security | [Security model](docs/SPEC.md#12-security-model) · [Report a vulnerability](SECURITY.md) |
| Explore the design | [Specification](docs/SPEC.md) · [Technical validations](docs/validations/README.md) · [Roadmap](docs/ROADMAP.md) |

## Contributing

We welcome [new recipes for the community library](https://github.com/lanterna-rubra/recipes), bug reports
with a failing fixture, and feedback on writing and testing recipes.
See the [contributing guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
