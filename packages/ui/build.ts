/**
 * Build the web UI: `bun run packages/ui/build.ts` writes `packages/ui/dist`.
 *
 * Bun bundles it. The one step Bun does not have is Solid's own: turning JSX into the DOM
 * operations it stands for, which `@solidjs/compiler` does, file by file, as a plugin.
 */
import { rm } from "node:fs/promises";
import { join, relative } from "node:path";

import { transform } from "@solidjs/compiler";
import type { BunPlugin } from "bun";

const root = import.meta.dir;

const solid: BunPlugin = {
  name: "solid",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const { code } = transform(source, { filename: relative(root, args.path), generate: "dom", dev: false });
      // What is left is TypeScript without JSX; Bun takes it from there.
      return { contents: code, loader: "ts" };
    });
  },
};

export interface UiBuild {
  outdir: string;
  /** The files written, by the path they are served at, with their size in bytes. */
  files: Array<{ path: string; bytes: number; gzipBytes: number }>;
}

export async function buildUi(options: { outdir?: string } = {}): Promise<UiBuild> {
  const outdir = options.outdir ?? join(root, "dist");
  await rm(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [join(root, "src/index.html")],
    outdir,
    target: "browser",
    // The page is served at any address of the UI, so what it loads is named from the root.
    publicPath: "/",
    minify: true,
    naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    plugins: [solid],
    conditions: ["browser"],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new AggregateError(result.logs, `The web UI did not build:\n${result.logs.map(String).join("\n")}`);
  const files = await Promise.all(
    result.outputs.map(async (output) => {
      const bytes = new Uint8Array(await output.arrayBuffer());
      return { path: relative(outdir, output.path).replaceAll("\\", "/"), bytes: bytes.length, gzipBytes: Bun.gzipSync(bytes).length };
    }),
  );
  return { outdir, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

if (import.meta.main) {
  const built = await buildUi();
  for (const file of built.files)
    console.log(`${file.path.padEnd(34)} ${String(file.bytes).padStart(8)} bytes  ${String(file.gzipBytes).padStart(7)} gzip`);
}
