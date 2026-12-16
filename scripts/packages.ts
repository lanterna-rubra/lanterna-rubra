/**
 * The packages that are published to the npm registry, in an order in which each comes after
 * the packages it depends on.
 *
 * - core, declarative, sdk: what a control repo installs.
 * - standard-catalog, provider-github, cli: what `lr` needs when it is installed from npm.
 *
 * `store` and `server` are not npm packages (`"private": true`): the server is distributed as
 * an executable and as a container image, with both compiled in.
 */
export const PUBLISHED = ["core", "declarative", "sdk", "standard-catalog", "provider-github", "cli"] as const;
