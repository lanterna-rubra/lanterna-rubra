/**
 * The dependency direction between packages (M0 task A1, extended in M1), checked from the source:
 *
 *   cli → sdk → declarative → core
 *   cli → provider-github, provider-azure-devops → core
 *   server → store → core,  server → provider-github, provider-azure-devops, declarative
 *
 * `standard-catalog` holds the recipes that tests and trials run with. Tests and scripts may
 * import it; nothing the product is built from does.
 *
 * A package may import the packages to its right, by name. Nothing is imported by relative path
 * across a package boundary, and what recipes bundle (`core/src/model`) imports nothing at all
 * outside itself. Neither the engine nor the store knows a provider; the server names each
 * provider in one file of its own, and keeps its source in folders by subject with a direction
 * between them.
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
  "provider-github": ["core"],
  "provider-azure-devops": ["core"],
  store: ["core"],
  cli: ["core", "declarative", "sdk", "standard-catalog", "provider-github", "provider-azure-devops"],
  server: ["core", "declarative", "standard-catalog", "provider-github", "provider-azure-devops", "store", "ui"],
  // The web UI knows the server only by its API.
  ui: [],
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

test("nothing the product is built from imports the recipes its tests run with", () => {
  const violations: string[] = [];
  for (const name of Object.keys(ALLOWED).filter((each) => each !== "standard-catalog")) {
    const root = join(PACKAGES, name, "src");
    for (const file of sources(root).filter((each) => !each.endsWith(".test.ts"))) {
      if (imports(join(root, file)).some((specifier) => specifier.startsWith("@lanterna-rubra/standard-catalog")))
        violations.push(`${name}/src/${file}`);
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

test("the server names a provider in one place only", () => {
  const src = join(PACKAGES, "server/src");
  const users = sources(src).filter((file) =>
    imports(join(src, file)).some((specifier) => specifier.startsWith("@lanterna-rubra/provider-")),
  );
  // A module for each provider, and nothing else: `wiring.ts` chooses between them.
  expect(users).toEqual(["wiring-azure-devops.ts", "wiring-github.ts"]);
});

test("inside the server, a folder imports the folders below it and never the ones above", () => {
  // The server's source by subject. `telemetry` — what measures and traces — knows none of
  // the others, and all of them may use it. `catalog` knows none of the rest; a run and the
  // remediator build on it; evaluation — the worker and the recipe process — and the API are
  // on top, and do not know each other. What starts the process, at the root, wires them.
  const MAY: Record<string, string[]> = {
    telemetry: [],
    catalog: ["telemetry"],
    remediation: ["telemetry", "catalog"],
    run: ["telemetry", "catalog", "remediation"],
    evaluation: ["telemetry", "catalog", "remediation", "run"],
    api: ["telemetry", "catalog", "remediation", "run"],
  };
  // What every folder may use of the root: types of the wiring, the logger, the version.
  const SHARED = ["deps.ts", "log.ts", "version.ts"];
  const src = join(PACKAGES, "server/src");
  const violations: string[] = [];
  const folders = new Set<string>();
  for (const file of sources(src)) {
    const folder = file.includes("/") ? (file.split("/")[0] as string) : undefined;
    if (folder === undefined) continue;
    folders.add(folder);
    for (const specifier of imports(join(src, file))) {
      if (!specifier.startsWith(".")) continue;
      const target = relative(src, resolve(dirname(join(src, file)), specifier)).replaceAll("\\", "/");
      const into = target.includes("/") ? (target.split("/")[0] as string) : undefined;
      if (into === folder) continue;
      if (into === undefined ? !SHARED.includes(target) : !(MAY[folder] ?? []).includes(into)) violations.push(`${file} imports ${target}`);
    }
  }
  expect(violations).toEqual([]);
  // A new folder is given its place here before anything is put in it.
  expect([...folders].sort()).toEqual(Object.keys(MAY).sort());
});

test("nothing that ships depends on the test database", () => {
  // `embedded-postgres` is a development dependency: only test helpers and tests may reach it.
  const offenders: string[] = [];
  for (const name of Object.keys(ALLOWED)) {
    const src = join(PACKAGES, name, "src");
    for (const file of sources(src)) {
      if (file === "testing.ts") continue;
      for (const specifier of imports(join(src, file))) {
        if (specifier === "embedded-postgres" || specifier.endsWith("/testing") || specifier.endsWith("/testing.ts"))
          offenders.push(`${name}/src/${file} imports ${specifier}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});

test("what is published to npm can be installed from npm: it is complete, and depends on nothing private", () => {
  // Read, not imported: the list belongs to the release scripts, which are not a package.
  const list = /PUBLISHED = (\[[^\]]+\])/.exec(readFileSync(resolve(PACKAGES, "../scripts/packages.ts"), "utf8"));
  const published = JSON.parse(list?.[1] ?? "[]") as string[];
  const manifest = (name: string) =>
    JSON.parse(readFileSync(join(PACKAGES, name, "package.json"), "utf8")) as {
      private?: boolean;
      repository?: { url?: string };
      dependencies?: Record<string, string>;
    };
  // Every package is either on the list or private: nothing is published by accident, and
  // nothing on the list is held back. The server, its store and its web UI are not npm packages,
  // and neither are the recipes the tests run with.
  const open = Object.keys(ALLOWED).filter((name) => manifest(name).private !== true);
  expect([...published].sort()).toEqual(open.sort());
  expect(
    Object.keys(ALLOWED)
      .filter((name) => !open.includes(name))
      .sort(),
  ).toEqual(["server", "standard-catalog", "store", "ui"]);

  for (const [index, name] of published.entries()) {
    const pkg = manifest(name);
    // npm's trusted publishing compares this with the repository the workflow runs in.
    expect([name, pkg.repository?.url]).toEqual([name, "git+https://github.com/lanterna-rubra/lanterna-rubra.git"]);
    // Each of our own packages it depends on is published too, earlier in the order.
    for (const dependency of Object.keys(pkg.dependencies ?? {}).filter((entry) => entry.startsWith("@lanterna-rubra/"))) {
      const position = published.indexOf(dependency.slice("@lanterna-rubra/".length));
      expect([name, dependency, position >= 0 && position < index]).toEqual([name, dependency, true]);
    }
  }
});
