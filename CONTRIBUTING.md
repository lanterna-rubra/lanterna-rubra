# Contributing

Thank you for looking. Lanterna Rubra is at an early stage; the most useful contributions right
now are recipes for the standard catalog, bug reports with a failing fixture, and feedback on
the authoring experience.

Participation is covered by the [code of conduct](CODE_OF_CONDUCT.md). Contributions are
accepted under the project's [MIT license](LICENSE).

## Setting up

You need [Bun](https://bun.sh) 1.4 or later and Git.

```bash
bun install
bun run check          # everything CI checks: type-check, formatting, tests
```

| Command | What it does |
|---|---|
| `bun run typecheck` | Strict TypeScript over every package, script and example. |
| `bun run format` | Format with Bun's own formatter (`bun fmt`); `bun run format:check` only reports. Settings are in `bunfig.toml`. |
| `bun test` | All tests, including the documentation samples and the example control repo. The server's tests start a private PostgreSQL; nothing needs to be installed. |
| `bun run build:cli [--all]` | Compile `lr` for this machine, or for every release target. |
| `bun run build:server [--all]` | Compile `lanterna-rubra` for this machine, or for both Linux targets. |
| `bun run scale` | A whole installation against a generated estate, with measurements. |
| `bun run e2e [--offline]` | The authoring loop end to end, with the compiled `lr` and packed packages. |
| `bun packages/cli/src/bin.ts <args>` | Run `lr` from source. |

## How the code is organized

Dependencies point one way:

```
cli ──▶ standard-catalog ──▶ sdk ──▶ declarative ──▶ core
```

- `core` depends on no other package here. Its `model` entry point (`@lanterna-rubra/core/model`)
  is the part that ends up inside every recipe bundle, so it stays small: no engine code, no
  module-level state, no `instanceof` on values that cross the recipe boundary.
- Packages import each other by name, never by relative path.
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

## Contributing a standard recipe

See [docs/contributing-recipes.md](docs/contributing-recipes.md) for what a recipe needs to be
accepted into the standard catalog.

## Reporting a problem

A report is most useful with: the recipe (or the `lr` command), a minimal repository state that
shows the problem — ideally as a `testRecipe` case — what you expected, and the output of
`lr --version`.

Please do not report security problems in public issues. Use the repository's private
vulnerability reporting instead (the **Security** tab on GitHub).
