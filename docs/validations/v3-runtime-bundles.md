# V3 — Loading recipe bundles at run time

**Status: passed (2026-12-16, Bun 1.4.5, macOS arm64).**

## Question

A compiled Bun executable embeds its modules at build time. Recipes are written after the
executable is built, by other people, against their own installed copy of the SDK. Can the
executable load and run them?

## What was tried

A spike executable, compiled with `bun build --compile`, that at run time:

1. calls `Bun.build` on a TypeScript file it has never seen, in a directory with its own
   `node_modules`;
2. writes the bundle to disk and `import()`s it;
3. `import()`s a `.ts` file from disk directly, without bundling;
4. is started with `BUN_BE_BUN=1` to see whether it can act as the Bun CLI.

## What was observed

- All four work. Bundling resolves imports from the *recipe's* `node_modules`, so the bundle
  contains the control repo's copy of the SDK, not the executable's.
- A recipe object created by one copy of the SDK is a plain frozen object when it reaches the
  engine. Nothing that depends on shared module state survives the boundary — which is why the
  SDK was written without singletons or `instanceof` (task B6): recipes are recognized by a
  brand property, errors by their `name`, and every loaded recipe is re-validated by the
  engine's own `defineRecipe`.

This is no longer only a spike: the end-to-end test (`scripts/e2e.ts`) installs the *packed* SDK
into a fresh control repo and has the *compiled* `lr` bundle, load, test, run and fix its
recipes.

## Decision

- Code recipes are always bundled and loaded from the bundle (`packages/core/src/catalog.ts`),
  in the CLI today and in the server from M1. The bundle's SHA-256 is the recipe's digest.
- Bundles are cached by digest under `.lanterna-rubra/cache/bundles/` in the control repo.

## Consequence worth knowing

Each bundle carries its own copy of what the recipe imports — including Zod when the recipe
declares parameters. Bundles are tens to a few hundred kilobytes. That is acceptable for
catalogs of hundreds of recipes; if it stops being so, the SDK can be marked external and
provided by the engine, at the price of coupling recipe and engine SDK versions.
