/** Just enough of a zip writer to serve repository archives the way Azure DevOps does. */
import { crc32, deflateRawSync } from "node:zlib";

const encoder = new TextEncoder();

export interface ZipEntry {
  path: string;
  content: string | Uint8Array;
  /** Stored, in place of deflated. */
  stored?: boolean;
  /** Lie about the size, in the directory: what a hostile archive does. */
  declaredSize?: number;
  /** A checksum that is not the content's. */
  badChecksum?: boolean;
}

/**
 * A zip as the service streams one: every entry deflated, its sizes not in its local header
 * but after its data, and a central directory at the end.
 */
export function zip(entries: readonly ZipEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const raw = typeof entry.content === "string" ? encoder.encode(entry.content) : entry.content;
    const method = entry.stored ? 0 : 8;
    const data = entry.stored ? raw : new Uint8Array(deflateRawSync(raw));
    const sum = (entry.badChecksum ? crc32(raw) ^ 1 : crc32(raw)) >>> 0;
    const size = entry.declaredSize ?? raw.length;
    // Bit 3: the sizes follow the data. Bit 11: the name is UTF-8.
    const flags = 0x0808;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, flags, true);
    local.setUint16(8, method, true);
    local.setUint16(26, name.length, true);
    const descriptor = new DataView(new ArrayBuffer(16));
    descriptor.setUint32(0, 0x08074b50, true);
    descriptor.setUint32(4, sum, true);
    descriptor.setUint32(8, data.length, true);
    descriptor.setUint32(12, size, true);

    const record = new DataView(new ArrayBuffer(46));
    record.setUint32(0, 0x02014b50, true);
    record.setUint16(4, 20, true);
    record.setUint16(6, 20, true);
    record.setUint16(8, flags, true);
    record.setUint16(10, method, true);
    record.setUint32(16, sum, true);
    record.setUint32(20, data.length, true);
    record.setUint32(24, size, true);
    record.setUint16(28, name.length, true);
    record.setUint32(42, offset, true);
    central.push(new Uint8Array(record.buffer), name);

    for (const part of [new Uint8Array(local.buffer), name, data, new Uint8Array(descriptor.buffer)]) {
      parts.push(part);
      offset += part.length;
    }
  }
  const directorySize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
