/**
 * Writes the bill of materials of what a release ships, in CycloneDX JSON:
 *
 *   dist/lanterna-rubra.cdx.json   the server executable, and with it the container image
 *   dist/lr.cdx.json               the `lr` executable
 *
 *   bun run sbom
 *
 * An executable is one compiled file, and a scanner that is pointed at it finds nothing inside.
 * What is inside is known here: the packages the product depends on, at the versions the
 * lockfile pins, each with the hash the registry gave for it; the project's own packages; and
 * the Bun runtime that is compiled in. Development dependencies are not shipped and not listed.
 *
 * The list is every package the lockfile installs for the product — more than the bundler may
 * keep, never less. The same lockfile and the same Bun give the same file, byte for byte.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

/** What is released, and the workspace package each is built from. */
export const PRODUCTS = {
  "lanterna-rubra": { workspace: "packages/server", description: "The Lanterna Rubra server" },
  lr: { workspace: "packages/cli", description: "The Lanterna Rubra command line" },
} as const;
export type Product = keyof typeof PRODUCTS;

type Names = Record<string, string>;
interface Workspace {
  name: string;
  version?: string;
  dependencies?: Names;
  optionalDependencies?: Names;
  peerDependencies?: Names;
}
/** `[name@version, registry, { dependencies… }, integrity]`, or `[name@workspace:path]` for one of the project's own. */
type Locked = [string, string?, { dependencies?: Names; optionalDependencies?: Names; peerDependencies?: Names }?, string?];
interface Lockfile {
  workspaces: Record<string, Workspace>;
  packages: Record<string, Locked>;
}

interface Component {
  type: "application" | "library" | "platform";
  "bom-ref": string;
  name: string;
  version: string;
  purl: string;
  description?: string;
  hashes?: { alg: string; content: string }[];
  licenses?: { expression: string }[];
}
export interface Bom {
  bomFormat: "CycloneDX";
  specVersion: "1.6";
  serialNumber: string;
  version: 1;
  metadata: { component: Component };
  components: Component[];
  dependencies: { ref: string; dependsOn: string[] }[];
}

const purl = (name: string, version: string): string => `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;

/** `sha512-<base64>` as the registry gives it, in the form a bill of materials takes. */
function hashes(integrity: string | undefined): Component["hashes"] {
  const match = /^(sha512|sha384|sha256|sha1)-(.+)$/.exec(integrity ?? "");
  if (!match) return undefined;
  const alg = { sha512: "SHA-512", sha384: "SHA-384", sha256: "SHA-256", sha1: "SHA-1" }[match[1] as "sha512"];
  return [{ alg, content: Buffer.from(match[2] as string, "base64").toString("hex") }];
}

/** The license a package states for itself, where it is installed — in the installer's store, or hoisted. */
async function license(name: string, version: string): Promise<Component["licenses"]> {
  const stored = new Bun.Glob(`${name.replace("/", "+")}@${version}{,+*}/node_modules/${name}/package.json`);
  const candidates = [...stored.scanSync({ cwd: join(root, "node_modules/.bun") })]
    .sort()
    .map((path) => join(root, "node_modules/.bun", path));
  candidates.push(join(root, "node_modules", name, "package.json"));
  for (const candidate of candidates) {
    const manifest = Bun.file(candidate);
    if (!(await manifest.exists())) continue;
    const found = (await manifest.json()) as { version?: string; license?: unknown };
    if (found.version !== version) continue;
    return typeof found.license === "string" && found.license !== "" ? [{ expression: found.license }] : undefined;
  }
  return undefined;
}

/** The license of one of the project's own packages. */
async function ownLicense(path: string): Promise<Component["licenses"]> {
  const manifest = Bun.file(join(root, path, "package.json"));
  const stated = (await manifest.exists()) ? ((await manifest.json()) as { license?: unknown }).license : undefined;
  return typeof stated === "string" && stated !== "" ? [{ expression: stated }] : undefined;
}

export async function readLockfile(path = join(root, "bun.lock")): Promise<Lockfile> {
  return Bun.JSONC.parse(await Bun.file(path).text()) as Lockfile;
}

/** The bill of materials of one product, from the lockfile. */
export async function bom(product: Product, lock: Lockfile, bunVersion = Bun.version): Promise<Bom> {
  const byName = new Map(Object.entries(lock.workspaces).map(([path, workspace]) => [workspace.name, { path, workspace }]));
  const components = new Map<string, Component>();
  const edges = new Map<string, Set<string>>();

  /** The entry a dependency of the package at `from` resolves to: the nearest one, as the installer nests them. */
  const locate = (from: string, name: string): string | undefined => {
    const parts = from === "" ? [] : from.split("/");
    for (let depth = parts.length; depth >= 0; depth--) {
      const key = [...parts.slice(0, depth), name].join("/");
      if (lock.packages[key] !== undefined) return key;
    }
    return undefined;
  };

  const visit = async (key: string): Promise<string | undefined> => {
    const locked = lock.packages[key];
    if (locked === undefined) return undefined;
    const at = locked[0].lastIndexOf("@");
    const name = locked[0].slice(0, at);
    const own = byName.get(name);
    const isOwn = locked[0].slice(at + 1).startsWith("workspace:") && own !== undefined;
    const version = isOwn ? (own.workspace.version ?? "0.0.0") : locked[0].slice(at + 1);
    const ref = purl(name, version);
    if (components.has(ref)) return ref;

    components.set(ref, {
      type: "library",
      "bom-ref": ref,
      name,
      version,
      purl: ref,
      ...(isOwn ? { licenses: await ownLicense(own.path) } : { hashes: hashes(locked[3]), licenses: await license(name, version) }),
    });
    const needs = isOwn ? own.workspace : (locked[2] ?? {});
    const found = new Set<string>();
    edges.set(ref, found);
    // An optional or peer dependency is shipped when the lockfile installs it, and only then.
    for (const dependency of Object.keys({ ...needs.dependencies, ...needs.optionalDependencies, ...needs.peerDependencies })) {
      const target = locate(key, dependency);
      const visited = target === undefined ? undefined : await visit(target);
      if (visited !== undefined) found.add(visited);
    }
    return ref;
  };

  const { workspace, description } = PRODUCTS[product];
  const main = lock.workspaces[workspace];
  if (main === undefined) throw new Error(`bun.lock has no workspace ${workspace}`);
  const mainRef = await visit(main.name);
  if (mainRef === undefined) throw new Error(`bun.lock has no package ${main.name}`);

  // The runtime is compiled into the executable, and is as much a part of it as any package.
  const runtime: Component = {
    type: "platform",
    "bom-ref": `pkg:github/oven-sh/bun@bun-v${bunVersion}`,
    name: "bun",
    version: bunVersion,
    purl: `pkg:github/oven-sh/bun@bun-v${bunVersion}`,
    description: "The JavaScript runtime compiled into the executable",
  };
  const subject: Component = {
    type: "application",
    "bom-ref": `pkg:github/lanterna-rubra/lanterna-rubra@v${main.version}#${product}`,
    name: product,
    version: main.version ?? "0.0.0",
    purl: `pkg:github/lanterna-rubra/lanterna-rubra@v${main.version}`,
    description,
  };

  const listed = [...components.values(), runtime].sort((a, b) => (a["bom-ref"] < b["bom-ref"] ? -1 : 1));
  const dependencies = [
    { ref: subject["bom-ref"], dependsOn: [mainRef, runtime["bom-ref"]].sort() },
    ...[...edges].map(([ref, dependsOn]) => ({ ref, dependsOn: [...dependsOn].sort() })).sort((a, b) => (a.ref < b.ref ? -1 : 1)),
  ];

  // A serial number that is the content's own: the same materials, the same number.
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify([subject, listed, dependencies])).digest("hex");
  const serialNumber = `urn:uuid:${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber,
    version: 1,
    metadata: { component: subject },
    components: listed,
    dependencies,
  };
}

if (import.meta.main) {
  const lock = await readLockfile();
  await mkdir(join(root, "dist"), { recursive: true });
  for (const product of Object.keys(PRODUCTS) as Product[]) {
    const result = await bom(product, lock);
    const file = join(root, "dist", `${product}.cdx.json`);
    await Bun.write(file, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`${product.padEnd(18)} ${file}  (${result.components.length} components)`);
  }
}
