/**
 * End-to-end check of the authoring loop (M0 exit condition X1), the way a user meets it:
 * the compiled `lr` executable and the packed packages, in directories outside this repository.
 *
 *   bun run scripts/e2e.ts             # builds lr for this machine first
 *   bun run scripts/e2e.ts --offline   # additionally runs every lr command with networking disabled (X8)
 *   bun run scripts/e2e.ts --lr <path> # use an executable that is already built
 *
 * Installing the control repo's dependencies is the one step that may use the network — and
 * it does: the packages of recipes a new control repo starts with come from the registry, as
 * they do for whoever runs `lr init`. That they exist there, at the versions `lr init` names,
 * with the recipes its first policy names, and that they accept this version of the recipe SDK,
 * is part of what this checks.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { hostTarget, outputPath } from "./build-cli.ts";
import { PUBLISHED } from "./packages.ts";

const repoRoot = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const offline = args.includes("--offline");
const keep = args.includes("--keep");
const lrArg = args.indexOf("--lr");

function sh(cmd: string[], cwd: string, env: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(cmd, { cwd, env: { ...process.env, NO_COLOR: "1", ...env }, stdout: "pipe", stderr: "pipe" });
  // No exit code means the program was ended by a signal: a failure like any other.
  return { code: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function must(cmd: string[], cwd: string): string {
  const result = sh(cmd, cwd);
  if (result.code !== 0) throw new Error(`${cmd.join(" ")} (in ${cwd}) exited with ${result.code}\n${result.stdout}${result.stderr}`);
  return result.stdout + result.stderr;
}

/** Prefix that runs a command with networking disabled, or undefined when this platform has none. */
function noNetwork(): string[] | undefined {
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec"))
    return ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)"];
  if (process.platform === "linux" && Bun.which("unshare")) return ["unshare", "--map-root-user", "--net"];
  return undefined;
}

let lrPath: string;
if (lrArg !== -1 && args[lrArg + 1]) {
  lrPath = resolve(args[lrArg + 1] as string);
} else {
  console.log("Building lr …");
  must([process.execPath, "run", join(repoRoot, "scripts/build-cli.ts")], repoRoot);
  lrPath = outputPath(hostTarget());
}
const prefix = offline ? noNetwork() : [];
if (prefix === undefined) throw new Error("--offline: no way to disable networking on this platform (needs sandbox-exec or unshare)");
if (offline) {
  const probe = sh([...prefix, process.execPath, "-e", 'await fetch("https://example.com")'], repoRoot);
  if (probe.code === 0) throw new Error("--offline: the network is still reachable inside the sandbox");
}

let step = 0;
function lr(cwd: string, lrArgs: string[], expect: { code?: number; out?: Array<string | RegExp> } = {}): string {
  const result = sh([...(prefix as string[]), lrPath, ...lrArgs], cwd);
  const output = result.stdout + result.stderr;
  const label = `lr ${lrArgs.join(" ")}`;
  if (result.code !== (expect.code ?? 0))
    throw new Error(`${label}: expected exit code ${expect.code ?? 0}, got ${result.code}\n${output}`);
  for (const wanted of expect.out ?? []) {
    const found = typeof wanted === "string" ? output.includes(wanted) : wanted.test(output);
    if (!found) throw new Error(`${label}: output does not contain ${String(wanted)}\n${output}`);
  }
  console.log(`  ${String(++step).padStart(2)}. ${label}  → ${result.code}`);
  return output;
}

const work = realpathSync(mkdtempSync(join(tmpdir(), "lr-e2e-")));
try {
  // 1. Pack the packages as they would be published.
  console.log("Packing packages …");
  const tarballs: Record<string, string> = {};
  const packDir = join(work, "packages");
  mkdirSync(packDir);
  for (const name of PUBLISHED) {
    must([process.execPath, "pm", "pack", "--destination", packDir], join(repoRoot, "packages", name));
    const file = readdirSync(packDir).find((entry) => entry.startsWith(`lanterna-rubra-${name}-`) && entry.endsWith(".tgz"));
    if (!file) throw new Error(`bun pm pack produced no tarball for ${name}`);
    tarballs[`@lanterna-rubra/${name}`] = `file:${join(packDir, file)}`;
  }

  /** Point a control repo at the packed SDK instead of the registry, and install. */
  const install = (root: string) => {
    const file = join(root, "package.json");
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    pkg.devDependencies["@lanterna-rubra/sdk"] = tarballs["@lanterna-rubra/sdk"];
    pkg.overrides = {
      "@lanterna-rubra/core": tarballs["@lanterna-rubra/core"],
      "@lanterna-rubra/declarative": tarballs["@lanterna-rubra/declarative"],
    };
    writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
    must([process.execPath, "install", "--ignore-scripts"], root);
    const installed = join(root, "node_modules", "@lanterna-rubra", "sdk");
    if (realpathSync(installed).startsWith(repoRoot))
      throw new Error(`${installed} resolves into the workspace; the test must use the packed package`);
    if (lstatSync(join(installed, "package.json")).isFile() === false) throw new Error("the SDK was not installed");
  };

  // 2. A new control repo, from nothing.
  console.log(`\nA new control repo (${lrPath}${offline ? ", networking disabled" : ""})`);
  lr(work, ["--version"], { out: [/^\d+\.\d+\.\d+/] });
  // The documented way to use a build that is not on the registry: lr init --sdk <tarballs>.
  lr(work, ["init", "control", "--sdk", packDir], { out: ["Created a control repo"] });
  const control = join(work, "control");
  must([process.execPath, "install", "--ignore-scripts"], control);
  if (realpathSync(join(control, "node_modules", "@lanterna-rubra", "sdk")).startsWith(repoRoot))
    throw new Error("the SDK resolves into the workspace");
  lr(control, ["recipe", "new", "e2e-code"], { out: ["Created recipe e2e-code (TypeScript)"] });
  lr(control, ["recipe", "new", "e2e-yaml", "--yaml"], { out: ["Created recipe e2e-yaml (declarative)"] });
  lr(control, ["test"], { out: ["6 pass", "0 fail"] });
  lr(control, ["test", "e2e-code"], { out: ["2 pass", "Ran 2 tests across 1 file"] });
  lr(control, ["validate"], { out: ["Valid. 3 recipes in"] });

  // A checkout to evaluate: a copy of a fixture, so that --apply has something to write to.
  const checkout = join(work, "checkout");
  cpSync(join(control, "recipes/e2e-code/fixtures/failing"), checkout, { recursive: true });
  lr(control, ["run", "--repo", checkout], {
    code: 1,
    // The new recipes joined the baseline policy as advisory; those of the packages the
    // control repo started with are enforced.
    out: [
      /FAIL\s+e2e-code.*\(advisory\)/,
      /FAIL\s+e2e-yaml.*\(advisory\)/,
      /pass\s+docs\.docs-readme-exists/,
      /skipped\s+settings\.settings-default-branch-protected/,
      /Score: \d/,
    ],
  });
  const first = lr(control, ["run", "--repo", checkout, "--format", "json"], { code: 1, out: ['"schemaVersion": 2'] });
  const second = lr(control, ["run", "--repo", checkout, "--format", "json"], { code: 1 });
  const timeless = (text: string) => text.replace(/"durationMs": [\d.]+/g, '"durationMs": 0');
  if (timeless(first) !== timeless(second)) throw new Error("two consecutive runs produced different JSON");

  lr(control, ["fix", "--repo", checkout, "--recipe", "e2e-code", "--dry-run"], {
    out: ["+++ b/CHANGELOG.md", "Dry run — nothing was written"],
  });
  if (existsSync(join(checkout, "CHANGELOG.md"))) throw new Error("--dry-run wrote a file");
  lr(control, ["fix", "--repo", checkout, "--recipe", "e2e-code", "--apply"], { out: ["Applied to"] });
  lr(control, ["run", "--repo", checkout, "--recipe", "e2e-code", "--recipe", "e2e-yaml"], { out: ["2 passed, 0 failed"] });

  // 3. A package of recipes, from nothing — and then packed as it would be published, installed
  // in the control repo above from that tarball, and named there.
  console.log("\nA package of recipes");
  lr(work, ["init", "pack", "--package", "--name", "@e2e/recipes-node", "--sdk", packDir], { out: ["Created a package of recipes"] });
  const pack = join(work, "pack");
  must([process.execPath, "install", "--ignore-scripts"], pack);
  if (realpathSync(join(pack, "node_modules", "@lanterna-rubra", "sdk")).startsWith(repoRoot))
    throw new Error("the SDK resolves into the workspace");
  // Its recipes have the ids the control repo's own have, on purpose: in a package an id says
  // nothing of the package, and in a catalog the package's namespace keeps the two apart.
  lr(pack, ["recipe", "new", "e2e-code"], { out: ["Created recipe e2e-code (TypeScript)", "part of the package"] });
  lr(pack, ["test"], { out: ["4 pass", "0 fail"] });
  lr(pack, ["validate"], { out: ["Valid. 2 recipes in the package @e2e/recipes-node@0.1.0 (in a catalog: node.<id>)."] });
  const bare = join(work, "bare");
  cpSync(join(pack, "recipes/e2e-code/fixtures/failing"), bare, { recursive: true });
  lr(pack, ["run", "--repo", bare], { code: 1, out: [/FAIL\s+changelog-exists/, /FAIL\s+e2e-code/, "package of recipes"] });
  lr(pack, ["fix", "--repo", bare, "--recipe", "e2e-code", "--dry-run"], { out: ["+++ b/CHANGELOG.md"] });

  must([process.execPath, "pm", "pack", "--destination", work], pack);
  const packed = readdirSync(work).find((entry) => entry.endsWith(".tgz"));
  if (!packed) throw new Error("bun pm pack produced no tarball for the package of recipes");
  const controlPackage = JSON.parse(readFileSync(join(control, "package.json"), "utf8"));
  controlPackage.dependencies = { ...controlPackage.dependencies, "@e2e/recipes-node": `file:${join(work, packed)}` };
  writeFileSync(join(control, "package.json"), `${JSON.stringify(controlPackage, null, 2)}\n`);
  // Beside the packages the control repo started with.
  const configuration = readFileSync(join(control, "lanterna-rubra.yml"), "utf8");
  const listHead = "catalog:\n  packages:\n";
  if (!configuration.includes(listHead)) throw new Error("lr init wrote no catalog.packages to add a package to");
  writeFileSync(join(control, "lanterna-rubra.yml"), configuration.replace(listHead, `${listHead}    - "@e2e/recipes-node"\n`));
  must([process.execPath, "install", "--ignore-scripts"], control);
  // The package as installed is what was published: its recipes and templates, and no tests' leftovers.
  const installedPack = join(control, "node_modules", "@e2e", "recipes-node");
  for (const wanted of ["recipes/e2e-code/recipe.ts", "recipes/changelog-exists/recipe.yml", "templates/node-changelog.md.hbs"]) {
    if (!existsSync(join(installedPack, wanted))) throw new Error(`the installed package has no ${wanted}`);
  }
  if (existsSync(join(installedPack, "node_modules", "@lanterna-rubra")))
    throw new Error("the package brought a recipe SDK of its own; it must use the control repo's");
  lr(control, ["validate"], { out: ["Valid. 3 recipes in", "@e2e/recipes-node@0.1.0", "@lanterna-rubra/recipes-docs@"] });
  // Installed is not applied: the policy of the control repo names none of the package's recipes.
  const quiet = lr(control, ["run", "--repo", bare], { code: 1 });
  if (quiet.includes("node.e2e-code")) throw new Error("a recipe of a package was applied without a policy naming it");
  // A policy names a package's recipe by its namespace and its id.
  lr(control, ["policy", "new", "node", "--recipe", "node.e2e-code", "--recipe", "node.changelog-exists"], { out: ["node"] });
  lr(control, ["run", "--repo", bare], {
    code: 1,
    out: [/FAIL\s+node\.e2e-code.*\(advisory\)/, /FAIL\s+node\.changelog-exists.*\(advisory\)/, /FAIL\s+e2e-code\s/],
  });
  lr(control, ["fix", "--repo", bare, "--recipe", "node.e2e-code", "--dry-run"], { out: ["+++ b/CHANGELOG.md", "+# Changelog"] });

  // Part of a package: what the control repo leaves out is not in its catalog, and a policy that names it is refused.
  const whole = readFileSync(join(control, "lanterna-rubra.yml"), "utf8");
  writeFileSync(
    join(control, "lanterna-rubra.yml"),
    whole.replace('    - "@e2e/recipes-node"\n', '    - name: "@e2e/recipes-node"\n      exclude: [changelog-exists]\n'),
  );
  lr(control, ["validate"], { code: 1, out: ['names recipe "node.changelog-exists", which is not in the catalog'] });
  writeFileSync(join(control, "lanterna-rubra.yml"), whole);
  lr(control, ["validate"], { out: ["Valid."] });

  // 4. The example control repo from this repository, installed the same way.
  console.log("\nexamples/control-repo");
  const example = join(work, "example");
  cpSync(join(repoRoot, "examples/control-repo"), example, {
    recursive: true,
    filter: (source) => !/node_modules|\.lanterna-rubra/.test(source.slice(repoRoot.length)),
  });
  install(example);
  lr(example, ["validate"], { out: ["Valid. 4 recipes in"] });
  lr(example, ["test"], { out: ["0 fail"] });
  lr(
    example,
    ["run", "--repo", join(example, "recipes/dockerfile-pins-base-image/fixtures/unpinned"), "--recipe", "dockerfile-pins-base-image"],
    {
      code: 1,
      out: ["Dockerfile:7  nginx:latest is not pinned to a version"],
    },
  );
  lr(
    example,
    ["fix", "--repo", join(example, "recipes/package-json-declares-license/fixtures/missing"), "--recipe", "package-json-declares-license"],
    {
      out: ['+    "license": "UNLICENSED"'],
    },
  );

  // 5. Every package installs from its tarball and imports cleanly (task A5).
  console.log("\nPacked packages in a scratch project");
  const scratch = join(work, "scratch");
  mkdirSync(scratch);
  writeFileSync(
    join(scratch, "package.json"),
    `${JSON.stringify({ name: "scratch", private: true, type: "module", dependencies: tarballs, overrides: tarballs }, null, 2)}\n`,
  );
  must([process.execPath, "install", "--ignore-scripts"], scratch);
  const imported = must(
    [
      process.execPath,
      "-e",
      'import { defineRecipe } from "@lanterna-rubra/sdk"; import { parseCodeowners } from "@lanterna-rubra/sdk/parsers"; import { evaluateRepository } from "@lanterna-rubra/core"; import { compileRecipe } from "@lanterna-rubra/declarative"; import { VERSION } from "@lanterna-rubra/cli"; import { GitHubProvider } from "@lanterna-rubra/provider-github"; console.log([typeof defineRecipe, typeof parseCodeowners, typeof evaluateRepository, typeof compileRecipe, VERSION, typeof GitHubProvider].join(" "));',
    ],
    scratch,
  );
  if (!/^function function function function \d+\.\d+\.\d+ function$/.test(imported.trim()))
    throw new Error(`unexpected import result: ${imported}`);
  const binVersion = must([process.execPath, join(scratch, "node_modules/.bin/lr"), "--version"], scratch);
  console.log(`  all ${PUBLISHED.length} packages import; node_modules/.bin/lr --version → ${binVersion.trim()}`);

  // 6. No control repo at all: lr has no recipes of its own, and says so.
  console.log("\nNo control repo");
  lr(checkout, ["run"], { code: 3, out: ["No recipes to evaluate with", "`lr init` creates a control repo."] });
  // The fix of a recipe that came from the registry, with the template its package brought.
  lr(control, ["fix", "--repo", checkout, "--recipe", "contents.contents-gitignore-exists"], { out: ["+++ b/.gitignore"] });

  console.log(`\nEnd-to-end: ${step} commands behaved as expected.`);
} finally {
  if (keep) console.log(`Kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
