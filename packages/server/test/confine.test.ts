import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { NETWORK_GIVEN_UP } from "./support.ts";

const CONFINE = join(import.meta.dir, "..", "src", "evaluation", "confine.ts");

/**
 * What a process does to itself cannot be undone, so each case runs in a process of its own. It
 * is handed two servers: one to reach before the measure — after which the runtime has the
 * thread it makes requests on — and one to try afterwards, so that no connection made earlier
 * can serve.
 */
async function inAProcess(body: string): Promise<Record<string, unknown>> {
  const servers = [0, 1].map(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") }));
  try {
    const script = `
      import { giveUpNetwork } from ${JSON.stringify(CONFINE)};
      const [first, second] = ${JSON.stringify(servers.map((server) => `http://127.0.0.1:${server.port}/`))};
      const attempt = async (action) => {
        try {
          return await action();
        } catch (error) {
          return "refused: " + (error.code ?? error.message);
        }
      };
      const get = (url) => attempt(async () => (await fetch(url, { keepalive: false })).status);
      ${body}
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`the process ended with ${code}: ${err}`);
    return JSON.parse(out) as Record<string, unknown>;
  } finally {
    for (const server of servers) await server.stop(true);
  }
}

describe.skipIf(!NETWORK_GIVEN_UP)("a process that gives up the network", () => {
  test("can create no socket afterwards, on the thread that asked and on the ones the runtime already had", async () => {
    const seen = await inAProcess(`
      const before = await get(first);
      const measure = giveUpNetwork();
      const fetched = await get(second);
      const connected = await attempt(() => Bun.connect({ hostname: "127.0.0.1", port: Number(new URL(second).port), socket: { data() {} } }).then(() => "connected"));
      const listening = await attempt(async () => (Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }), "listening"));
      console.log(JSON.stringify({ before, measure, fetched, connected, listening }));
    `);
    expect(seen.before).toBe(200);
    expect(seen.measure).toEqual({ done: true, detail: "seccomp filter on every thread" });
    expect(seen.fetched).toBe("refused: EACCES");
    expect(seen.connected).toBe("refused: EACCES");
    expect(seen.listening).toBe("refused: EACCES");
  });

  test("passes it on to the programs it starts, and still reads files and its pipes", async () => {
    const seen = await inAProcess(`
      giveUpNetwork();
      const child = Bun.spawnSync([process.execPath, "-e", "console.log(await fetch(process.argv[1]).then((r) => r.status, (e) => 'refused: ' + e.code))", second]);
      const again = giveUpNetwork();
      const file = (await Bun.file("/proc/self/status").text()).length > 0;
      console.log(JSON.stringify({ child: child.stdout.toString().trim(), again: again.done, file }));
    `);
    // The program was started, was talked to over a pipe, and could reach nothing either.
    expect(seen).toEqual({ child: "refused: EACCES", again: true, file: true });
  });
});
