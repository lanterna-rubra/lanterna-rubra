/**
 * Pack the packages a control repo installs into dist/packages/, as they would be published.
 * Use them with `lr init --sdk dist/packages` until the packages are on the npm registry.
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const out = join(root, "dist", "packages");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const name of ["core", "declarative", "sdk"]) {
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
