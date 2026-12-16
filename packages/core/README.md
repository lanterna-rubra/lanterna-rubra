# @lanterna-rubra/core

The Lanterna Rubra engine: the recipe model, catalog loading and validation, evaluation of a
repository, change sets and fix verification.

Recipe authors do not depend on this package directly; they use
[`@lanterna-rubra/sdk`](../sdk). The `@lanterna-rubra/core/model` entry point is the small,
state-free part that is bundled into every recipe.
