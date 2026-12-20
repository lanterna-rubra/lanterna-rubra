import { describe, expect, test } from "bun:test";

import {
  createHost,
  defineRecipe,
  evaluateRepository,
  fail,
  inMemorySandbox,
  LINE_PREFIX,
  MemoryContent,
  pass,
  type Recipe,
  type RecipeOutcome,
  type RepoInfo,
  runInSandbox,
  runSandboxChild,
  type SandboxJob,
  type SandboxProcess,
  type TrustedRecipeInfo,
} from "../src/index.ts";

const repo: RepoInfo = { name: "api", fullName: "acme/api", provider: "github", topics: [], languages: [], attributes: {} };
const manifest = { version: "1.0.0", title: "A recipe", description: "d", severity: "medium" as const };

const recipes: Recipe[] = [
  defineRecipe({
    ...manifest,
    id: "readme",
    async check(ctx) {
      return (await ctx.files.exists("README.md"))
        ? pass({ data: { lines: (await ctx.files.read("README.md")).split("\n").length } })
        : fail({ message: "no readme", evidence: [{ path: "README.md", detail: "missing" }] });
    },
  }),
  defineRecipe({
    ...manifest,
    id: "readme-long",
    dependsOn: ["readme"],
    check: (ctx) => (ctx.dep<{ lines: number }>("readme").data.lines >= 2 ? pass() : fail({ message: "too short", evidence: [] })),
  }),
  defineRecipe({
    ...manifest,
    id: "protected",
    inputs: ["settings"],
    async check(ctx) {
      ctx.log.info("reading settings");
      return (await ctx.settings.get()).defaultBranch?.protected ? pass() : fail({ message: "unprotected", evidence: [] });
    },
  }),
  defineRecipe({
    ...manifest,
    id: "members",
    inputs: ["org"],
    check: async (ctx) => ((await ctx.org.exists("@alice")) ? pass() : fail({ message: "who?", evidence: [] })),
  }),
  defineRecipe({
    ...manifest,
    id: "throws",
    check: () => {
      throw new Error("boom");
    },
  }),
  defineRecipe({
    ...manifest,
    id: "escapes",
    check: async (ctx) => {
      await ctx.files.read("../secret");
      return pass();
    },
  }),
  defineRecipe({ ...manifest, id: "azure-only", providers: ["azure-devops"], check: () => pass() }),
  defineRecipe({
    ...manifest,
    id: "calls-out",
    inputs: ["external"],
    ttl: "1h",
    network: ["api.example.com"],
    check: async (ctx) => {
      await ctx.http.fetch("https://evil.example.org/");
      return pass();
    },
  }),
];

const content = new MemoryContent({ "README.md": "# api\n\nhello\n" });
const settings = { defaultBranch: { name: "main", protected: true } };
const org = { members: ["alice"], teams: {} };
const now = new Date("2026-12-16T00:00:00Z");

function sandboxOptions(overrides: Partial<Parameters<typeof runInSandbox>[0]> = {}, available: readonly Recipe[] = recipes) {
  const info = new Map<string, TrustedRecipeInfo>(
    available.map((r) => [r.id, { version: r.version, title: r.title, severity: r.severity, fixAvailable: false }]),
  );
  const job: SandboxJob = {
    repo,
    // The test's own process stands in for the recipe process and finds each recipe by its id.
    recipes: available.map((r) => ({ id: r.id, kind: "code" })),
    select: available.map((r) => r.id),
    params: {},
    known: {},
    now: now.toISOString(),
    timeoutMs: 1_000,
    inputs: ["content", "settings", "org", "clock", "external"],
  };
  return {
    job,
    recipes: info,
    spawn: () =>
      inMemorySandbox((io) => runSandboxChild({ ...io, resolveRecipe: (spec) => available.find((r) => r.id === spec.id) as Recipe })),
    transportFor: (recipeId: string) =>
      createHost({
        content,
        settings,
        org,
        network: available.find((r) => r.id === recipeId)?.network ?? [],
        networkEnabled: true,
        fetch: (async () => new Response("ok")) as never,
      }),
    recipeTimeoutMs: 1_000,
    jobTimeoutMs: 10_000,
    startupTimeoutMs: 2_000,
    ...overrides,
  };
}

const comparable = (outcomes: RecipeOutcome[]) =>
  Object.fromEntries(outcomes.map(({ durationMs: _d, logs, ...rest }) => [rest.recipeId, { ...rest, logs: logs.length }]));

describe("the sandbox protocol", () => {
  test("gives the same outcomes as evaluating in-process", async () => {
    const direct = await evaluateRepository({
      recipes,
      content,
      repo,
      settings,
      org,
      allowNetwork: true,
      now,
      fetch: (async () => new Response("ok")) as never,
    });
    const result = await runInSandbox(sandboxOptions());
    expect(result.restarts).toBe(0);
    expect(result.failure).toBeUndefined();
    expect(comparable(result.outcomes)).toEqual(comparable(direct.outcomes));
    expect(Object.fromEntries(result.outcomes.map((o) => [o.recipeId, o.status]))).toEqual({
      "azure-only": "not_applicable",
      "calls-out": "error",
      escapes: "error",
      members: "pass",
      protected: "pass",
      readme: "pass",
      "readme-long": "pass",
      throws: "error",
    });
    expect(result.outcomes.find((o) => o.recipeId === "calls-out")?.error?.message).toContain("NetworkDeniedError");
    expect(result.outcomes.find((o) => o.recipeId === "escapes")?.error?.message).toContain("PathError");
  });

  test("evaluates only what is selected, plus its dependencies, and reports only what was selected", async () => {
    const options = sandboxOptions();
    options.job.select = ["readme-long"];
    const result = await runInSandbox(options);
    expect(result.outcomes.map((o) => o.recipeId)).toEqual(["readme-long"]);
    expect(result.outcomes[0]?.status).toBe("pass");
  });

  test("uses results obtained earlier instead of evaluating again", async () => {
    const options = sandboxOptions();
    options.job.select = ["readme-long"];
    options.job.known = { readme: { status: "pass", data: { lines: 1 } } };
    const result = await runInSandbox(options);
    expect(result.outcomes.map((o) => [o.recipeId, o.status])).toEqual([["readme-long", "fail"]]);
  });

  test("a recipe that cannot be loaded is an error for itself and blocks its dependents", async () => {
    const options = sandboxOptions({
      spawn: () =>
        inMemorySandbox((io) =>
          runSandboxChild({
            ...io,
            resolveRecipe: (spec) => {
              if (spec.id === "readme") throw new Error("bundle is corrupt");
              return recipes.find((r) => r.id === spec.id) as Recipe;
            },
          }),
        ),
    });
    options.job.select = ["readme", "readme-long", "protected"];
    const result = await runInSandbox(options);
    const byId = Object.fromEntries(result.outcomes.map((o) => [o.recipeId, o]));
    expect(byId.readme?.status).toBe("error");
    expect(byId.readme?.error?.message).toBe('Recipe "readme" could not be loaded: bundle is corrupt');
    expect(byId.readme?.title).toBe("A recipe");
    expect(byId["readme-long"]?.status).toBe("blocked");
    expect(byId.protected?.status).toBe("pass");
  });
});

/** A hand-written process, to play a sandbox that misbehaves. */
function scripted(
  script: (io: { say(message: unknown): void; raw(line: string): void; onJob: Promise<SandboxJob> }) => Promise<void> | void,
): () => SandboxProcess {
  return () => {
    let killed = false;
    const out: string[] = [];
    let wake: (() => void) | undefined;
    let gotJob: (job: SandboxJob) => void = () => {};
    const onJob = new Promise<SandboxJob>((resolve) => {
      gotJob = resolve;
    });
    const raw = (line: string) => {
      out.push(line);
      wake?.();
    };
    void Promise.resolve(script({ say: (m) => raw(`${LINE_PREFIX}${JSON.stringify(m)}`), raw, onJob }));
    return {
      write(line) {
        const message = JSON.parse(line.slice(LINE_PREFIX.length));
        if (message.t === "job") gotJob(message.job);
      },
      kill() {
        killed = true;
        wake?.();
      },
      lines: {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (out.length > 0) yield out.shift() as string;
            if (killed) return;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
      },
    };
  };
}

describe("a sandbox that misbehaves", () => {
  const two = recipes.filter((r) => r.id === "readme" || r.id === "protected");

  test("a recipe that never returns is stopped, and the rest still run in a fresh process", async () => {
    let starts = 0;
    const real = sandboxOptions({}, two).spawn;
    const result = await runInSandbox(
      sandboxOptions(
        {
          recipeTimeoutMs: 50,
          spawn: () => {
            starts++;
            if (starts > 1) return real();
            return scripted(async ({ say, onJob }) => {
              say({ t: "ready" });
              await onJob;
              say({ t: "start", recipeId: "protected" });
            })();
          },
        },
        two,
      ),
    );
    expect(starts).toBe(2);
    expect(result.restarts).toBe(1);
    const byId = Object.fromEntries(result.outcomes.map((o) => [o.recipeId, o]));
    expect(byId.protected).toMatchObject({
      status: "error",
      error: { kind: "timeout", message: 'Recipe "protected" timed out after 50 ms and was stopped' },
    });
    expect(byId.readme?.status).toBe("pass");
  }, 10_000);

  test("a process that dies in the middle of a recipe costs that recipe only", async () => {
    let starts = 0;
    const real = sandboxOptions({}, two).spawn;
    const result = await runInSandbox(
      sandboxOptions(
        {
          spawn: () => {
            starts++;
            if (starts > 1) return real();
            let stop: () => void = () => {};
            const proc = scripted(async ({ say, onJob }) => {
              say({ t: "ready" });
              await onJob;
              say({ t: "start", recipeId: "protected" });
              stop();
            })();
            stop = () => proc.kill();
            return proc;
          },
        },
        two,
      ),
    );
    const byId = Object.fromEntries(result.outcomes.map((o) => [o.recipeId, o]));
    expect(byId.protected?.error?.message).toStartWith('The sandbox process ended while recipe "protected" was running.');
    expect(byId.readme?.status).toBe("pass");
  });

  test("forged and malformed messages are ignored; catalog facts come from the worker", async () => {
    const result = await runInSandbox(
      sandboxOptions(
        {
          spawn: scripted(async ({ say, raw, onJob }) => {
            raw("hello from a recipe that prints");
            raw(`${LINE_PREFIX}{not json`);
            say({ t: "ready" });
            await onJob;
            say({ t: "outcome", outcome: { recipeId: "not-in-the-job", status: "pass", evidence: [] } });
            say({ t: "outcome", outcome: { recipeId: "readme", status: "exempt", evidence: [] } });
            say({
              t: "outcome",
              outcome: {
                recipeId: "readme",
                status: "pass",
                title: "Forged title",
                severity: "critical",
                evidence: "nope",
                fixAvailable: true,
              },
            });
            say({ t: "outcome", outcome: { recipeId: "readme", status: "fail", message: "second answer", evidence: [] } });
            say({
              t: "outcome",
              outcome: { recipeId: "protected", status: "fail", message: "m", evidence: [{ detail: "ok", path: 7 }, { nope: 1 }] },
            });
            say({ t: "done", skipped: [] });
          }),
        },
        two,
      ),
    );
    expect(result.outcomes).toHaveLength(2);
    expect(result.outcomes[0]).toMatchObject({
      recipeId: "readme",
      status: "pass",
      title: "A recipe",
      severity: "medium",
      fixAvailable: false,
      evidence: [],
    });
    expect(result.outcomes[1]).toMatchObject({ recipeId: "protected", status: "fail", evidence: [{ detail: "ok" }] });
  });

  test("a sandbox that cannot start fails the job instead of retrying forever", async () => {
    let starts = 0;
    const result = await runInSandbox(
      sandboxOptions(
        {
          startupTimeoutMs: 30,
          spawn: () => {
            starts++;
            return scripted(() => {})();
          },
        },
        two,
      ),
    );
    expect(starts).toBe(2);
    expect(result.failure).toStartWith("The sandbox process stopped (startup) before evaluating a recipe.");
    expect(result.outcomes).toEqual([]);
  });

  test("the job as a whole has a time limit", async () => {
    const result = await runInSandbox(
      sandboxOptions(
        {
          jobTimeoutMs: 80,
          recipeTimeoutMs: 5_000,
          spawn: scripted(async ({ say, onJob }) => {
            say({ t: "ready" });
            await onJob;
            say({ t: "start", recipeId: "readme" });
          }),
        },
        two,
      ),
    );
    expect(result.outcomes.map((o) => [o.recipeId, o.status, o.error?.kind])).toEqual([
      ["readme", "error", "timeout"],
      ["protected", "error", "timeout"],
    ]);
  });

  test("memory is watched from outside", async () => {
    let starts = 0;
    const real = sandboxOptions({}, two).spawn;
    const result = await runInSandbox(
      sandboxOptions(
        {
          memoryLimitBytes: 100,
          memoryPollMs: 10,
          spawn: () => {
            starts++;
            if (starts > 1) return real();
            const proc = scripted(async ({ say, onJob }) => {
              say({ t: "ready" });
              await onJob;
              say({ t: "start", recipeId: "readme" });
            })();
            return { ...proc, memoryBytes: async () => 5_000 };
          },
        },
        two,
      ),
    );
    const byId = Object.fromEntries(result.outcomes.map((o) => [o.recipeId, o]));
    expect(byId.readme?.error?.message).toBe('Recipe "readme" exceeded the memory limit of 100 bytes and was stopped');
    expect(byId.protected?.status).toBe("pass");
  });
});
