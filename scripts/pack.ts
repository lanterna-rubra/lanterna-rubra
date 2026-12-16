/**
 * Pack the published packages into dist/packages/, exactly as they go to the npm registry:
 * `workspace:*` dependencies become real versions here, which is why a package is never
 * published from its own directory. Use the tarballs with `lr init --sdk dist/packages` to try a
 * build that is not on the registry, and with `bun run publish:npm` to publish.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { PUBLISHED } from "./packages.ts";

const root = resolve(import.meta.dir, "..");
const out = join(root, "dist", "packages");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const name of PUBLISHED) {
  const result = Bun.spawnSync([process.execPath, "pm", "pack", "--destination", out], {
    cwd: join(root, "packages", name),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    console.error(result.stderr.toString());
    process.exit(1);
  }
}
for (const file of readdirSync(out).sort()) console.log(join(out, file));
