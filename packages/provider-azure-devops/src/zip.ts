import { closeSync, fstatSync, mkdirSync, openSync, readSync, symlinkSync, writeSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

import {
  DEFAULT_MATERIALIZE_LIMITS,
  type MaterializeLimits,
  type MaterializeResult,
  placeEntry,
  ProviderError,
} from "@lanterna-rubra/core";

const END_SIGNATURE = 0x06054b50;
const END64_SIGNATURE = 0x06064b50;
const LOCATOR64_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
/** The end record is 22 bytes and a comment of at most 65,535 after it. */
const END_SEARCH = 22 + 0xffff;
/** An entry up to this size is inflated in one piece; a larger one in pieces, so that no file is held whole in memory. */
const WHOLE_BYTES = 8 * 1024 * 1024;
const PIECE_BYTES = 1024 * 1024;
/** A link's target is a path: nothing legitimate is longer. */
const MAX_LINK_BYTES = 4096;
const FF32 = 0xffffffff;

/** What Git says an entry of the commit is, by its path: `100755`, `120000`, `160000`. A path that is absent is an ordinary file. */
export type EntryModes = ReadonlyMap<string, string>;

export interface ExtractZipOptions {
  limits?: Partial<MaterializeLimits>;
  /**
   * The modes of the commit's tree. A zip of the service carries none: an executable is a file
   * like any other in it, a link is a file that holds its target, and a submodule a file that
   * holds a commit's name — so what each is has to come from the tree.
   */
  modes?: EntryModes;
}

interface CentralEntry {
  name: string;
  method: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
}

class ZipFile {
  readonly size: number;
  constructor(private readonly fd: number) {
    this.size = fstatSync(fd).size;
  }

  read(position: number, length: number): Buffer {
    if (position < 0 || length < 0 || position + length > this.size) throw new ProviderError("The archive names a place outside itself");
    const out = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const got = readSync(this.fd, out, filled, length - filled, position + filled);
      if (got === 0) throw new ProviderError("The archive ends in the middle of an entry");
      filled += got;
    }
    return out;
  }
}

const big = (buffer: Buffer, offset: number): number => {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProviderError("The archive has a size no file has");
  return Number(value);
};

/** Where the central directory is, and how many entries it has: from the end of the file, Zip64 or not. */
function directoryOf(file: ZipFile): { offset: number; size: number; entries: number } {
  const tail = file.read(Math.max(0, file.size - END_SEARCH), Math.min(file.size, END_SEARCH));
  let at = -1;
  for (let index = tail.length - 22; index >= 0; index--) {
    if (tail.readUInt32LE(index) === END_SIGNATURE && index + 22 + tail.readUInt16LE(index + 20) <= tail.length) {
      at = index;
      break;
    }
  }
  if (at === -1) throw new ProviderError("What the provider sent is not a zip archive, or is not all of one");
  let entries = tail.readUInt16LE(at + 10);
  let size = tail.readUInt32LE(at + 12);
  let offset = tail.readUInt32LE(at + 16);
  if (entries === 0xffff || size === FF32 || offset === FF32) {
    // Zip64: a locator just before the end record says where the real numbers are.
    const locatorAt = file.size - (tail.length - at) - 20;
    const locator = locatorAt >= 0 ? file.read(locatorAt, 20) : undefined;
    if (!locator || locator.readUInt32LE(0) !== LOCATOR64_SIGNATURE) throw new ProviderError("The archive's end record is incomplete");
    const end64 = file.read(big(locator, 8), 56);
    if (end64.readUInt32LE(0) !== END64_SIGNATURE) throw new ProviderError("The archive's end record is incomplete");
    entries = big(end64, 32);
    size = big(end64, 40);
    offset = big(end64, 48);
  }
  return { offset, size, entries };
}

function* centralEntries(file: ZipFile, directory: { offset: number; size: number; entries: number }): Generator<CentralEntry> {
  const data = file.read(directory.offset, directory.size);
  const decoder = new TextDecoder();
  let at = 0;
  for (let index = 0; index < directory.entries; index++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw new ProviderError("The archive's directory is damaged");
    const flags = data.readUInt16LE(at + 8);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const entry: CentralEntry = {
      name: decoder.decode(data.subarray(at + 46, at + 46 + nameLength)),
      method: data.readUInt16LE(at + 10),
      crc: data.readUInt32LE(at + 16),
      compressed: data.readUInt32LE(at + 20),
      size: data.readUInt32LE(at + 24),
      offset: data.readUInt32LE(at + 42),
    };
    if (flags & 1) throw new ProviderError("The archive has an encrypted entry");
    // Zip64: whichever of the three does not fit is in an extra field, in this order.
    if (entry.size === FF32 || entry.compressed === FF32 || entry.offset === FF32) {
      const extra = data.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
      for (let cursor = 0; cursor + 4 <= extra.length;) {
        const id = extra.readUInt16LE(cursor);
        const length = extra.readUInt16LE(cursor + 2);
        if (id === 1) {
          let field = cursor + 4;
          const next = () => {
            if (field + 8 > cursor + 4 + length) throw new ProviderError("The archive's directory is damaged");
            const value = big(extra, field);
            field += 8;
            return value;
          };
          if (entry.size === FF32) entry.size = next();
          if (entry.compressed === FF32) entry.compressed = next();
          if (entry.offset === FF32) entry.offset = next();
          break;
        }
        cursor += 4 + length;
      }
    }
    yield entry;
    at += 46 + nameLength + extraLength + commentLength;
  }
}

/** Where an entry's data begins: after its local header, whose name and extra field need not be as long as the directory's. */
function dataOffset(file: ZipFile, entry: CentralEntry): number {
  const header = file.read(entry.offset, 30);
  if (header.readUInt32LE(0) !== LOCAL_SIGNATURE)
    throw new ProviderError(`The archive's entry "${entry.name}" is not where its directory says`);
  return entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

/**
 * The content of an entry, piece by piece, to `sink`. What comes out is counted against the
 * size the directory declares — an entry that inflates to more is refused as it happens, not
 * after — and checked against its checksum.
 */
async function inflate(file: ZipFile, entry: CentralEntry, sink: (part: Uint8Array) => void): Promise<void> {
  const start = dataOffset(file, entry);
  if (entry.method !== 0 && entry.method !== 8)
    throw new ProviderError(`The archive's entry "${entry.name}" is compressed in a way that is not supported`);
  let sum = 0;
  let written = 0;
  const out = (part: Uint8Array) => {
    written += part.length;
    if (written > entry.size) throw new ProviderError(`The archive's entry "${entry.name}" is larger than it says`);
    sum = crc32(part, sum);
    sink(part);
  };
  if (entry.method === 0) {
    if (entry.compressed !== entry.size) throw new ProviderError(`The archive's entry "${entry.name}" is damaged`);
    for (let at = 0; at < entry.size; at += PIECE_BYTES) out(file.read(start + at, Math.min(PIECE_BYTES, entry.size - at)));
  } else if (entry.compressed <= WHOLE_BYTES && entry.size <= WHOLE_BYTES) {
    let data: Buffer;
    try {
      // One byte more than declared is allowed out, so that too much is told from exactly enough.
      data = inflateRawSync(file.read(start, entry.compressed), { maxOutputLength: entry.size + 1 });
    } catch (error) {
      throw new ProviderError(`The archive's entry "${entry.name}" could not be unpacked: ${(error as Error).message}`);
    }
    out(data);
  } else {
    let at = 0;
    const pieces = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= entry.compressed) return controller.close();
        const length = Math.min(PIECE_BYTES, entry.compressed - at);
        controller.enqueue(file.read(start + at, length));
        at += length;
      },
    });
    const reader = pieces
      .pipeThrough(new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
      .getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) out(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(`The archive's entry "${entry.name}" could not be unpacked: ${(error as Error).message}`);
    }
  }
  if (written !== entry.size || sum >>> 0 !== entry.crc >>> 0) throw new ProviderError(`The archive's entry "${entry.name}" is damaged`);
}

/**
 * Extract a zip archive that is a file on disk into a directory, in constant memory but for
 * the archive's own directory of names.
 *
 * Written for archives that are not trusted, to the rules the tar of the other provider is
 * held to: an entry can never be written outside the destination, links are created only after
 * every file is in place and only when they point inside it, and the total size and entry
 * count are bounded. The archive is read from its central directory — a zip that is streamed
 * says how long an entry is only after the entry, so it cannot be unpacked as it arrives.
 */
export async function extractZip(archive: string, directory: string, options: ExtractZipOptions = {}): Promise<MaterializeResult> {
  const limits = { ...DEFAULT_MATERIALIZE_LIMITS, ...options.limits };
  const modes = options.modes ?? new Map<string, string>();
  const result: MaterializeResult = { files: 0, bytes: 0, skipped: [] };
  const made = new Set<string>([directory]);
  const links: Array<{ path: string; target: string }> = [];
  const ensureDir = (dir: string) => {
    if (made.has(dir)) return;
    mkdirSync(dir, { recursive: true });
    made.add(dir);
  };

  mkdirSync(directory, { recursive: true });
  const fd = openSync(archive, "r");
  try {
    const file = new ZipFile(fd);
    const index = directoryOf(file);
    if (index.entries > limits.maxEntries) throw new ProviderError(`The archive has more than ${limits.maxEntries} entries`);
    for (const entry of centralEntries(file, index)) {
      const placement = placeEntry(entry.name, 0);
      if (!("path" in placement)) {
        if ("skip" in placement) result.skipped.push({ path: entry.name, reason: placement.skip });
        continue;
      }
      const path = placement.path;
      if (entry.name.endsWith("/")) {
        ensureDir(join(directory, path));
        continue;
      }
      const mode = modes.get(path);
      if (mode === "160000") {
        // A submodule: another repository's commit. Its place is kept, as a checkout without submodules keeps it.
        ensureDir(join(directory, path));
        continue;
      }
      if (mode === "120000") {
        if (entry.size > MAX_LINK_BYTES) {
          result.skipped.push({ path, reason: "link could not be created" });
          continue;
        }
        const parts: Uint8Array[] = [];
        await inflate(file, entry, (part) => parts.push(part));
        links.push({ path, target: Buffer.concat(parts).toString("utf8") });
        continue;
      }
      if (result.bytes + entry.size > limits.maxBytes) {
        throw new ProviderError(`The repository is larger than the limit of ${limits.maxBytes} bytes`);
      }
      const target = join(directory, path);
      ensureDir(dirname(target));
      // "wx": never write through something that is already there.
      let out: number;
      try {
        out = openSync(target, "wx", 0o644);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // The same path twice, or — where file names ignore case — `README.md` next to `readme.md`. The first one stays.
        result.skipped.push({ path, reason: "another file already has this name" });
        continue;
      }
      try {
        await inflate(file, entry, (part) => {
          writeSync(out, part);
        });
      } finally {
        closeSync(out);
      }
      result.files++;
      result.bytes += entry.size;
      // Written as an ordinary file all the same; remembered, so that a fix keeps it executable.
      if (mode === "100755") (result.executables ??= []).push(path);
    }
  } finally {
    closeSync(fd);
  }

  // Links last, so that no file was ever written through one.
  for (const link of links) {
    const resolved = posix.normalize(posix.join(posix.dirname(link.path), link.target));
    if (link.target.startsWith("/") || link.target.includes("\0") || resolved === ".." || resolved.startsWith("../")) {
      result.skipped.push({ path: link.path, reason: "link points outside the repository" });
      continue;
    }
    try {
      ensureDir(dirname(join(directory, link.path)));
      symlinkSync(link.target, join(directory, link.path));
    } catch {
      result.skipped.push({ path: link.path, reason: "link could not be created" });
    }
  }
  return result;
}
