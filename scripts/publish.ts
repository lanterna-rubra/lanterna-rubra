/**
 * Publish the tarballs of dist/packages/ (`bun run pack`) to the npm registry, dependencies
 * first. A version that is already on the registry is skipped, so a run that stopped half-way
 * can simply be repeated.
 *
 *   bun run publish:npm             # publish
 *   bun run publish:npm --stage     # stage: on the registry, and public once a person approves
 *   bun run publish:npm --dry-run   # say what would be published
 *
 * It calls the `npm` command, because that is the client npm's trusted publishing works with:
 * in the release workflow no token is involved, and on a developer's machine `npm login` is.
 * The release workflow stages (`npm stage publish`): nothing it does is public until an owner
 * of the packages approves each of them with a second factor — see CONTRIBUTING.md.
 *
 * When it runs for a release (LR_RELEASE_TAG=v1.2.3, or a tag in GITHUB_REF_NAME), every
 * package must have that version.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { PUBLISHED } from "./packages.ts";

const dryRun = process.argv.includes("--dry-run");
const stage = process.argv.includes("--stage");
const directory = resolve(import.meta.dir, "..", "dist", "packages");
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

if (!existsSync(directory)) fail("dist/packages does not exist. Run `bun run pack` first.");
const files = readdirSync(directory);
const release = process.env.LR_RELEASE_TAG || process.env.GITHUB_REF_NAME || "";
const tag = /^v\d/.test(release) ? release.slice(1) : undefined;

// Look at everything before publishing anything: a release is every published package or none.
const packages = PUBLISHED.map((name) => {
  const matches = files.filter((file) => new RegExp(`^lanterna-rubra-${name}-\\d.*\\.tgz$`).test(file));
  if (matches.length !== 1) fail(`Expected one tarball of ${name} in dist/packages, found ${matches.length}. Run \`bun run pack\`.`);
  const file = matches[0] as string;
  const version = file.slice(`lanterna-rubra-${name}-`.length, -".tgz".length);
  if (tag !== undefined && version !== tag) fail(`@lanterna-rubra/${name} is at ${version}, but the release is ${tag}.`);
  return { name: `@lanterna-rubra/${name}`, version, tarball: join(directory, file) };
});

const published = (name: string, version: string): boolean => {
  const result = Bun.spawnSync(["npm", "view", `${name}@${version}`, "version"], { stdout: "pipe", stderr: "pipe" });
  const output = result.stdout.toString().trim();
  if (result.exitCode === 0) return output === version;
  // Anything but "there is no such package or version" is a reason to stop, not to publish.
  if (/E404/.test(result.stderr.toString())) return false;
  return fail(`Could not ask the registry about ${name}@${version}:\n${result.stderr.toString()}`);
};

for (const { name, version, tarball } of packages) {
  if (published(name, version)) {
    console.log(`${name}@${version}  already on the registry`);
    continue;
  }
  if (dryRun) {
    console.log(`${name}@${version}  would be ${stage ? "staged" : "published"}`);
    continue;
  }
  console.log(`${name}@${version}  ${stage ? "staging" : "publishing"} …`);
  // A scoped package is private unless it says otherwise. The terminal is passed through so
  // that npm can ask for a one-time password.
  const result = Bun.spawnSync(["npm", ...(stage ? ["stage", "publish"] : ["publish"]), tarball, "--access", "public"], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0)
    fail(
      stage
        ? `Staging ${name}@${version} failed. Packages before it in the list are staged, and a version cannot be staged twice: ` +
            "approve them (`npm stage approve`) and run again, or reject them (`npm stage reject`) and start over."
        : `Publishing ${name}@${version} failed. Packages before it in the list are published; run again to continue.`,
    );
}
if (stage && !dryRun)
  console.log("\nStaged, not public. An owner approves each with `npm stage list` and `npm stage approve <stage-id>`, in the order above.");
