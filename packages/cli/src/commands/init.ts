import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { PACKAGE_NAME } from "@lanterna-rubra/core";

import { EXIT, type Io, painter, UsageError } from "../io.ts";
import {
  CHANGELOG_TEMPLATE,
  configFile,
  GITIGNORE,
  type LocalSdk,
  packageJson,
  packageSubject,
  packageTemplate,
  policyFile,
  readme,
  recipeFiles,
  recipePackageJson,
  recipePackageReadme,
  STARTER_PACKAGES,
  tsconfigJson,
} from "../scaffold.ts";
import { CONFIG_FILE } from "../workspace.ts";

export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await Bun.write(target, text);
  }
}

/** Packed SDK tarballs in a directory (`bun run pack`), for trying a build that is not on the registry. */
function localSdk(dir: string): LocalSdk {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`--sdk: not a directory: ${dir}`);
  const entries = readdirSync(dir);
  const tarball = (name: string): string => {
    const file = entries
      .filter((entry) => new RegExp(`^lanterna-rubra-${name}-\\d.*\\.tgz$`).test(entry))
      .sort()
      .at(-1);
    if (!file)
      throw new UsageError(
        `--sdk: no lanterna-rubra-${name}-*.tgz in ${dir}. Create the tarballs with \`bun run pack\` in the Lanterna Rubra repository.`,
      );
    return `file:${join(dir, file)}`;
  };
  return {
    "@lanterna-rubra/sdk": tarball("sdk"),
    "@lanterna-rubra/core": tarball("core"),
    "@lanterna-rubra/declarative": tarball("declarative"),
  };
}

export async function initCommand(
  flags: { force?: boolean; sdk?: string; package?: boolean; name?: string },
  positionals: string[],
  io: Io,
): Promise<number> {
  if (positionals.length > 1) throw new UsageError("lr init takes at most one directory");
  const root = resolve(io.cwd, positionals[0] ?? ".");

  if (existsSync(root)) {
    if (!statSync(root).isDirectory()) throw new UsageError(`${root} exists and is not a directory`);
    // A fresh `git init` is still an empty directory for this purpose.
    const existing = readdirSync(root).filter((entry) => entry !== ".git");
    if (existing.length > 0 && !flags.force) {
      throw new UsageError(
        `${root} is not empty (${existing.slice(0, 3).join(", ")}${existing.length > 3 ? ", …" : ""}). ` +
          "Choose an empty directory, or pass --force to write into this one (existing files with the same names are overwritten).",
      );
    }
  }

  const name =
    basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9-_.]+/g, "-") || "control-repo";
  const sdk = flags.sdk !== undefined ? localSdk(resolve(io.cwd, flags.sdk)) : undefined;
  if (flags.name !== undefined && !flags.package) throw new UsageError("--name names a package of recipes: use it with --package");
  if (flags.package) return initPackage(root, flags.name ?? name, sdk, positionals[0], io);
  const files: Record<string, string> = {
    [CONFIG_FILE]: configFile(),
    "package.json": packageJson(name, sdk),
    "tsconfig.json": tsconfigJson(),
    ".gitignore": GITIGNORE,
    "README.md": readme(name),
    "templates/changelog.md.hbs": CHANGELOG_TEMPLATE,
    // One worked example, so that `lr test` and `lr validate` have something to show.
    ...recipeFiles({ id: "changelog-exists", example: true }, "yaml"),
    // A package's recipe applies only where a policy names it, so the first policy names those
    // a new control repo starts with; the example starts where every new recipe should.
    "policies/baseline.yml": policyFile({
      name: "baseline",
      priority: 0,
      description: "What every repository is held to.",
      entries: [
        ...Object.values(STARTER_PACKAGES).flatMap(({ recipes }) => recipes.map((id) => ({ id, enforcement: "enforced" }))),
        { id: "changelog-exists", enforcement: "advisory" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    }),
  };
  await writeFiles(root, files);

  const c = painter(io.color);
  io.out(`${c.green("Created a control repo")} in ${root}`);
  io.out("");
  for (const path of Object.keys(files).sort()) io.out(c.dim(`  ${path}`));
  io.out("");
  io.out("Next:");
  if (root !== resolve(io.cwd)) io.out(`  cd ${positionals[0]}`);
  io.out("  bun install             # installs the recipe SDK and the packages of recipes");
  io.out("  lr test                 # runs the example recipe's tests");
  io.out("  lr recipe new <id>      # scaffolds your first recipe");
  io.out("  lr run --repo <path>    # evaluates a checkout against policies/baseline.yml");
  return EXIT.ok;
}

/** `lr init --package`: a package of recipes that others install and name in their control repo. */
async function initPackage(root: string, name: string, sdk: LocalSdk | undefined, directory: string | undefined, io: Io): Promise<number> {
  if (!PACKAGE_NAME.test(name)) {
    throw new UsageError(
      `${JSON.stringify(name)} is not a name a package can be published under. Give one with --name, for example --name @your-scope/recipes-node`,
    );
  }
  // What the package is about begins every id and template in it: they share their names with
  // every other package a control repo names.
  const subject = packageSubject(name);
  const example = subject === "" ? "changelog-exists" : `${subject}-changelog-exists`;
  const template = packageTemplate(name);
  const files: Record<string, string> = {
    "package.json": recipePackageJson(name, sdk),
    "tsconfig.json": tsconfigJson(),
    ".gitignore": GITIGNORE,
    "README.md": recipePackageReadme(name, example),
    [`templates/${template}`]: CHANGELOG_TEMPLATE,
    ...recipeFiles({ id: example, example: true, template }, "yaml"),
  };
  await writeFiles(root, files);

  const c = painter(io.color);
  io.out(`${c.green("Created a package of recipes")} ${c.bold(name)} in ${root}`);
  io.out("");
  for (const path of Object.keys(files).sort()) io.out(c.dim(`  ${path}`));
  io.out("");
  io.out("Next:");
  if (root !== resolve(io.cwd)) io.out(`  cd ${directory}`);
  io.out("  bun install             # installs the recipe SDK");
  io.out("  lr test                 # runs the example recipe's tests");
  io.out("  lr validate             # checks the recipes and the package");
  io.out("  lr recipe new <id>      # scaffolds a recipe; begin its id with what the package is about");
  return EXIT.ok;
}
