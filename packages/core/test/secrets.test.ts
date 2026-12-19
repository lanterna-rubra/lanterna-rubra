import { describe, expect, test } from "bun:test";

import {
  createHost,
  defineRecipe,
  evaluateRepository,
  fail,
  generateFix,
  inMemorySandbox,
  MemoryContent,
  pass,
  readSecrets,
  type Recipe,
  RecipeDefinitionError,
  redactOutcome,
  redactText,
  runInSandbox,
  runSandboxChild,
  type SandboxProcess,
  secretMask,
  secretVariable,
} from "../src/index.ts";
import { recipe, repo } from "./helpers.ts";

const TOKEN = "s3rv1ce-t0ken/with+odd=chars";
const OTHER = "another-value-entirely";
const content = () => new MemoryContent({ "README.md": "# demo\n" });

describe("secrets in an environment", () => {
  test("are the variables under the prefix, and nothing else of the environment", () => {
    const { secrets, problems } = readSecrets({
      LR_SECRET_SONAR_TOKEN: "abc",
      LR_SECRET_JIRA_2: " padded \n",
      LR_DATABASE_URL: "postgres://user:password@db/lanterna",
      LR_GITHUB_PRIVATE_KEY: "a key",
      SONAR_TOKEN: "not under the prefix",
      LR_SECRET_EMPTY: "  ",
    });
    expect(problems).toEqual([]);
    expect(secrets).toEqual({ SONAR_TOKEN: "abc", JIRA_2: "padded" });
    expect(secretVariable("SONAR_TOKEN")).toBe("LR_SECRET_SONAR_TOKEN");
  });

  test("a variable ending in _FILE names a file that holds the value", () => {
    const files: Record<string, string> = { "/run/secrets/sonar": "from-a-file\n", "/run/secrets/empty": "\n" };
    const read = (path: string) => {
      if (!(path in files)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return files[path] as string;
    };
    const { secrets, problems } = readSecrets(
      {
        LR_SECRET_SONAR_TOKEN_FILE: "/run/secrets/sonar",
        LR_SECRET_GONE_FILE: "/run/secrets/gone",
        LR_SECRET_BLANK_FILE: "/run/secrets/empty",
        // Given both ways: the value that is given directly stands.
        LR_SECRET_BOTH: "direct",
        LR_SECRET_BOTH_FILE: "/run/secrets/sonar",
      },
      read,
    );
    expect(secrets).toEqual({ SONAR_TOKEN: "from-a-file", BOTH: "direct" });
    expect(problems).toEqual([
      "LR_SECRET_BLANK_FILE: /run/secrets/empty is empty.",
      "LR_SECRET_GONE_FILE: /run/secrets/gone cannot be read (ENOENT).",
    ]);
  });

  test("a name that could not be declared is a problem, not a secret", () => {
    const { secrets, problems } = readSecrets({ LR_SECRET_lower: "x", "LR_SECRET_WITH-DASH": "y", LR_SECRET_: "z" });
    expect(secrets).toEqual({});
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("LR_SECRET_");
  });
});

describe("declaring secrets", () => {
  test("a recipe declares none unless it says so, and each once", () => {
    expect(recipe("plain").secrets).toEqual([]);
    expect(recipe("two", { secrets: ["A_TOKEN", "B_TOKEN", "A_TOKEN"] }).secrets).toEqual(["A_TOKEN", "B_TOKEN"]);
  });

  test.each([["lower"], ["WITH-DASH"], ["1STARTS_WITH_A_DIGIT"], [""], ["TOKEN_FILE"], ["LR_DATABASE_URL".repeat(5)]])(
    "%p is not the name of a secret",
    (name) => {
      expect(() => recipe("bad", { secrets: [name] })).toThrow(RecipeDefinitionError);
    },
  );

  test("a list of anything but strings is refused", () => {
    expect(() => recipe("bad", { secrets: "A_TOKEN" as never })).toThrow(/secrets/);
  });
});

describe("handing a secret to a recipe", () => {
  const asks = (id: string, name: string, declared: string[] = []) =>
    recipe(id, {
      secrets: declared,
      check: async (ctx) => pass({ data: { length: (await ctx.secrets.get(name)).length } }),
    });
  const run = (recipes: Recipe[], secrets: Record<string, string>) => evaluateRepository({ recipes, content: content(), repo, secrets });

  test("a recipe is handed the value of a secret it declares", async () => {
    const report = await run([asks("declares", "SERVICE_TOKEN", ["SERVICE_TOKEN"])], { SERVICE_TOKEN: TOKEN });
    expect(report.outcomes[0]).toMatchObject({ status: "pass", data: { length: TOKEN.length } });
  });

  test("and no other: not one it did not declare, though the environment holds it", async () => {
    const report = await run([asks("declares-none", "SERVICE_TOKEN"), asks("declares-another", "SERVICE_TOKEN", ["OTHER_TOKEN"])], {
      SERVICE_TOKEN: TOKEN,
      OTHER_TOKEN: OTHER,
    });
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual(["error", "error"]);
    const messages = Object.fromEntries(report.outcomes.map((outcome) => [outcome.recipeId, outcome.error?.message]));
    expect(messages).toEqual({
      "declares-none": 'NotDeclaredError: The secret "SERVICE_TOKEN" was asked for, and the recipe declares no secrets',
      "declares-another": 'NotDeclaredError: The secret "SERVICE_TOKEN" was asked for, and the recipe declares only OTHER_TOKEN',
    });
    // The redactor, which masks what follows such words, leaves both as they are.
    for (const message of Object.values(messages)) expect(redactText(message as string)).toBe(message as string);
  });

  test("a name that belongs to every object is not a secret either", async () => {
    const report = await run([asks("proto", "constructor"), asks("proto-2", "__proto__")], { SERVICE_TOKEN: TOKEN });
    expect(report.outcomes.map((outcome) => outcome.status)).toEqual(["error", "error"]);
    // Declared — were that possible — and still not there to be had.
    const host = createHost({ content: content(), network: [], networkEnabled: false, secrets: { declared: ["toString"], values: {} } });
    await expect(host.call("secrets.get", ["toString"])).rejects.toThrow(/not set/);
  });

  test("a recipe whose secret is not set is not evaluated, and neither is what is built on it", async () => {
    let ran = false;
    const needs = recipe("needs", {
      secrets: ["SERVICE_TOKEN", "NOT_SET", "NOR_THIS"],
      check: () => {
        ran = true;
        return pass();
      },
    });
    const report = await run([needs, recipe("built-on-it", { dependsOn: ["needs"] }), recipe("apart")], { SERVICE_TOKEN: TOKEN });
    expect(ran).toBe(false);
    expect(report.outcomes.map((outcome) => outcome.recipeId)).toEqual(["apart"]);
    expect(report.skipped).toEqual([
      { recipeId: "needs", title: "Recipe needs", reason: "secret_unavailable", missingSecrets: ["NOT_SET", "NOR_THIS"] },
      { recipeId: "built-on-it", title: "Recipe built-on-it", reason: "dependency_skipped", dependency: "needs" },
    ]);
  });

  test("the value reaches the host the recipe declares, as the recipe sent it", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    const calls = recipe("calls", {
      secrets: ["SERVICE_TOKEN"],
      network: ["quality.example.com"],
      inputs: ["external"],
      ttl: "1h",
      async check(ctx) {
        const token = await ctx.secrets.get("SERVICE_TOKEN");
        const response = await ctx.http.fetch("https://quality.example.com/gate", { headers: { authorization: `Bearer ${token}` } });
        return response.ok ? pass() : fail({ message: "the gate is closed", evidence: [] });
      },
    });
    const report = await evaluateRepository({
      recipes: [calls],
      content: content(),
      repo,
      secrets: { SERVICE_TOKEN: TOKEN },
      allowNetwork: true,
      transport: "loopback",
      fetch: (async (url: URL, init: RequestInit) => {
        seen.push({ url: String(url), authorization: new Headers(init.headers).get("authorization") });
        return new Response("open");
      }) as never,
    });
    expect(report.outcomes[0]?.status).toBe("pass");
    expect(seen).toEqual([{ url: "https://quality.example.com/gate", authorization: `Bearer ${TOKEN}` }]);
  });
});

describe("keeping a secret out of what is reported", () => {
  test("the mask removes a value as it is, in base64 and encoded for a URL", () => {
    const mask = secretMask([TOKEN, OTHER]);
    const base64 = Buffer.from(TOKEN).toString("base64");
    expect(mask(`a ${TOKEN} b ${base64} c ${encodeURIComponent(TOKEN)} d ${OTHER}`)).toBe(
      "a [REDACTED] b [REDACTED] c [REDACTED] d [REDACTED]",
    );
    expect(mask("nothing of the kind")).toBe("nothing of the kind");
    expect(secretMask([])("left as it is")).toBe("left as it is");
    expect(secretMask([""])("left as it is")).toBe("left as it is");
  });

  test("the mask removes base64 without its padding, whatever the padding was", () => {
    // Values of three, four and five bytes end in no `=`, in two and in one.
    for (const [value, padding] of [
      ["abcdefghi", ""],
      ["abcdefghij", "=="],
      ["abcdefghijk", "="],
    ] as const) {
      const base64 = Buffer.from(value).toString("base64");
      expect(base64.endsWith(padding) && !base64.endsWith(`${padding}=`)).toBe(true);
      const bare = base64.slice(0, base64.length - padding.length);
      const mask = secretMask([value]);
      expect(mask(`x${base64}x`)).toBe("x[REDACTED]x");
      expect(mask(`x${bare}x`)).toBe("x[REDACTED]x");
      expect(mask(`x${bare}`)).toBe("x[REDACTED]");
    }
  });

  test("a value that contains another is removed whole", () => {
    expect(secretMask(["abc", "xx-abc-yy"])("see xx-abc-yy and abc")).toBe("see [REDACTED] and [REDACTED]");
  });

  test("a value is found beyond the length that is scanned for patterns", () => {
    const text = `${"x".repeat(300 * 1024)} ${TOKEN}`;
    expect(redactText(text, secretMask([TOKEN]))).not.toContain(TOKEN);
  });

  test("every part of an outcome is masked: message, evidence and its paths, error, logs at any depth, and the data", () => {
    const mask = secretMask([TOKEN]);
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: { k: TOKEN } } } } } } } } } } };
    const out = redactOutcome(
      {
        message: `sent ${TOKEN}`,
        evidence: [{ path: `dir/${TOKEN}.txt`, detail: `value ${TOKEN}` }],
        error: { kind: "exception", message: `Error: 401 for token ${TOKEN}` },
        logs: [{ level: "info", message: "request", fields: { headers: { authorization: `Bearer ${TOKEN}` }, deep, [TOKEN]: 1 } }],
        data: { token: TOKEN, list: [TOKEN, 3], nested: deep },
      },
      mask,
    );
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.message).toBe("sent [REDACTED]");
    expect(out.data).toMatchObject({ token: "[REDACTED]", list: ["[REDACTED]", 3] });
    // Without a mask the data and the paths are left as they were.
    const plain = redactOutcome({ evidence: [{ path: "a/b.txt", detail: "d" }], data: { token: TOKEN } });
    expect(plain).toEqual({ evidence: [{ path: "a/b.txt", detail: "d" }], data: { token: TOKEN } });
  });

  test("an evaluation that holds the values reports none of them, and hands a dependent the data as it was given", async () => {
    let handed: unknown;
    const leaks = recipe("leaks", {
      secrets: ["SERVICE_TOKEN"],
      async check(ctx) {
        const token = await ctx.secrets.get("SERVICE_TOKEN");
        ctx.log.info(`using ${token}`, { token });
        return fail({ message: `refused ${token}`, evidence: [{ detail: Buffer.from(token).toString("base64") }], data: { token } });
      },
    });
    const throws = recipe("throws", {
      secrets: ["SERVICE_TOKEN"],
      async check(ctx) {
        throw new Error(`401 with ${await ctx.secrets.get("SERVICE_TOKEN")}`);
      },
    });
    const reads = recipe("reads", {
      dependsOn: ["passes-it-on"],
      check: (ctx) => {
        handed = ctx.dep("passes-it-on").data;
        return pass();
      },
    });
    const passesItOn = recipe("passes-it-on", {
      secrets: ["SERVICE_TOKEN"],
      check: async (ctx) => pass({ data: { token: await ctx.secrets.get("SERVICE_TOKEN") } }),
    });
    const seen: string[] = [];
    const report = await evaluateRepository({
      recipes: [leaks, throws, passesItOn, reads],
      content: content(),
      repo,
      secrets: { SERVICE_TOKEN: TOKEN },
      onOutcome: (outcome) => seen.push(JSON.stringify(outcome)),
    });
    expect(JSON.stringify(report)).not.toContain(TOKEN);
    expect(JSON.stringify(report)).not.toContain(Buffer.from(TOKEN).toString("base64"));
    expect(seen.join("\n")).not.toContain(TOKEN);
    expect(report.outcomes.find((outcome) => outcome.recipeId === "leaks")?.message).toBe("refused [REDACTED]");
    expect(report.outcomes.find((outcome) => outcome.recipeId === "throws")?.error?.message).toBe("401 with [REDACTED]");
    expect(handed).toEqual({ token: TOKEN });
  });

  test("a fix that would write the value to the repository is refused, and its text is masked", async () => {
    const fixes = (write: (token: string) => { path: string; content: string }, title = "Add the file") =>
      recipe("writes", {
        secrets: ["SERVICE_TOKEN"],
        check: async (ctx) => ((await ctx.files.exists("made.txt")) ? pass() : fail({ message: "no made.txt", evidence: [] })),
        async fix(ctx) {
          const token = await ctx.secrets.get("SERVICE_TOKEN");
          const change = write(token);
          ctx.log.info(`writing with ${token}`);
          ctx.changes.write(change.path, change.content);
          return { title: `${title} ${token}`, body: `Made with ${token}.` };
        },
      });
    const options = { content: content(), repo, secrets: { SERVICE_TOKEN: TOKEN }, recipeId: "writes" };

    const inContent = await generateFix({ ...options, recipes: [fixes((token) => ({ path: "made.txt", content: `token=${token}\n` }))] });
    expect(inContent).toMatchObject({ status: "rejected", reason: "The fix writes the value of a secret into made.txt" });
    expect(JSON.stringify(inContent)).not.toContain(TOKEN);

    const encoded = await generateFix({
      ...options,
      recipes: [fixes((token) => ({ path: "made.txt", content: Buffer.from(token).toString("base64") }))],
    });
    expect(encoded).toMatchObject({ status: "rejected", reason: "The fix writes the value of a secret into made.txt" });

    const inPath = await generateFix({ ...options, recipes: [fixes(() => ({ path: `made.txt`, content: "fine\n" }))] });
    expect(inPath).toMatchObject({ status: "fixed", title: "Add the file [REDACTED]", body: "Made with [REDACTED]." });
    expect(JSON.stringify({ ...inPath, changes: [...(inPath.status === "fixed" ? inPath.changes : [])] })).not.toContain(TOKEN);

    const named = await generateFix({
      ...options,
      recipes: [
        recipe("writes", {
          secrets: ["SERVICE_TOKEN"],
          check: async (ctx) => ((await ctx.files.glob("made-*")).length > 0 ? pass() : fail({ message: "none", evidence: [] })),
          async fix(ctx) {
            ctx.changes.write(`made-${await ctx.secrets.get("SERVICE_TOKEN")}`.replaceAll("/", "-"), "x");
            return { title: "t", body: "b" };
          },
        }),
      ],
      secrets: { SERVICE_TOKEN: "plainvalue" },
    });
    expect(named).toMatchObject({ status: "rejected", reason: "The fix names a file after the value of a secret" });
  });
});

describe("secrets across the process boundary", () => {
  const info = { version: "1.0.0", title: "t", severity: "medium" as const, fixAvailable: false };
  const declares = defineRecipe({
    id: "declares",
    version: "1.0.0",
    title: "t",
    description: "d",
    severity: "medium",
    secrets: ["SERVICE_TOKEN"],
    check: async (ctx) => pass({ data: { length: (await ctx.secrets.get("SERVICE_TOKEN")).length } }),
  });
  const quiet = defineRecipe({ id: "quiet", version: "1.0.0", title: "t", description: "d", severity: "medium", check: () => pass() });
  const unset = defineRecipe({
    id: "unset",
    version: "1.0.0",
    title: "t",
    description: "d",
    severity: "medium",
    secrets: ["NOT_SET"],
    check: () => pass(),
  });
  const all = [declares, quiet, unset];
  const values = { SERVICE_TOKEN: TOKEN, OTHER_TOKEN: OTHER };

  /** Run a job, keeping every line the worker sends to the process. */
  async function drive(select: string[], child?: (io: { input: AsyncIterable<string>; write(line: string): void }) => Promise<void>) {
    const sent: string[] = [];
    const result = await runInSandbox({
      job: {
        repo,
        recipes: all.map((item) => ({ id: item.id, kind: "code" as const })),
        select,
        params: {},
        known: {},
        now: "2026-01-01T00:00:00.000Z",
        timeoutMs: 1_000,
        inputs: ["content"],
        secrets: ["SERVICE_TOKEN"],
      },
      recipes: new Map(all.map((item) => [item.id, info])),
      spawn: (): SandboxProcess => {
        const inner = inMemorySandbox(
          child ?? ((io) => runSandboxChild({ ...io, resolveRecipe: (spec) => all.find((item) => item.id === spec.id) as Recipe })),
        );
        return {
          ...inner,
          write: (line) => {
            sent.push(line);
            inner.write(line);
          },
        };
      },
      transportFor: (recipeId) =>
        createHost({
          content: content(),
          network: [],
          networkEnabled: false,
          secrets: { declared: all.find((item) => item.id === recipeId)?.secrets ?? [], values },
        }),
      recipeTimeoutMs: 1_000,
      jobTimeoutMs: 10_000,
      startupTimeoutMs: 2_000,
    });
    return { result, sent };
  }

  test("the job carries names; a value crosses only when the recipe that declares it asks", async () => {
    const { result, sent } = await drive(["quiet", "unset"]);
    expect(result.outcomes.map((outcome) => [outcome.recipeId, outcome.status])).toEqual([["quiet", "pass"]]);
    expect(result.skipped).toEqual([{ recipeId: "unset", title: "t", reason: "secret_unavailable", missingSecrets: ["NOT_SET"] }]);
    expect(sent.join("\n")).toContain("SERVICE_TOKEN");
    expect(sent.join("\n")).not.toContain(TOKEN);
    expect(sent.join("\n")).not.toContain(OTHER);

    const asked = await drive(["declares"]);
    expect(asked.result.outcomes[0]).toMatchObject({ status: "pass", data: { length: TOKEN.length } });
    expect(asked.sent.filter((line) => line.includes(TOKEN))).toHaveLength(1);
    expect(asked.sent.join("\n")).not.toContain(OTHER);
  });

  test("a process that asks in the name of a recipe that declares nothing is refused by the worker", async () => {
    const answers: unknown[] = [];
    const { sent } = await drive(["quiet"], async (io) => {
      const say = (message: unknown) => io.write(`@lr ${JSON.stringify(message)}`);
      say({ t: "ready" });
      for await (const line of io.input) {
        const message = JSON.parse(line.slice(4)) as { t: string; id?: number };
        if (message.t === "job") {
          say({ t: "call", id: 1, recipeId: "quiet", method: "secrets.get", args: ["SERVICE_TOKEN"] });
          say({ t: "call", id: 2, recipeId: "unset", method: "secrets.get", args: ["OTHER_TOKEN"] });
          say({ t: "call", id: 3, recipeId: "nobody", method: "secrets.get", args: ["SERVICE_TOKEN"] });
        } else if (message.t === "result") {
          answers.push(message);
          if (answers.length === 2) say({ t: "done", skipped: [] });
        }
      }
    });
    expect(answers).toMatchObject([
      { id: 1, ok: false, error: { name: "NotDeclaredError" } },
      { id: 2, ok: false, error: { name: "NotDeclaredError" } },
    ]);
    expect(sent.join("\n")).not.toContain(TOKEN);
    expect(sent.join("\n")).not.toContain(OTHER);
  });
});
