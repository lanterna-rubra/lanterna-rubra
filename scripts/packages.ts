/**
 * The packages that are published to the npm registry, in an order in which each comes after
 * the packages it depends on.
 *
 * - core, declarative, sdk: what a control repo installs.
 * - provider-github, provider-azure-devops, cli: what `lr` needs when it is installed from npm.
 *
 * `store` and `server` are not npm packages (`"private": true`): the server is distributed as
 * a container image, with both compiled into its executable. `standard-catalog` is private
 * too: the recipes the engine's tests run with, and no part of what is installed.
 */
export const PUBLISHED = ["core", "declarative", "sdk", "provider-github", "provider-azure-devops", "cli"] as const;
