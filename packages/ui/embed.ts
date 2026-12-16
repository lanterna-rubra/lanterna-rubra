/** The built web UI as data, for the server to carry inside its executable. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** The files of `dist`, by the path they are served at; empty when the UI has not been built. */
export function readBuiltUi(dir: string = join(import.meta.dir, "dist")): Record<string, string> {
  if (!existsSync(join(dir, "index.html"))) return {};
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(dir, path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return files;
}
