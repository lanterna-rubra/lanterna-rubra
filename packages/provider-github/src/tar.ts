import { closeSync, mkdirSync, openSync, symlinkSync, writeSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { DEFAULT_MATERIALIZE_LIMITS, type MaterializeLimits, type MaterializeResult, ProviderError } from "@lanterna-rubra/core";

const BLOCK = 512;
/** Extended headers hold a path or a link target; nothing legitimate is larger than this. */
const MAX_META_BYTES = 1024 * 1024;

export interface ExtractOptions {
  limits?: Partial<MaterializeLimits>;
  /** Leading path components to drop. Provider archives wrap everything in one directory. */
  strip?: number;
}

type Placement = { path: string } | { skip: string } | { wrapper: true };

/** Where an archive entry goes: a path inside the destination, nowhere (and why), or the wrapping directory itself. */
export function placeEntry(raw: string, strip: number): Placement {
  const slashed = raw.replaceAll("\\", "/");
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (raw.includes("\0") || slashed.startsWith("/") || segments.includes("..")) return { skip: "path leaves the repository" };
  const kept = segments.slice(strip);
  if (kept.length === 0) return { wrapper: true };
  // The repository's own metadata directory is never part of its content.
  if (kept[0] === ".git") return { skip: "repository metadata" };
  return { path: kept.join("/") };
}

/** A relative, normalized path that stays inside the destination; undefined when it would not. */
export function safeRelativePath(raw: string, strip: number): string | undefined {
  const placement = placeEntry(raw, strip);
  return "path" in placement ? placement.path : undefined;
}

function parseOctal(field: Uint8Array): number {
  // GNU base-256 encoding for values that do not fit in octal digits.
  if (field[0] !== undefined && field[0] & 0x80) {
    let value = 0;
    for (let i = 1; i < field.length; i++) value = value * 256 + (field[i] as number);
    return value;
  }
  const text = new TextDecoder().decode(field).replace(/\0.*$/, "").trim();
  return text === "" ? 0 : Number.parseInt(text, 8);
}

function text(field: Uint8Array): string {
  const end = field.indexOf(0);
  return new TextDecoder().decode(end === -1 ? field : field.subarray(0, end));
}

/** `key=value` records of a pax extended header. */
function parsePax(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(decoder.decode(data.subarray(offset, space)), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = decoder.decode(data.subarray(space + 1, offset + length - 1));
    const equals = record.indexOf("=");
    if (equals !== -1) out[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return out;
}

/** Reads exact byte counts from a stream of arbitrary chunks, without holding more than one chunk. */
class ByteReader {
  private chunk: Uint8Array = new Uint8Array(0);
  private offset = 0;
  constructor(private readonly reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> }) {}

  private async fill(): Promise<boolean> {
    while (this.offset >= this.chunk.length) {
      const { value, done } = await this.reader.read();
      if (done || !value) return false;
      this.chunk = value;
      this.offset = 0;
    }
    return true;
  }

  /** Exactly `length` bytes, or undefined at a clean end of stream. Throws when the stream ends inside them. */
  async take(length: number): Promise<Uint8Array | undefined> {
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (!(await this.fill())) {
        if (filled === 0) return undefined;
        throw new ProviderError("The archive ends in the middle of an entry");
      }
      const part = this.chunk.subarray(this.offset, this.offset + (length - filled));
      out.set(part, filled);
      filled += part.length;
      this.offset += part.length;
    }
    return out;
  }

  /** Pass `length` bytes to `sink` chunk by chunk (or drop them when there is none). */
  async drain(length: number, sink?: (part: Uint8Array) => void): Promise<void> {
    let left = length;
    while (left > 0) {
      if (!(await this.fill())) throw new ProviderError("The archive ends in the middle of an entry");
      const part = this.chunk.subarray(this.offset, this.offset + left);
      sink?.(part);
      left -= part.length;
      this.offset += part.length;
    }
  }
}

/**
 * Extract a gzip-compressed tar stream into a directory, in-process and in constant memory.
 *
 * Written for archives that are not trusted: an entry can never be written outside the
 * destination, links are created only after every file is in place and only when they point
 * inside it, devices and other special entries are skipped, and the total size and entry count
 * are bounded.
 */
export async function extractTarGz(
  stream: ReadableStream<Uint8Array>,
  directory: string,
  options: ExtractOptions = {},
): Promise<MaterializeResult> {
  const limits = { ...DEFAULT_MATERIALIZE_LIMITS, ...options.limits };
  const strip = options.strip ?? 1;
  // The cast bridges the DOM and Node flavours of the stream types; the bytes are the same.
  const input = new ByteReader(
    stream.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>).getReader(),
  );
  const result: MaterializeResult = { files: 0, bytes: 0, skipped: [] };
  const made = new Set<string>([directory]);
  const links: Array<{ path: string; target: string }> = [];
  let entries = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax: Record<string, string> = {};

  const ensureDir = (dir: string) => {
    if (made.has(dir)) return;
    mkdirSync(dir, { recursive: true });
    made.add(dir);
  };
  const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;
  const meta = async (size: number): Promise<Uint8Array> => {
    if (size > MAX_META_BYTES) throw new ProviderError("The archive has an oversized extended header");
    const data = (await input.take(size)) ?? new Uint8Array(0);
    await input.drain(padding(size));
    return data;
  };

  mkdirSync(directory, { recursive: true });
  for (;;) {
    const header = await input.take(BLOCK);
    if (!header) break;
    if (header.every((byte) => byte === 0)) continue;

    const type = String.fromCharCode(header[156] ?? 0);
    const size = pax.size !== undefined ? Number(pax.size) : parseOctal(header.subarray(124, 136));
    if (!Number.isFinite(size) || size < 0) throw new ProviderError("The archive has an entry with an invalid size");

    if (type === "x") {
      pax = parsePax(await meta(size));
      continue;
    }
    if (type === "g") {
      await meta(size);
      continue;
    }
    if (type === "L" || type === "K") {
      const value = text(await meta(size));
      if (type === "L") longName = value;
      else longLink = value;
      continue;
    }

    const prefix = text(header.subarray(345, 500));
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${text(header.subarray(0, 100))}` : text(header.subarray(0, 100)));
    const linkTarget = pax.linkpath ?? longLink ?? text(header.subarray(157, 257));
    pax = {};
    longName = undefined;
    longLink = undefined;

    if (++entries > limits.maxEntries) throw new ProviderError(`The archive has more than ${limits.maxEntries} entries`);
    const placement = placeEntry(name, strip);
    const path = "path" in placement ? placement.path : undefined;
    const skipReason = "skip" in placement ? placement.skip : undefined;

    if (type === "5") {
      if (path !== undefined) ensureDir(join(directory, path));
      await input.drain(size + padding(size));
      continue;
    }
    if (type === "0" || type === "\0" || type === "7") {
      if (path === undefined) {
        if (skipReason !== undefined) result.skipped.push({ path: name, reason: skipReason });
        await input.drain(size + padding(size));
        continue;
      }
      if (result.bytes + size > limits.maxBytes) {
        throw new ProviderError(`The repository is larger than the limit of ${limits.maxBytes} bytes`);
      }
      const target = join(directory, path);
      ensureDir(dirname(target));
      // "wx": never write through something that is already there.
      let fd: number;
      try {
        fd = openSync(target, "wx", 0o644);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // The same path twice, or — where file names ignore case, as on macOS and Windows —
        // `README.md` next to `readme.md`. The first one stays; the repository is still evaluated.
        result.skipped.push({ path, reason: "another file already has this name" });
        await input.drain(size + padding(size));
        continue;
      }
      try {
        await input.drain(size, (part) => {
          writeSync(fd, part);
        });
      } finally {
        closeSync(fd);
      }
      await input.drain(padding(size));
      result.files++;
      result.bytes += size;
      // Written as an ordinary file all the same; remembered, so that a fix keeps it executable.
      if ((parseOctal(header.subarray(100, 108)) & 0o111) !== 0) (result.executables ??= []).push(path);
      continue;
    }
    if (type === "2") {
      if (path === undefined) result.skipped.push({ path: name, reason: skipReason ?? "path leaves the repository" });
      else links.push({ path, target: linkTarget });
    } else {
      result.skipped.push({ path: path ?? name, reason: type === "1" ? "hard link" : `special entry (type ${JSON.stringify(type)})` });
    }
    await input.drain(size + padding(size));
  }

  // Links last, so that no file was ever written through one.
  for (const link of links) {
    const resolved = posix.normalize(posix.join(posix.dirname(link.path), link.target));
    if (link.target.startsWith("/") || resolved === ".." || resolved.startsWith("../")) {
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
