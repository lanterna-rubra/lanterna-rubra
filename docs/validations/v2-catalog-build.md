# V2 — Catalog build inside the compiled executable

**Status: passed (2026-12-16, Bun 1.4.5, macOS arm64).** Works as designed; neither fallback in
§8.4 of the first specification is needed.

## Question

§8.4 of the first specification has the server build a catalog version by installing the control repo's dependencies
with lifecycle scripts disabled and bundling each recipe. The server ships as one compiled
executable. Can that executable do both, on a machine with no `bun` installed?

## What was tried

[`v2-catalog-build.sh`](v2-catalog-build.sh), which:

1. packs `@lanterna-rubra/{core,declarative,sdk}` and copies the compiled `lr` to a scratch directory;
2. from then on runs everything under `env -i PATH=/usr/bin:/bin HOME=<empty dir>` — no `bun` on
   `PATH`, no package cache;
3. creates a control repo (`lr init`, `lr recipe new`), pointing it at the packed SDK and adding
   `esbuild` as a dependency, because `esbuild` has a `postinstall` script with a visible effect;
4. installs with `BUN_BE_BUN=1 lr install --ignore-scripts` — the compiled executable acting as
   the Bun CLI;
5. bundles and loads the recipes with `lr validate`, and runs their tests with `lr test`.

## What was observed

| Step | Result |
|---|---|
| Install, cold cache, 18 packages | 1.1 s |
| Reinstall from the lockfile (`--frozen-lockfile`), warm cache | 0.03 s |
| Lifecycle scripts | Not run: `node_modules/esbuild/bin/esbuild` is still the JavaScript shim that `postinstall` would have replaced with a native binary |
| `Bun.build` of a TypeScript recipe inside the executable, then `import()` of the bundle | Works; `lr validate` for two recipes takes 0.05 s |
| `lr test` (the executable re-running itself as `bun test`) | Works |

## Decision

- The catalog builder runs inside the server executable. The image needs no separate Bun.
- Dependencies are installed by re-executing the server binary with `BUN_BE_BUN=1` and
  `install --ignore-scripts --frozen-lockfile`. The lockfile is required: a control repo without
  one fails the catalog build rather than resolving versions at build time.
- `lr test` uses the same mechanism, so `lr` is the only executable a recipe author's CI needs
  besides the one-time `bun install` (which `BUN_BE_BUN=1 lr install` can also do).

## Caveats

- `BUN_BE_BUN` is a documented but lightly advertised Bun feature. It is exercised by the
  end-to-end test (`lr test`) on every CI run, so a regression in a Bun upgrade is caught there.
- Measured on macOS arm64 only. The Linux executables are built by the same command; the CI
  smoke test covers `lr run` on Linux, and the end-to-end script covers the rest.
