/** Just enough of a tar writer to serve repository archives the way GitHub does. */

const BLOCK = 512;
const encoder = new TextEncoder();

export interface TarEntry {
  path: string;
  /** File content. Absent for directories and links. */
  content?: string | Uint8Array;
  type?: "file" | "directory" | "symlink" | "hardlink" | "fifo";
  /** Whether a file is executable. */
  executable?: boolean;
  linkTarget?: string;
}

function header(name: string, size: number, type: string, linkTarget = "", mode = "0000644"): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const put = (text: string, offset: number, length: number) => block.set(encoder.encode(text).subarray(0, length), offset);
  put(name, 0, 100);
  put(`${mode}\0`, 100, 8);
  put("0000000\0", 108, 8);
  put("0000000\0", 116, 8);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124, 12);
  put("00000000000\0", 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put(linkTarget, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return block;
}

function padded(data: Uint8Array): Uint8Array[] {
  const rest = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return rest === 0 ? [data] : [data, new Uint8Array(rest)];
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (String(length).length + encoder.encode(body).length !== length) length = String(length).length + encoder.encode(body).length;
  return `${length}${body}`;
}

const TYPE_FLAGS = { file: "0", directory: "5", symlink: "2", hardlink: "1", fifo: "6" } as const;

export function tarGz(entries: TarEntry[], options: { globalComment?: string } = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (options.globalComment !== undefined) {
    const data = encoder.encode(paxRecord("comment", options.globalComment));
    parts.push(header("pax_global_header", data.length, "g"), ...padded(data));
  }
  for (const entry of entries) {
    const type = TYPE_FLAGS[entry.type ?? "file"];
    const data =
      entry.content === undefined ? new Uint8Array(0) : typeof entry.content === "string" ? encoder.encode(entry.content) : entry.content;
    let name = entry.type === "directory" && !entry.path.endsWith("/") ? `${entry.path}/` : entry.path;
    if (encoder.encode(name).length > 100) {
      // Long paths travel in a pax extended header, as in archives made by git.
      const pax = encoder.encode(paxRecord("path", name));
      parts.push(header("PaxHeader", pax.length, "x"), ...padded(pax));
      name = name.slice(0, 100);
    }
    parts.push(header(name, data.length, type, entry.linkTarget, entry.executable ? "0000755" : "0000644"), ...padded(data));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const tar = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    tar.set(part, offset);
    offset += part.length;
  }
  return Bun.gzipSync(tar);
}
