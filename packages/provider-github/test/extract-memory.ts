/**
 * Extracts an archive from a file and reports how far the memory of the process rose while it
 * did. A program of its own, started by the test, so that it measures the extractor and nothing
 * else: this process has never held the archive's content, so memory that some earlier work
 * freed and the runtime kept cannot hide what the extraction takes.
 *
 *   bun extract-memory.ts <archive.tar.gz> <directory>
 */
import { extractTarGz } from "../src/tar.ts";

const [archive, directory] = process.argv.slice(2);
if (archive === undefined || directory === undefined) throw new Error("usage: extract-memory.ts <archive.tar.gz> <directory>");

Bun.gc(true);
const before = process.memoryUsage.rss();
let peak = before;
const timer = setInterval(() => {
  peak = Math.max(peak, process.memoryUsage.rss());
}, 5);
const result = await extractTarGz(Bun.file(archive).stream(), directory);
clearInterval(timer);
peak = Math.max(peak, process.memoryUsage.rss());

console.log(JSON.stringify({ files: result.files, bytes: result.bytes, before, growth: peak - before }));
