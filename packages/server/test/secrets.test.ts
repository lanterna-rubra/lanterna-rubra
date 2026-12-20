import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { MemoryProvider, type SandboxProcess, secretMask } from "@lanterna-rubra/core";
import { sql } from "kysely";

import type { IsolationLevel } from "../src/evaluation/isolation.ts";
import { createTelemetry, type Telemetry } from "../src/telemetry/index.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, writeControlRepo } from "../src/testing.ts";
import { memorySink } from "./metrics-page.ts";
import { SANDBOX_AVAILABLE } from "./support.ts";
import { cleanup, config, ready } from "./world.ts";

const TOKEN = "s3rv1ce-t0ken/with+odd=chars";
const OTHER = "another-value-entirely";
const forms = (value: string) => [value, Buffer.from(value).toString("base64"), encodeURIComponent(value)];

const recipe = (id: string, head: string, body: string) => `export default {
  id: "${id}", version: "1.0.0", title: "${id}", description: "A recipe and a secret.", severity: "low",${head}
  async check(ctx) {
${body}
  },
};
`;

function catalog(webPort: number): Record<string, string> {
  const calls = `\n  secrets: ["SERVICE_TOKEN"], network: ["127.0.0.1:${webPort}"], inputs: ["external"], ttl: "1h",`;
  return {
    "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nexecution:\n  recipeTimeoutSeconds: 5\n  jobTimeoutSeconds: 120\n"),
    "recipes/uses.ts": recipe(
      "uses",
      calls,
      `    const token = await ctx.secrets.get("SERVICE_TOKEN");
    const response = await ctx.http.fetch("http://127.0.0.1:${webPort}/gate", { headers: { authorization: "Bearer " + token } });
    return response.ok ? { status: "pass" } : { status: "fail", message: "refused with " + response.status };`,
    ),
    "recipes/leaks.ts": recipe(
      "leaks",
      `\n  secrets: ["SERVICE_TOKEN"],`,
      `    const token = await ctx.secrets.get("SERVICE_TOKEN");
    ctx.log.info("using " + token, { token, nested: { again: [token] } });
    console.log("printed: " + token);
    return {
      status: "fail",
      message: "sent " + token,
      evidence: [{ path: "dir/" + token, detail: "base64 " + btoa(token) }, { detail: "in a url " + encodeURIComponent(token) }],
    };`,
    ),
    "recipes/dies.ts": recipe(
      "dies",
      `\n  secrets: ["SERVICE_TOKEN"],`,
      `    const token = await ctx.secrets.get("SERVICE_TOKEN");
    console.error("last words: " + token);
    process.exit(3);`,
    ),
    "recipes/throws.ts": recipe(
      "throws",
      `\n  secrets: ["SERVICE_TOKEN"],`,
      `    throw new Error("401 for " + (await ctx.secrets.get("SERVICE_TOKEN")));`,
    ),
    "recipes/asks-undeclared.ts": recipe(
      "asks-undeclared",
      "",
      `    return { status: "fail", message: "got " + (await ctx.secrets.get("SERVICE_TOKEN")) };`,
    ),
    "recipes/asks-another.ts": recipe(
      "asks-another",
      `\n  secrets: ["OTHER_TOKEN"],`,
      `    return { status: "fail", message: "got " + (await ctx.secrets.get("SERVICE_TOKEN")) };`,
    ),
    "recipes/needs-unset.ts": recipe("needs-unset", `\n  secrets: ["SERVICE_TOKEN", "NOT_SET"],`, `    return { status: "pass" };`),
    "recipes/built-on-unset.ts": recipe("built-on-unset", `\n  dependsOn: ["needs-unset"],`, `    return { status: "pass" };`),
    "recipes/reads-env.ts": recipe(
      "reads-env",
      "",
      `    const seen = Object.keys(process.env);\n    return seen.length === 0 ? { status: "pass" } : { status: "fail", message: "saw " + seen.join(",") };`,
    ),
  };
}

/** Every row of every table, as text: what the database holds. */
async function everythingStored(installation: TestInstallation): Promise<string> {
  const tables = await sql<{ name: string }>`
    select table_name as name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE'`.execute(
    installation.db,
  );
  const parts: string[] = [];
  for (const { name } of tables.rows) {
    const rows = await sql<{ row: string }>`select row_to_json(t)::text as row from ${sql.table(name)} t`.execute(installation.db);
    parts.push(...rows.rows.map((entry) => entry.row));
  }
  expect(parts.length).toBeGreaterThan(10);
  return parts.join("\n");
}

const levels: IsolationLevel[] = SANDBOX_AVAILABLE ? ["process", "sandbox"] : ["process"];

for (const level of levels) {
  describe(`secrets for recipes at isolation level "${level}"`, () => {
    let installation: TestInstallation;
    let control: string;
    let web: ReturnType<typeof Bun.serve>;
    const arrived: Array<string | null> = [];
    let results: Record<string, { status: string; message: string | null; error: { kind: string; message: string } | null }>;
    let health: { errors?: Record<string, number> };
    // Metrics and traces are on, and every job is told whole: what leaves this way is searched too.
    const sink = memorySink();
    let telemetry: Telemetry;

    beforeAll(async () => {
      telemetry = createTelemetry({
        metrics: true,
        sink,
        jobRatio: 1,
        role: "all",
        version: "0.0.0-test",
        isolation: level,
        mask: secretMask([TOKEN, OTHER]),
      });
      web = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          arrived.push(request.headers.get("authorization"));
          return request.headers.get("authorization") === `Bearer ${TOKEN}` ? new Response("open") : new Response("no", { status: 401 });
        },
      });
      control = await writeControlRepo(catalog(web.port as number));
      // The worker's own environment holds it too, as in a deployment: the recipe process must not.
      process.env.LR_SECRET_SERVICE_TOKEN = TOKEN;
      installation = await testInstallation({
        control,
        kit: providerKit({ main: new MemoryProvider("acme", { repositories: [{ name: "one", files: { "README.md": "# one" } }] }) }),
        isolation: level,
        worker: { secrets: { SERVICE_TOKEN: TOKEN, OTHER_TOKEN: OTHER } },
        telemetry,
      });
      const run = await installation.run();
      expect(run.status).toBe("completed");
      health = run.health as typeof health;
      const rows = await installation.db.selectFrom("result_state").select(["recipe_id", "raw_status", "message", "error"]).execute();
      results = Object.fromEntries(rows.map((row) => [row.recipe_id, { status: row.raw_status, message: row.message, error: row.error }]));
    }, 180_000);

    afterAll(async () => {
      delete process.env.LR_SECRET_SERVICE_TOKEN;
      await installation?.close();
      await web?.stop(true);
      await rm(control, { recursive: true, force: true });
    });

    test("a recipe is handed the secret it declares, and the service it calls receives it", () => {
      expect(results.uses).toMatchObject({ status: "pass" });
      expect(arrived).toEqual([`Bearer ${TOKEN}`]);
    });

    test("a recipe is refused a secret it did not declare, though the worker holds it", () => {
      expect(results["asks-undeclared"]).toMatchObject({ status: "error", error: { kind: "exception" } });
      expect(results["asks-undeclared"]?.error?.message).toBe(
        'NotDeclaredError: The secret "SERVICE_TOKEN" was asked for, and the recipe declares no secrets',
      );
      expect(results["asks-another"]?.error?.message).toBe(
        'NotDeclaredError: The secret "SERVICE_TOKEN" was asked for, and the recipe declares only OTHER_TOKEN',
      );
    });

    test("a recipe whose secret is not set is not evaluated, and the result says which variable is missing", () => {
      expect(results["needs-unset"]).toMatchObject({
        status: "error",
        error: {
          kind: "infrastructure",
          message: "It was not evaluated: a secret it declares is not set for the workers (LR_SECRET_NOT_SET)",
        },
      });
      expect(results["built-on-unset"]).toMatchObject({ status: "error", error: { kind: "infrastructure" } });
      // The operator is told: the health of the run counts both.
      expect(health.errors?.infrastructure).toBe(2);
    });

    test("the recipe process has no environment: a secret is had by asking, or not at all", () => {
      expect(results["reads-env"]).toMatchObject({ status: "pass", message: null });
    });

    test("what a recipe says of its secret is stored without the value", () => {
      expect(results.leaks).toMatchObject({ status: "fail", message: "sent [REDACTED]" });
      expect(results.throws?.error?.message).toBe("401 for [REDACTED]");
      expect(results.dies?.status).toBe("error");
    });

    test("nothing the database holds, and no line the worker logged, has the value in any form", async () => {
      const stored = await everythingStored(installation);
      const logged = JSON.stringify(installation.logs);
      for (const form of [...forms(TOKEN), ...forms(OTHER)]) {
        expect(stored.includes(form)).toBe(false);
        expect(logged.includes(form)).toBe(false);
      }
      // The names are no secret: the catalog says what each recipe declares.
      expect(stored).toContain("SERVICE_TOKEN");
    });

    test("nor does the page of metrics, nor any span of the run", async () => {
      const page = await telemetry.registry.render();
      const spans = JSON.stringify(sink.spans);
      // The job was told whole, with the recipes that erred — which is where a value would have been.
      expect(sink.spans.filter((span) => span.name === "job").length).toBeGreaterThanOrEqual(1);
      expect(spans).toContain('"lr.recipe":"throws"');
      expect(page).toContain('lr_recipe_errors_total{recipe="throws",kind="exception"}');
      for (const form of [...forms(TOKEN), ...forms(OTHER)]) {
        expect(page.includes(form)).toBe(false);
        expect(spans.includes(form)).toBe(false);
      }
    });
  });
}

describe("a recipe process that fails with a secret in its last words", () => {
  test("the failure is recorded and logged without the value, on every attempt", async () => {
    const control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nexecution:\n  maxAttempts: 2\n"),
      "recipes/uses.ts": recipe("uses", `\n  secrets: ["SERVICE_TOKEN"],`, `    return { status: "pass" };`),
    });
    let started = 0;
    // A process that asks for the secret in the recipe's name, says it aloud, and ends before evaluating anything.
    const spawn = (): SandboxProcess => {
      started++;
      let last = "";
      let wake: (() => void) | undefined;
      const out: string[] = [`@lr ${JSON.stringify({ t: "ready" })}`];
      let closed = false;
      return {
        write(line) {
          const message = JSON.parse(line.slice(4)) as { t: string; value?: string };
          if (message.t === "job")
            out.push(`@lr ${JSON.stringify({ t: "call", id: 1, recipeId: "uses", method: "secrets.get", args: ["SERVICE_TOKEN"] })}`);
          else if (message.t === "result") {
            last = `last words: ${message.value}`;
            closed = true;
          }
          wake?.();
        },
        lines: {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              while (out.length > 0) yield out.shift() as string;
              if (closed) return;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        },
        kill() {
          closed = true;
          wake?.();
        },
        diagnostics: () => last,
      };
    };
    const installation = await testInstallation({
      control,
      kit: providerKit({ main: new MemoryProvider("acme", { repositories: [{ name: "one", files: { "README.md": "# one" } }] }) }),
      worker: { secrets: { SERVICE_TOKEN: TOKEN } },
      spawn,
    });
    try {
      const run = await installation.run();
      expect(run.status).toBe("completed");
      // Twice in each of two attempts: the process was handed the value every time.
      expect(started).toBe(4);
      const result = await installation.db.selectFrom("result_state").select(["raw_status", "error"]).executeTakeFirstOrThrow();
      expect(result).toMatchObject({ raw_status: "error", error: { kind: "infrastructure" } });
      expect(result.error?.message).toContain("last words: [REDACTED]");
      const retried = installation.logs.find((line) => line.message === "the sandbox failed; the job will be retried");
      expect(String(retried?.error)).toContain("last words: [REDACTED]");
      const everywhere = `${await everythingStored(installation)}\n${JSON.stringify(installation.logs)}`;
      for (const form of forms(TOKEN)) expect(everywhere.includes(form)).toBe(false);
    } finally {
      await installation.close();
      await rm(control, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("secrets and fixes", () => {
  afterAll(cleanup);

  const fixing = (id: string, fix: string) => `export default {
  id: "${id}", version: "1.0.0", title: "${id}", description: "A fix and a secret.", severity: "low", inputs: ["content"], secrets: ["SERVICE_TOKEN"],
  async check(ctx) {
    return (await ctx.files.exists("FIXED-${id}")) ? { status: "pass" } : { status: "fail", message: "Not fixed yet" };
  },
  async fix(ctx) {
    const token = await ctx.secrets.get("SERVICE_TOKEN");
${fix}
  },
};
`;

  test("a fix that writes the value is refused whole; one that only mentions it is delivered without it", async () => {
    const w = await ready({
      config: config({ mode: "read-write" }),
      secrets: { SERVICE_TOKEN: TOKEN },
      files: {
        "recipes/writes-value.ts": fixing(
          "writes-value",
          `    ctx.changes.write("FIXED-writes-value", "token=" + token + "\\n");\n    return { title: "Add the file", body: "It holds what it should not." };`,
        ),
        "recipes/writes-encoded.ts": fixing(
          "writes-encoded",
          `    ctx.changes.write("FIXED-writes-encoded", btoa(token));\n    return { title: "Add the file", body: "Encoded, and still the value." };`,
        ),
        "recipes/throws-with-value.ts": fixing("throws-with-value", `    throw new Error("401 for " + token);`),
        "recipes/mentions-value.ts": fixing(
          "mentions-value",
          `    ctx.log.info("made with " + token);\n    ctx.changes.write("FIXED-mentions-value", "fine\\n");\n    return { title: "Add the file " + token, body: "Made with " + token + "." };`,
        ),
      },
    });

    for (const id of ["writes-value", "writes-encoded"]) {
      const refused = await w.fix("api", id);
      expect(refused).toMatchObject({ state: "rejected", pullRequest: null });
      expect(refused.reason).toBe(`The fix writes the value of a secret into FIXED-${id}`);
    }
    expect(await w.fix("api", "throws-with-value")).toMatchObject({ state: "rejected", reason: "The fix threw: 401 for [REDACTED]" });
    expect(w.fake.git.writes).toEqual([]);

    const delivered = await w.fix("api", "mentions-value");
    expect(delivered).toMatchObject({ state: "open", title: "Add the file [REDACTED]" });
    const [pull] = w.fake.git.pulls("api");
    expect(pull?.title).toBe("[lanterna-rubra] Add the file [REDACTED]");
    expect(pull?.body).toContain("Made with [REDACTED].");

    const everywhere = [
      JSON.stringify((await w.api("/fixes?limit=500")).body),
      JSON.stringify(w.fake.git.pulls("api")),
      JSON.stringify(w.fake.git.diffOf("api", 1)),
      JSON.stringify(w.installation.logs),
      await everythingStored(w.installation),
    ].join("\n");
    for (const form of forms(TOKEN)) expect(everywhere.includes(form)).toBe(false);
  }, 180_000);
});
