# control-repo

The Lanterna Rubra control repo: the recipes this organization checks its repositories against.

```
lanterna-rubra.yml   marks the root of the control repo, and names the packages of recipes it uses
recipes/             one directory per recipe: recipe.yml or recipe.ts, its test, its fixtures
templates/           Handlebars templates used by fixes
package.json         the recipe SDK, and those packages
```

## Working on recipes

```bash
bun install                                   # once: installs the recipe SDK and the packages of recipes
lr recipe new my-recipe --yaml                # scaffold a recipe (omit --yaml for TypeScript)
lr test                                       # run every recipe's tests
lr validate                                   # check the whole catalog
lr run --repo ../some-checkout                # evaluate a repository on this machine
lr fix --repo ../some-checkout --recipe <id>  # show the fix a recipe proposes (add --apply to write it)
```

Run `lr validate` and `lr test` in this repository's CI: a broken recipe should never be merged.
