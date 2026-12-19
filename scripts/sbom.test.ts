import { describe, expect, test } from "bun:test";

import { bom, readLockfile } from "./sbom.ts";

/** A lockfile small enough to read: the server needs `a`, which needs its own version of `b`; the command line needs the other `b`. */
const lock = {
  workspaces: {
    "": { name: "root", devDependencies: { tool: "^1.0.0" } },
    "packages/server": {
      name: "@lanterna-rubra/server",
      version: "9.9.9",
      dependencies: { "@lanterna-rubra/core": "workspace:*", a: "^1.0.0" },
    },
    "packages/cli": { name: "@lanterna-rubra/cli", version: "9.9.9", dependencies: { "@lanterna-rubra/core": "workspace:*", b: "^2.0.0" } },
    "packages/core": {
      name: "@lanterna-rubra/core",
      version: "9.9.9",
      dependencies: { "@scope/c": "^3.0.0" },
      devDependencies: { tool: "^1.0.0" },
    },
  },
  packages: {
    "@lanterna-rubra/server": ["@lanterna-rubra/server@workspace:packages/server"],
    "@lanterna-rubra/cli": ["@lanterna-rubra/cli@workspace:packages/cli"],
    "@lanterna-rubra/core": ["@lanterna-rubra/core@workspace:packages/core"],
    a: [
      "a@1.0.0",
      "",
      { dependencies: { b: "^1.0.0" }, optionalDependencies: { "not-installed": "^1.0.0" }, peerDependencies: { "@scope/c": "*" } },
      "sha512-AQID",
    ],
    "a/b": ["b@1.5.0", "", {}, "sha512-BAUG"],
    b: ["b@2.0.0", "", {}, "sha512-BwgJ"],
    "@scope/c": ["@scope/c@3.0.0", "", {}, "sha512-CgsM"],
    tool: ["tool@1.0.0", "", {}, "sha512-DQ4P"],
  },
} as unknown as Awaited<ReturnType<typeof readLockfile>>;

const names = (result: Awaited<ReturnType<typeof bom>>) => result.components.map((component) => `${component.name}@${component.version}`);

describe("the bill of materials", () => {
  test("lists what the product installs, at the version each dependent resolves to, and nothing of development", async () => {
    const server = await bom("lanterna-rubra", lock, "1.2.3");
    expect(names(server).sort()).toEqual(
      ["@lanterna-rubra/core@9.9.9", "@lanterna-rubra/server@9.9.9", "@scope/c@3.0.0", "a@1.0.0", "b@1.5.0", "bun@1.2.3"].sort(),
    );
    // Not what another workspace of the same lockfile installs: `lr`, and the `b` it resolves to.
    expect(names(server)).not.toContain("@lanterna-rubra/cli@9.9.9");
    expect(names(server)).not.toContain("b@2.0.0");
  });

  test("names the product, the runtime compiled into it, and each package as the registry knows it", async () => {
    const server = await bom("lanterna-rubra", lock, "1.2.3");
    expect(server).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.6", version: 1 });
    expect(server.metadata.component).toMatchObject({ type: "application", name: "lanterna-rubra", version: "9.9.9" });
    expect(server.components.find((component) => component.name === "bun")).toMatchObject({
      type: "platform",
      version: "1.2.3",
      purl: "pkg:github/oven-sh/bun@bun-v1.2.3",
    });
    expect(server.components.find((component) => component.name === "@scope/c")).toMatchObject({
      purl: "pkg:npm/%40scope/c@3.0.0",
      // The registry's integrity, base64 in the lockfile, in hexadecimal here.
      hashes: [{ alg: "SHA-512", content: "0a0b0c" }],
    });
    // The project's own packages come from no registry, and carry no hash.
    expect(server.components.find((component) => component.name === "@lanterna-rubra/core")?.hashes).toBeUndefined();
  });

  test("records who depends on what, and refers to nothing that is not listed", async () => {
    const server = await bom("lanterna-rubra", lock, "1.2.3");
    const listed = new Set([server.metadata.component["bom-ref"], ...server.components.map((component) => component["bom-ref"])]);
    expect(listed.size).toBe(server.components.length + 1);
    for (const entry of server.dependencies) {
      expect(listed.has(entry.ref)).toBe(true);
      for (const ref of entry.dependsOn) expect(listed.has(ref)).toBe(true);
    }
    expect(server.dependencies.find((entry) => entry.ref === "pkg:npm/a@1.0.0")?.dependsOn).toEqual([
      "pkg:npm/%40scope/c@3.0.0",
      "pkg:npm/b@1.5.0",
    ]);
    expect(server.dependencies[0]).toEqual({
      ref: server.metadata.component["bom-ref"],
      dependsOn: ["pkg:github/oven-sh/bun@bun-v1.2.3", "pkg:npm/%40lanterna-rubra/server@9.9.9"],
    });
  });

  test("is the same for the same materials, and has a serial number that changes with them", async () => {
    const first = await bom("lanterna-rubra", lock, "1.2.3");
    expect(await bom("lanterna-rubra", lock, "1.2.3")).toEqual(first);
    expect(first.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect((await bom("lanterna-rubra", lock, "1.2.4")).serialNumber).not.toBe(first.serialNumber);
  });

  test("of this repository: every package from the registry has a hash, and the server lists what it is built on", async () => {
    const server = await bom("lanterna-rubra", await readLockfile());
    const names = new Set(server.components.map((component) => component.name));
    for (const expected of ["bun", "hono", "kysely", "pg", "solid-js", "zod", "@lanterna-rubra/core", "@lanterna-rubra/ui"])
      expect(names.has(expected)).toBe(true);
    // Development only.
    for (const absent of ["typescript", "@types/bun", "embedded-postgres"]) expect(names.has(absent)).toBe(false);
    for (const component of server.components.filter(
      (entry) => entry.purl.startsWith("pkg:npm/") && !entry.name.startsWith("@lanterna-rubra/"),
    )) {
      expect(component.hashes?.[0]?.content).toMatch(/^[0-9a-f]{128}$/);
    }
  });
});
