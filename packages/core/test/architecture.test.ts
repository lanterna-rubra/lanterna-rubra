/**
 * The dependency direction between packages (task A1), checked from the source:
 *
 *   cli → standard-catalog → sdk → declarative → core
 *
 * A package may import the packages to its right, by name. Nothing is imported by relative path
 * across a package boundary, and what recipes bundle (`core/src/model`) imports nothing at all
 * outside itself.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const PACKAGES = resolve(import.meta.dir, "../..");
const ALLOWED: Record<string, string[]> = {
  core: [],
  declarative: ["core"],
  sdk: ["core", "declarative"],
  "standard-catalog": ["core", "declarative", "sdk"],
  cli: ["core", "declarative", "sdk", "standard-catalog"],
};

function sources(dir: string): string[] {
  return [...new Bun.Glob("**/*.ts").scanSync({ cwd: dir })]
    .filter((file) => !file.includes("node_modules/") && !file.includes("fixtures/"))
    .sort();
}

/** Module specifiers of real import and re-export statements; mentions in comments do not count. */
function imports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const statements =
    /^[ \t]*(?:import|export)\b[^"';]*?\bfrom\s+["']([^"']+)["']|^[ \t]*import\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm;
  return [...text.matchAll(statements)].map((match) => (match[1] ?? match[2] ?? match[3]) as string);
}

test("packages only import the packages they are allowed to, and never by relative path", () => {
  const violations: string[] = [];
  for (const [name, allowed] of Object.entries(ALLOWED)) {
    const root = join(PACKAGES, name);
    const declared = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const dependencies = Object.keys({ ...declared.dependencies, ...declared.devDependencies });

    for (const file of sources(root)) {
      for (const specifier of imports(join(root, file))) {
        const internal = /^@lanterna-rubra\/([^/]+)/.exec(specifier)?.[1];
        if (internal !== undefined) {
          if (!allowed.includes(internal)) violations.push(`${name}/${file} imports @lanterna-rubra/${internal}`);
          else if (!dependencies.includes(`@lanterna-rubra/${internal}`))
            violations.push(`${name}/${file} imports @lanterna-rubra/${internal}, which ${name}/package.json does not declare`);
        } else if (specifier.startsWith(".")) {
          const target = relative(root, resolve(dirname(join(root, file)), specifier));
          if (target.startsWith("..")) violations.push(`${name}/${file} reaches outside its package: ${specifier}`);
        }
      }
    }
  }
  expect(violations).toEqual([]);
});

test("the recipe model, which every recipe bundles, depends on nothing outside itself", () => {
  const model = join(PACKAGES, "core/src/model");
  const outside = sources(model).flatMap((file) =>
    imports(join(model, file))
      .filter((specifier) => !specifier.startsWith("./"))
      .map((specifier) => `${file} imports ${specifier}`),
  );
  expect(outside).toEqual([]);
});

test("the SDK's entry point pulls in the model only — no engine code in recipe bundles", () => {
  const entry = imports(join(PACKAGES, "sdk/src/index.ts"));
  expect(entry.sort()).toEqual(["@lanterna-rubra/core/model", "@lanterna-rubra/core/model", "zod"]);
});
