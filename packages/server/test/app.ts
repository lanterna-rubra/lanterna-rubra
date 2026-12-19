/**
 * The app, for tests: `createApp` as the server has it, with a `request` that asks it something.
 *
 * Routes are matched by `Bun.serve` itself, so a request has to arrive at one: the app listens
 * on a port of this machine that the system picks, and the request is sent there under the
 * host name the test gave — the server sees the address the test wrote, origin and all.
 */
import type { Server } from "bun";

import { type AppOptions, createApp as create } from "../src/api/app.ts";
import type { App } from "../src/api/http.ts";

export type { ApiToken, AppOptions } from "../src/api/app.ts";

export interface TestApp extends App {
  /** Ask the app: a path, or a whole address. Redirects are returned, not followed, and nothing is decoded. */
  request(address: string, init?: RequestInit): Promise<Response>;
}

/** The apps that listen now. A test that makes one for every question would run out of ports otherwise. */
const listening = new Map<App, Server<undefined>>();
const AT_MOST = 24;

function serverOf(app: App): Server<undefined> {
  let server = listening.get(app);
  if (server) return server;
  if (listening.size >= AT_MOST) {
    const [oldest, its] = listening.entries().next().value as [App, Server<undefined>];
    listening.delete(oldest);
    void its.stop();
  }
  server = app.serve({ hostname: "127.0.0.1", port: 0 });
  server.unref();
  listening.set(app, server);
  return server;
}

export function createApp(options: AppOptions): TestApp {
  const app = create(options);
  const self: TestApp = {
    ...app,
    async request(address, init = {}) {
      const url = new URL(address, "http://localhost");
      const headers = new Headers(init.headers);
      headers.set("host", url.host);
      // What a test did not ask for is not asked for on its behalf.
      if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
      return fetch(`http://127.0.0.1:${serverOf(self).port}${url.pathname}${url.search}`, {
        ...init,
        headers,
        redirect: "manual",
        decompress: false,
      } as RequestInit);
    },
  };
  return self;
}
