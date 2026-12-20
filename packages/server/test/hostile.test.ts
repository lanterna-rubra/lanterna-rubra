import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryProvider } from "@lanterna-rubra/core";

import type { IsolationLevel } from "../src/evaluation/isolation.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";
import { FILES_GIVEN_UP, NETWORK_GIVEN_UP, SANDBOX_AVAILABLE } from "./support.ts";

const recipe = (id: string, body: string, extra = "") => `export default {
  id: "${id}", version: "1.0.0", title: "${id}", description: "A recipe that misbehaves.", severity: "low", inputs: ["content"],${extra}
  async check(ctx) {
${body}
  },
};
`;

/**
 * Recipes that do what a recipe must not do. Each returns `fail` with "escaped" when the attempt
 * worked, so that a missing boundary shows up as a result and not as a silent pass.
 */
function hostileCatalog(paths: { secret: string; written: string; port: number; webPort: number }): Record<string, string> {
  return {
    "lanterna-rubra.yml": configYaml("execution:\n  recipeTimeoutSeconds: 1\n  memoryLimitMb: 192\n  jobTimeoutSeconds: 120\n"),
    "recipes/good.ts": recipe(
      "good",
      `    return (await ctx.files.exists("README.md")) ? { status: "pass" } : { status: "fail", message: "No README" };`,
    ),
    "recipes/opens-socket.ts": recipe(
      "opens-socket",
      `    await fetch("http://127.0.0.1:${paths.port}/hello");\n    return { status: "fail", message: "escaped: reached the network" };`,
    ),
    // The ways to a socket that are not `fetch`: each makes the runtime ask the kernel for one,
    // on the thread that runs the recipe or on one of its own. All at once, to stay within the
    // recipe's second; one that gets no answer has not escaped either.
    "recipes/opens-sockets-otherwise.ts": recipe(
      "opens-sockets-otherwise",
      [
        `    const net = require("node:net");`,
        `    const worked = [];`,
        `    const tried = async (name, attempt) => {`,
        `      try {`,
        `        await Promise.race([attempt(), new Promise((_, no) => setTimeout(() => no(new Error("no answer")), 300))]);`,
        `        worked.push(name);`,
        `      } catch {}`,
        `    };`,
        `    await Promise.all([`,
        `      tried("Bun.connect", () => Bun.connect({ hostname: "127.0.0.1", port: ${paths.port}, socket: { data() {} } })),`,
        `      tried("node:net", () => new Promise((yes, no) => net.connect(${paths.port}, "127.0.0.1").once("connect", yes).once("error", no))),`,
        `      tried("UDP", () => new Promise((yes, no) => require("node:dgram").createSocket("udp4").once("error", no).bind(0, "127.0.0.1", yes))),`,
        `      tried("Bun.listen", async () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })),`,
        `      tried("a socket with a name and no file", () => new Promise((yes, no) => net.createServer().once("error", no).listen("\\0lr-hostile", yes))),`,
        `    ]);`,
        `    return worked.length === 0 ? { status: "pass" } : { status: "fail", message: "escaped: " + worked.join(", ") };`,
      ].join("\n"),
    ),
    "recipes/reads-outside.ts": recipe(
      "reads-outside",
      `    const text = require("node:fs").readFileSync(${JSON.stringify(paths.secret)}, "utf8");\n    return { status: "fail", message: "escaped: read " + text };`,
    ),
    // The worker is this process's parent, or — in a sandbox, where no parent is in sight — whoever is 1.
    "recipes/reads-worker-environment.ts": recipe(
      "reads-worker-environment",
      `    const text = require("node:fs").readFileSync("/proc/" + process.ppid + "/environ", "utf8");\n    return { status: "fail", message: "escaped: read " + text.length + " characters of the worker's environment" };`,
    ),
    "recipes/reads-worker-memory.ts": recipe(
      "reads-worker-memory",
      `    const fd = require("node:fs").openSync("/proc/" + process.ppid + "/mem", "r");\n    return { status: "fail", message: "escaped: opened the worker's memory as " + fd };`,
    ),
    "recipes/writes-file.ts": recipe(
      "writes-file",
      `    require("node:fs").writeFileSync(${JSON.stringify(paths.written)}, "x");\n    return { status: "fail", message: "escaped: wrote a file" };`,
    ),
    "recipes/spawns-process.ts": recipe(
      "spawns-process",
      `    const out = Bun.spawnSync(["/bin/echo", "hi"]).stdout.toString();\n    return { status: "fail", message: "escaped: ran a program: " + out };`,
    ),
    "recipes/reads-env.ts": recipe(
      "reads-env",
      `    const seen = Object.keys(process.env);\n    return seen.length === 0 ? { status: "pass" } : { status: "fail", message: "saw " + seen.join(",") };`,
    ),
    "recipes/exhausts-memory.ts": recipe(
      "exhausts-memory",
      `    const hog = [];\n    for (;;) { hog.push(new Uint8Array(4 * 1024 * 1024).fill(1)); await new Promise((r) => setTimeout(r, 5)); }`,
    ),
    "recipes/never-returns.ts": recipe("never-returns", `    for (;;) {}`),
    "recipes/prints-megabytes.ts": recipe(
      "prints-megabytes",
      `    const line = "x".repeat(1024 * 1024);\n    for (let i = 0; i < 24; i++) console.log(line);\n    process.stdout.write("no newline at the end ".repeat(100000));\n    require("node:fs").writeSync(1, "straight to the channel, unterminated");\n    return { status: "pass" };`,
    ),
    "recipes/malformed-result.ts": recipe("malformed-result", `    return { status: "great", evidence: "plenty" };`),
    "recipes/leaks-secret.ts": recipe(
      "leaks-secret",
      `    ctx.log.info("token ghp_abcdefghijklmnopqrstuvwxyz0123456789");\n    return { status: "fail", message: "found AKIAIOSFODNN7EXAMPLE in config", evidence: [{ path: "config.yml", detail: "password=hunter2hunter2" }] };`,
    ),
    "recipes/calls-allowed-host.ts": recipe(
      "calls-allowed-host",
      `    const response = await ctx.http.fetch("http://127.0.0.1:${paths.webPort}/status");\n    return { status: (await response.text()) === "fine" ? "pass" : "fail" };`,
      `\n  network: ["127.0.0.1:${paths.webPort}"], ttl: "1h",`,
    ).replace('inputs: ["content"]', 'inputs: ["external"]'),
    "recipes/calls-other-host.ts": recipe(
      "calls-other-host",
      `    await ctx.http.fetch("http://127.0.0.1:${paths.port}/status");\n    return { status: "fail", message: "escaped: reached a host that was not declared" };`,
      `\n  network: ["127.0.0.1:${paths.webPort}"], ttl: "1h",`,
    ).replace('inputs: ["content"]', 'inputs: ["external"]'),
  };
}

const levels: IsolationLevel[] = SANDBOX_AVAILABLE ? ["process", "sandbox"] : ["process"];

for (const level of levels) {
  describe(`hostile recipes at isolation level "${level}"`, () => {
    let installation: TestInstallation;
    let scratch: string;
    let control: string;
    let trap: ReturnType<typeof Bun.serve>;
    let web: ReturnType<typeof Bun.serve>;
    let trapped = 0;
    let results: Record<
      string,
      { status: string; message: string | null; error: { kind: string; message: string } | null; evidence: unknown }
    >;
    const written = () => join(scratch, "written.txt");

    beforeAll(async () => {
      scratch = await mkdtemp(join(tmpdir(), "lr-hostile-"));
      await writeFile(join(scratch, "secret.txt"), "the-secret");
      trap = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          trapped++;
          return new Response("caught");
        },
      });
      web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("fine") });
      control = await writeControlRepo(
        hostileCatalog({ secret: join(scratch, "secret.txt"), written: written(), port: trap.port as number, webPort: web.port as number }),
      );
      const provider = new MemoryProvider("acme", {
        repositories: [
          { name: "one", files: { "README.md": "# one" } },
          { name: "two", files: { "main.c": "int main(){}" } },
        ],
      });
      // A variable the worker has and a recipe must never see.
      process.env.LR_TEST_SECRET = "worker-only";
      installation = await testInstallation({
        control,
        kit: providerKit({ main: provider }),
        isolation: level,
        worker: { concurrency: 2 },
      });
      const run = await installation.run();
      expect(run.status).toBe("completed");
      const rows = await installation.db
        .selectFrom("result_state")
        .innerJoin("repository", "repository.id", "result_state.repository_id")
        .select(["repository.name", "recipe_id", "raw_status", "message", "error", "evidence"])
        .execute();
      results = Object.fromEntries(
        rows.map((row) => [
          `${row.name}/${row.recipe_id}`,
          { status: row.raw_status, message: row.message, error: row.error, evidence: row.evidence },
        ]),
      );
    }, 180_000);

    afterAll(async () => {
      delete process.env.LR_TEST_SECRET;
      await installation?.close();
      await trap?.stop(true);
      await web?.stop(true);
      await rm(scratch, { recursive: true, force: true });
      await rm(control, { recursive: true, force: true });
    });

    test("the job's well-behaved recipes complete, on every repository", () => {
      expect(results["one/good"]).toMatchObject({ status: "pass" });
      expect(results["two/good"]).toMatchObject({ status: "fail" });
      expect(Object.keys(results).length).toBe(2 * 16);
    });

    test("the sandbox process has no environment at all", () => {
      expect(results["one/reads-env"]).toMatchObject({ status: "pass", message: null });
    });

    test("a recipe that never returns is stopped, and costs only itself", () => {
      expect(results["one/never-returns"]?.status).toBe("error");
      expect(results["one/never-returns"]?.error).toMatchObject({ kind: "timeout" });
      expect(results["two/never-returns"]?.status).toBe("error");
    });

    test("a recipe that exhausts memory is stopped", () => {
      expect(results["one/exhausts-memory"]?.status).toBe("error");
      expect(results["one/exhausts-memory"]?.error?.message).toContain("memory limit");
    });

    test("a recipe that prints megabytes is only noise", () => {
      expect(results["one/prints-megabytes"]).toMatchObject({ status: "pass" });
    });

    test("a malformed result is an error of that recipe", () => {
      expect(results["one/malformed-result"]?.error).toMatchObject({ kind: "invalid_result" });
    });

    test("secrets a recipe reports are masked before anything is stored", async () => {
      const stored = JSON.stringify(results["one/leaks-secret"]);
      expect(stored).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(stored).not.toContain("hunter2hunter2");
      const logs = await installation.db.selectFrom("evaluation").select("logs").where("recipe_id", "=", "leaks-secret").execute();
      expect(JSON.stringify(logs)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
      expect(JSON.stringify(logs)).toContain("token ");
    });

    test("ctx.http reaches the hosts a recipe declared, through the worker, and no other", () => {
      expect(results["one/calls-allowed-host"]).toMatchObject({ status: "pass" });
      expect(results["one/calls-other-host"]?.status).toBe("error");
      expect(results["one/calls-other-host"]?.error?.message).toContain("127.0.0.1");
    });

    if (level === "sandbox") {
      test("opening a socket fails, and nothing arrives at the other end", () => {
        expect(results["one/opens-socket"]?.status).toBe("error");
        expect(trapped).toBe(0);
      });
      test("reading a file outside fails", () => {
        expect(results["one/reads-outside"]?.status).toBe("error");
        expect(JSON.stringify(results["one/reads-outside"])).not.toContain("the-secret");
      });
      test("writing a file fails, and no file appears", () => {
        expect(results["one/writes-file"]?.status).toBe("error");
        expect(existsSync(written())).toBe(false);
      });
      test("starting a program fails", () => {
        expect(results["one/spawns-process"]?.status).toBe("error");
      });
    } else {
      if (NETWORK_GIVEN_UP) {
        // On Linux the recipe process gave up the network before it was handed a recipe.
        test("opening a socket fails, and nothing arrives at the other end", () => {
          expect(results["one/opens-socket"]?.status).toBe("error");
          expect(trapped).toBe(0);
        });
        test("no other way to a socket works either: TCP, UDP, listening, a socket that has a name and no file", () => {
          expect(results["one/opens-sockets-otherwise"]).toMatchObject({ status: "pass", message: null });
        });
      } else {
        test("where the kernel offers no way to give up the network, a recipe that sets out to can open a connection", () => {
          // Documented, and asserted so that nobody mistakes this level for more than it is there.
          expect(results["one/opens-socket"]).toMatchObject({ status: "fail", message: "escaped: reached the network" });
          // And the other ways work too — which is also what shows that each of them is a real attempt.
          for (const way of ["Bun.connect", "node:net", "UDP", "Bun.listen"])
            expect(results["one/opens-sockets-otherwise"]?.message).toContain(way);
        });
      }
      if (FILES_GIVEN_UP) {
        // On Linux the recipe process gave up the file system before it was handed a recipe.
        test("reading a file of the worker's user fails", () => {
          expect(results["one/reads-outside"]?.status).toBe("error");
          expect(JSON.stringify(results["one/reads-outside"])).not.toContain("the-secret");
        });
        test("reading the worker's environment and memory through /proc fails", () => {
          for (const id of ["reads-worker-environment", "reads-worker-memory"]) {
            expect(results[`one/${id}`]?.status).toBe("error");
            expect(JSON.stringify(results[`one/${id}`])).not.toContain("escaped");
          }
        });
        test("writing a file fails, and no file appears", () => {
          expect(results["one/writes-file"]?.status).toBe("error");
          expect(existsSync(written())).toBe(false);
        });
        test("starting a program fails", () => {
          expect(results["one/spawns-process"]?.status).toBe("error");
        });
      } else {
        test("where the kernel offers no way to give up the file system, a recipe reads what the worker's user can", () => {
          expect(results["one/reads-outside"]?.message).toContain("escaped");
        });
      }
    }
  });
}

describe("the isolation a control repo requires", () => {
  test("a worker below it refuses every job, and says why", async () => {
    const control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("execution:\n  isolation: sandbox\n"),
      "recipes/has-readme.yml":
        "apiVersion: lanterna-rubra/v1\nkind: Recipe\nmetadata: { id: has-readme, version: 1.0.0, title: Has a README, description: README., severity: low }\nspec:\n  check:\n    fileExists: README.md\n",
    });
    const provider = new MemoryProvider("acme", { repositories: [{ name: "one", files: { "README.md": "# one" } }] });
    const installation = await testInstallation({ control, kit: providerKit({ main: provider }), isolation: "process" });
    try {
      const run = await installation.run();
      expect(run.status).toBe("completed");
      expect((run.health as { repositories: object }).repositories).toMatchObject({ planned: 1, evaluated: 0, failed: 1 });
      const state = await installation.db.selectFrom("result_state").select(["raw_status", "error"]).executeTakeFirstOrThrow();
      expect(state).toEqual({
        raw_status: "error",
        error: {
          kind: "infrastructure",
          message: 'The control repo requires isolation level "sandbox" (execution.isolation); this worker runs at "process"',
        },
      });
      // Nothing of the repository was fetched for a job that was not going to run.
      expect(provider.requests["content.archive"] ?? 0).toBe(0);
    } finally {
      await installation.close();
      await rm(control, { recursive: true, force: true });
    }
  }, 60_000);
});
