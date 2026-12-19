/**
 * The little that the handlers of the HTTP surface share. The server itself is the runtime's:
 * `Bun.serve` matches a request to a route, reads its path parameters and its cookies, and sends
 * back the cookies a handler set. What is here is how a handler says its answer.
 */
import type { BunRequest, Server } from "bun";

/** A request that a route matched: with `params`, and `cookies` that are read and written. */
export type Req = BunRequest;

export type Handler = (request: Req) => Response | Promise<Response>;

export type Method = "GET" | "POST" | "HEAD";

/** What is registered: one handler for one method of one path — `/things/:id`, `/files/*`. */
export type Register = (method: Method, path: string, handler: Handler) => void;

/** The routes of an app, as `Bun.serve` takes them. A handler alone answers every method of its path. */
export type Routes = Record<string, Handler | Partial<Record<Method, Handler>>>;

/** The HTTP surface of a server process, ready to be listened with. */
export interface App {
  readonly routes: Routes;
  /** What answers every address that is none of the routes. It is not the app: `serve` listens with both. */
  readonly fallback: (request: Request) => Response | Promise<Response>;
  /** Listen. Port 0 is any free port; the server says which. */
  serve(address: { hostname: string; port: number }): Server<undefined>;
}

/** A JSON answer. The type is written out, and not left to the runtime, which would add a charset. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** An answer with no body: 204 unless said otherwise. */
export function empty(status = 204): Response {
  return new Response(null, { status });
}

export function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

/** The path of a request as it was sent, still encoded. */
export function pathOf(request: Request): string {
  return new URL(request.url).pathname;
}

/** The first value of a query parameter. */
export function queryOf(request: Request, name: string): string | undefined {
  return new URL(request.url).searchParams.get(name) ?? undefined;
}

/** Every query parameter: a text where it was sent once, a list where it was sent more than once. */
export function queriesOf(request: Request): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const sent = new URL(request.url).searchParams;
  for (const name of new Set(sent.keys())) {
    const values = sent.getAll(name);
    out[name] = values.length === 1 ? (values[0] as string) : values;
  }
  return out;
}

/** A cookie of the request, if it sent one that is not empty. */
export function cookieOf(request: Req, name: string): string | undefined {
  const value = request.cookies.get(name);
  return value === null || value === "" ? undefined : value;
}
