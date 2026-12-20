# Contributing

Thank you for looking. Lanterna Rubra is at an early stage; the most useful contributions right
now are recipes for the [community library](https://github.com/lanterna-rubra/recipes), bug reports with a failing fixture, and feedback on
the authoring experience.

Participation is covered by the [code of conduct](CODE_OF_CONDUCT.md). Contributions are
accepted under the project's [MIT license](LICENSE).

## Setting up

You need [Bun](https://bun.sh) 1.5 or later and Git.

```bash
bun install
bun run check          # everything CI checks: types, lint, formatting, tests
```

| Command | What it does |
|---|---|
| `bun run typecheck` | Strict TypeScript over every package, script and example, by Bun's own checker (`bun check`). |
| `bun run lint` | Bun's own linter (`bun lint`); a warning fails it. Its rules are in `bunfig.toml`. |
| `bun run format` | Format with Bun's own formatter (`bun fmt`); `bun run format:check` only reports. Settings are in `bunfig.toml`. |
| `bun test` | All tests, including the documentation samples and the example control repo. The server's tests start a private PostgreSQL; nothing needs to be installed. `bun test --parallel`, which is what `check` and CI run, takes less than half the time. They also give a test that names no time limit of its own thirty seconds instead of Bun's five (`--timeout 30000`): several tests start programs, and on a busy machine five are not always enough. |
| `bun run build:cli [--all]` | Compile `lr` into one file in `dist/`, for this machine or for every platform CI tests. |
| `bun run build:server [--all]` | Compile `lanterna-rubra` the same way, for this machine or for both Linux targets. |
| `bun run scale` | A whole installation against a generated estate, with measurements. |
| `bun run pack`, `bun run publish:npm` | Pack the published packages, and publish them. See [Releasing](#releasing). |
| `bun run e2e [--offline]` | The authoring loop end to end, with the compiled `lr` and packed packages. |
| `bun packages/cli/src/bin.ts <args>` | Run `lr` from source. |

## How the code is organized

| Path | What it is |
|---|---|
| `packages/core` | The engine: recipe model, catalog loading, evaluation, change sets and fix verification. |
| `packages/declarative` | The YAML recipe format and its compiler. |
| `packages/sdk` | What recipe authors import: `defineRecipe`, parsers, test helpers. |
| `packages/standard-catalog` | Recipes that the tests, the scale trials and the examples run with. Private: no part of the product, and not published. |
| `packages/cli` | `lr`. |
| `packages/provider-github` | The GitHub provider, and a stand-in for the GitHub API that the tests run against. |
| `packages/store` | The PostgreSQL schema and everything that reads or writes it. |
| `packages/server` | `lanterna-rubra`: scheduler, workers, sandbox, remediator, REST API. Its source is in folders by subject — `catalog`, `run`, `evaluation`, `remediation`, `api` — and what starts the process is at the root. |
| `packages/ui` | The web UI, compiled into the server. |
| `deploy/compose` | Docker Compose deployments. |
| `deploy/kubernetes` | The deployment by roles as Kubernetes manifests. |
| `deploy/helm` | The same as a Helm chart. `scripts/chart.test.ts` renders it and reads what each role is given. |
| `examples/control-repo` | An example of an organization's control repo. |
| `docs/validations` | Outcomes of the technical spikes the design depends on. |

Dependencies point one way:

```
cli ──▶ sdk ──▶ declarative ──▶ core
```

- `core` depends on no other package here. Its `model` entry point (`@lanterna-rubra/core/model`)
  is the part that ends up inside every recipe bundle, so it stays small: no engine code, no
  module-level state, no `instanceof` on values that cross the recipe boundary.
- Packages import each other by name, never by relative path.
- Nothing the product is built from imports `standard-catalog`: `lr` and the server have no
  recipes of their own. Tests and scripts may.
- The engine has no code specific to declarative recipes: a YAML recipe compiles to the same
  object `defineRecipe` returns, and `packages/standard-catalog/test/parity.test.ts` holds that
  line.

## Making a change

- Keep the change focused, and add a test that fails without it.
- A change to recipe-facing behavior — the SDK, the declarative format, `lr` output — needs the
  matching change in `docs/reference.md`. Code samples in the docs are executed by the test
  suite (`packages/cli/test/docs.test.ts`); a `ts` or `yaml` block must carry a `title="path"`
  or be a `yaml check` / `yaml fix` fragment.
- After changing the declarative schema, regenerate the published JSON Schema:
  `bun run --cwd packages/declarative scripts/generate-schema.ts`.
- Error messages are part of the product. Say what is wrong, where, and what to do about it.
- `bun run check` must pass.

## Releasing

A release is a tag. Pushing `v1.2.3` runs the release workflow, which checks everything,
builds the container image and the Helm chart, and stages the packages on npm — provided
every published package's `version` is `1.2.3`. Staged is not public: an owner of the
packages then approves each of them, which npm asks a second factor for.

Before anything is released, the workflow writes a bill of materials of the server
(`bun run sbom`, from the lockfile) and attests every file, and then the image and the chart:
a signed statement of the workflow and the commit they were built from. A release whose
attestation fails is not made.

A release carries no executable. The server is released as its image and `lr` as its npm
package; the two `build:` commands above give either as one file to whoever wants it, and CI
builds and starts both on every change.

What a build is made from is named exactly: the base images of the `Dockerfile` by digest
beside their tag, and every action of the workflows by commit, with its version in a comment.
Dependabot proposes the newer ones each week (`.github/dependabot.yml`). When it moves Bun in
the `Dockerfile`, move it in both workflows in the same pull request: a test fails until the
three agree. To move one by hand, change both — the digest of an image is
`docker buildx imagetools inspect <image>:<tag> --format '{{.Manifest.Digest}}'`, and the commit
of an action is the one its release tag points at.

```bash
npm stage list                  # what is waiting, each with its stage id
npm stage approve <stage-id>    # makes it public; in the order below, dependencies first
```

Five packages are published, in the order of `scripts/packages.ts`: `core`, `declarative` and
`sdk`, which a control repo installs, and `provider-github` and `cli`, which `lr` needs when it
is installed from npm. `server` and `store` are not npm packages (`"private": true`): the
server is distributed as a container image. `standard-catalog` is private too. A
package is never published from its own directory: its dependencies on its siblings are
written `workspace:*`, and only packing turns them into versions.

```bash
bun run pack                    # the tarballs, in dist/packages
bun run publish:npm --dry-run   # what would be published
bun run publish:npm             # publish; versions already on the registry are skipped
bun run publish:npm --stage     # stage instead, as the workflow does
```

The workflow stages without a token, through npm's
[trusted publishing](https://docs.npmjs.com/trusted-publishers). npm can be told to trust a
workflow only for a package that already exists, so **a package's first version is published
by hand**, by someone who owns the `@lanterna-rubra` scope and has two-factor authentication:

```bash
npm login
bun run pack && bun run publish:npm
```

and then, once for each of the six packages:

```bash
npm trust github @lanterna-rubra/core --file release.yml --repo lanterna-rubra/lanterna-rubra --allow-stage-publish
```

The workflow is trusted to stage and not to publish, so that nothing becomes public without a
person. After that, and for every later version, the tag and the approvals are all it takes.

The Helm chart is released with the rest: packaged at the version of the release, attached to
it, and pushed to `ghcr.io/lanterna-rubra/charts/lanterna-rubra` after the image. `Chart.yaml`
carries the same version as the packages, and a test holds it to that. A package in the
registry is private when it is first pushed: **after the first release with a chart**, make
the package `charts/lanterna-rubra` public in the organization's packages, once.
A package that is added to the list later needs the same two steps once.

A version cannot be staged twice. When the packages of a release did not reach the registry,
or were rejected there (`npm stage reject <stage-id>`), run the workflow by hand with the
release's tag: it stages the tarballs that are attached to that release, after checking them
against its checksums.

```bash
gh workflow run release.yml -f tag=v1.2.3
```

## Contributing a recipe

Recipes are not part of this repository. One that most organizations would want belongs in the
[community library](https://github.com/lanterna-rubra/recipes), whose own contributing guide
says what it needs; one that is particular to an organization belongs in its control repo.

## Reporting a problem

A report is most useful with: the recipe (or the `lr` command), a minimal repository state that
shows the problem — ideally as a `testRecipe` case — what you expected, and the output of
`lr --version`.

Please do not report security problems in public issues. [SECURITY.md](SECURITY.md) says how
to report one privately, and what is in scope.
