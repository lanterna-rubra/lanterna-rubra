/**
 * Serving the web UI: a page and the script and stylesheet it loads, from memory.
 *
 * The UI is a client of the API like any other. What the server adds here is only how its files
 * travel: named by their content and kept forever by the browser, under a policy that lets the
 * page load nothing from anywhere else and run nothing that is not one of these files.
 */
/** The UI's files by the path they are served at: `index.html`, `assets/…`. */
export type UiFiles = Record<string, string>;

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  json: "application/json",
  map: "application/json",
  txt: "text/plain; charset=utf-8",
};

/** What a page of the UI may do. It needs nothing but its own files and its own server. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Addresses that belong to the server itself; everything else a browser asks for is a page of the UI. */
const RESERVED = /^\/(?:api|auth|internal|assets|badges)(?:\/|$)|^\/(?:healthz|readyz)$/;

interface Stored {
  type: string;
  plain: Uint8Array;
  gzip: Uint8Array;
}

export interface Ui {
  /** `GET /assets/*`; `undefined` for a file the UI does not have. */
  asset(request: Request): Response | undefined;
  /** The page, for an address no route of the server answers; `undefined` when it is not the UI's to answer. */
  page(request: Request): Response | undefined;
}

export function createUi(files: UiFiles): Ui | undefined {
  if (files["index.html"] === undefined) return undefined;
  const stored = new Map<string, Stored>();
  for (const [path, text] of Object.entries(files)) {
    const plain = new TextEncoder().encode(text);
    stored.set(path, {
      type: TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? "application/octet-stream",
      plain,
      gzip: Bun.gzipSync(plain),
    });
  }
  const send = (request: Request, file: Stored, headers: Record<string, string>): Response => {
    const gzip = /\bgzip\b/i.test(request.headers.get("accept-encoding") ?? "");
    const body = gzip ? file.gzip : file.plain;
    return new Response(request.method === "HEAD" ? null : body, {
      headers: {
        "content-type": file.type,
        "content-length": String(body.byteLength),
        ...(gzip ? { "content-encoding": "gzip" } : {}),
        vary: "accept-encoding",
        "x-content-type-options": "nosniff",
        ...headers,
      },
    });
  };
  const browsing = (request: Request) => request.method === "GET" || request.method === "HEAD";
  return {
    asset(request) {
      const file = browsing(request) ? stored.get(new URL(request.url).pathname.slice(1)) : undefined;
      // An asset's name carries a hash of its content: the same name is the same bytes, always.
      return file && send(request, file, { "cache-control": "public, max-age=31536000, immutable" });
    },
    page(request) {
      if (!browsing(request) || RESERVED.test(new URL(request.url).pathname)) return undefined;
      // The page names the current assets, so it is asked for again every time.
      return send(request, stored.get("index.html") as Stored, {
        "cache-control": "no-cache",
        "content-security-policy": CONTENT_SECURITY_POLICY,
        "referrer-policy": "same-origin",
        "x-frame-options": "DENY",
        "cross-origin-opener-policy": "same-origin",
      });
    },
  };
}
