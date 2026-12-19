# Contributing a standard recipe

The standard catalog (`packages/standard-catalog`) is the set of recipes that ships inside `lr`
and the server. A recipe belongs there when most organizations would want it and none would
need to change its code — differences belong in parameters.

Organization-specific rules belong in that organization's control repo, not here.

## Checklist

**Scope**

- [ ] It checks one thing. Two rules are two recipes, linked with `dependsOn` if one needs the other.
- [ ] It is declarative (YAML) unless the rule needs logic. A reviewer should not have to read
      TypeScript to learn that a file must exist.
- [ ] It needs nothing but what it declares in `inputs` and `network`, and no secret: a recipe
      that ships with the product cannot count on one being set.

**Manifest**

- [ ] `id` is kebab-case and reads as a statement about the repository: `readme-exists`,
      `codeowners-members-valid`, `dockerfile-pins-base-image`. Subject first, then what is
      true of it. No organization names, no version numbers.
- [ ] `version` starts at `1.0.0` and follows semver: a change that can turn a passing
      repository into a failing one is a major version.
- [ ] `title` is one line stating what must be true, not what is wrong.
- [ ] `description` says why it matters, for someone who has never heard of the rule.
- [ ] `severity` and `category` are set. Existing categories: `documentation`, `ownership`,
      `security`, `legal`, `ci`, `contents`, `conventions`, `supply-chain`.

**Behavior**

- [ ] The failure message tells a repository owner what to do without reading the recipe's
      source, and evidence points at files and lines where it can.
- [ ] Repositories the rule is not about are excluded with `appliesTo`, so that they report
      `not_applicable` rather than a meaningless `pass`.
- [ ] Every parameter has a default, and the defaults are the common practice.
- [ ] Results are deterministic: no dependence on the wall clock (use `ctx.clock`), on iteration
      order, or on anything outside `ctx`.

**Tests**

- [ ] At least one passing and one failing case, and a `not_applicable` case when `appliesTo`
      is used. Boundary cases a reader would wonder about (the file in another supported
      location, a near-miss) are covered.
- [ ] If there is a fix: every failing case that the fix covers asserts `fix`, and the resulting
      content is asserted where its formatting matters.
- [ ] `bun run check` and `bun test` pass.

**A fix, if there is one**

- [ ] It changes the minimum: it preserves formatting, comments and ordering of what it does
      not need to touch.
- [ ] Its pull request title and body explain the change to someone who did not ask for it,
      and say what is left for a person to decide.
- [ ] It never guesses content that only the repository's owners know (a license, an owner).
      A recipe without a fix is better than a fix that is wrong.

## Where things go

```
packages/standard-catalog/
├── recipes/
│   ├── <id>.yml                    declarative recipes
│   ├── declarative-recipes.test.ts their tests
│   └── <id>/
│       ├── recipe.ts               code recipes
│       ├── recipe.test.ts
│       └── fixtures/
├── templates/                      templates used by fixes
└── src/index.ts                    the list of what ships — add the recipe here
```

A recipe that is not listed in `src/index.ts` is not embedded in the executable; the catalog
test (`src/catalog.test.ts`) pins the list.
