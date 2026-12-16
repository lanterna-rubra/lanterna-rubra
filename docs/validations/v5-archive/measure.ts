/**
 * V5 — extract a large gzip-compressed tar archive with the provider's own extractor and report
 * time and peak memory. Run from packages/provider-github so that its imports resolve:
 *
 *   cd packages/provider-github
 *   bun ../../docs/validations/v5-archive/measure.ts [gigabytes] [files]
 *
 * The archive is produced by the system's `tar`, from files of mixed, partly compressible
 * content, so that it resembles a repository rather than a block of zeros.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractTarGz } from "../../../packages/provider-github/src/tar.ts";

const gigabytes = Number(process.argv[2] ?? 2);
const files = Number(process.argv[3] ?? 20_000);
const root = mkdtempSync(join(tmpdir(), "lr-v5-"));
const source = join(root, "source", "repo-abc123");
const fileBytes = Math.floor((gigabytes * 2 ** 30) / files);

try {
  // Half text that compresses, half bytes that do not.
  const line = new TextEncoder().encode("export const answer = 42; // a line of source code like any other\n");
  const started = performance.now();
  for (let index = 0; index < files; index++) {
    const directory = join(source, `pkg-${index % 200}`, `dir-${index % 17}`);
    mkdirSync(directory, { recursive: true });
    const content = new Uint8Array(fileBytes);
    for (let offset = 0; offset < fileBytes / 2; offset += line.length)
      content.set(line.subarray(0, Math.min(line.length, fileBytes / 2 - offset)), offset);
    for (let offset = Math.floor(fileBytes / 2); offset < fileBytes; offset += 65_536) {
      crypto.getRandomValues(content.subarray(offset, Math.min(fileBytes, offset + 65_536)));
    }
    writeFileSync(join(directory, `file-${index}.bin`), content);
  }
  const archive = join(root, "archive.tar.gz");
  // COPYFILE_DISABLE keeps macOS from adding a "._" companion entry for every file.
  const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", join(root, "source"), "repo-abc123"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString()}`);
  rmSync(join(root, "source"), { recursive: true, force: true });
  const archiveBytes = statSync(archive).size;
  console.error(
    `prepared ${files} files, ${(archiveBytes / 2 ** 30).toFixed(2)} GB compressed, in ${Math.round((performance.now() - started) / 1000)} s`,
  );

  let peak = 0;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 50);
  const before = process.memoryUsage.rss();
  const begin = performance.now();
  const result = await extractTarGz(Bun.file(archive).stream(), join(root, "out"), {
    limits: { maxBytes: 64 * 2 ** 30, maxEntries: 5_000_000 },
  });
  const seconds = (performance.now() - begin) / 1000;
  clearInterval(sampler);

  // The limit of GH6: the same archive with a ceiling below its size must be refused part-way.
  let refused = "";
  const limited = performance.now();
  try {
    await extractTarGz(Bun.file(archive).stream(), join(root, "limited"), { limits: { maxBytes: 256 * 2 ** 20 } });
  } catch (error) {
    refused = (error as Error).message;
  }
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        platform: `${process.platform} ${process.arch}`,
        files: result.files,
        uncompressedGb: Number((result.bytes / 2 ** 30).toFixed(2)),
        compressedGb: Number((archiveBytes / 2 ** 30).toFixed(2)),
        seconds: Number(seconds.toFixed(1)),
        megabytesPerSecond: Math.round(result.bytes / 2 ** 20 / seconds),
        rssBeforeMb: Math.round(before / 2 ** 20),
        peakRssMb: Math.round(peak / 2 ** 20),
        skipped: result.skipped.length,
        limit: { refusedWith: refused, afterSeconds: Number(((performance.now() - limited) / 1000).toFixed(1)) },
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
