import { describe, expect, test } from "bun:test";

import {
  type EvaluateOptions,
  evaluateRepository,
  fail,
  MAX_EVIDENCE_BYTES,
  MemoryContent,
  pass,
  type Recipe,
  type RecipeOutcome,
  type TransportMode,
} from "../src/index.ts";
import { recipe, repo } from "./helpers.ts";

const content = new MemoryContent({
  "README.md": "# demo\n",
  "package.json": JSON.stringify({ name: "demo", scripts: { test: "bun test" } }),
  ".github/CODEOWNERS": "* @alice\n",
  "config.yml": "service:\n  tier: 1\n",
});

async function run(recipes: Recipe[], extra: Partial<EvaluateOptions> = {}) {
  const report = await evaluateRepository({ recipes, content, repo, now: new Date("2026-12-16T00:00:00Z"), ...extra });
  const byId = Object.fromEntries(report.outcomes.map((o) => [o.recipeId, o])) as Record<string, RecipeOutcome>;
  return { report, byId };
}

describe("statuses", () => {
  test("pass and fail", async () => {
    const { byId } = await run([
      recipe("has-readme", { check: async (ctx) => ((await ctx.files.exists("README.md")) ? pass() : fail({ message: "no" })) }),
      recipe("has-license", {
        check: async (ctx) =>
          (await ctx.files.exists("LICENSE"))
            ? pass()
            : fail({ message: "No LICENSE file", evidence: [{ path: "LICENSE", detail: "missing" }] }),
      }),
    ]);
    expect(byId["has-readme"]?.status).toBe("pass");
    expect(byId["has-license"]).toMatchObject({
      status: "fail",
      message: "No LICENSE file",
      evidence: [{ path: "LICENSE", detail: "missing" }],
    });
  });

  test("not_applicable: check is not called when appliesTo is false", async () => {
    let called = 0;
    const count = () => {
      called++;
      return pass();
    };
    const { byId } = await run([
      recipe("needs-cargo", { appliesTo: { fileExists: "Cargo.toml" }, check: count }),
      recipe("needs-pkg", { appliesTo: { fileExists: ["nope", "package.json"] }, check: count }),
      recipe("tier-two", { appliesTo: { attributes: { tier: "2" } }, check: count }),
      recipe("tier-any", { appliesTo: { attributes: { tier: ["1", "2"], languages: "typescript" } }, check: count }),
      recipe("by-function", { appliesTo: async (ctx) => (await ctx.files.glob("*.rs")).length > 0, check: count }),
    ]);
    expect(byId["needs-cargo"]?.status).toBe("not_applicable");
    expect(byId["needs-pkg"]?.status).toBe("pass");
    expect(byId["tier-two"]?.status).toBe("not_applicable");
    expect(byId["tier-any"]?.status).toBe("pass");
    expect(byId["by-function"]?.status).toBe("not_applicable");
    expect(called).toBe(2);
  });

  test("error: a throwing, rejecting, malformed or slow recipe does not stop the others", async () => {
    const { report, byId } = await run(
      [
        recipe("a-throws", {
          check: () => {
            throw new Error("boom");
          },
        }),
        recipe("b-rejects", { check: async () => Promise.reject(new TypeError("bad")) }),
        recipe("c-malformed", { check: (() => ({ status: "maybe" })) as never }),
        recipe("d-nothing", { check: (() => undefined) as never }),
        recipe("e-slow", { check: () => new Promise(() => {}) }),
        recipe("f-fine"),
      ],
      { timeoutMs: 30 },
    );
    expect(byId["a-throws"]).toMatchObject({ status: "error", error: { kind: "exception", message: "boom" } });
    expect(byId["b-rejects"]).toMatchObject({ status: "error", error: { kind: "exception", message: "TypeError: bad" } });
    expect(byId["c-malformed"]?.error).toMatchObject({ kind: "invalid_result" });
    expect(byId["c-malformed"]?.error?.message).toMatch(/only return "pass" or "fail"/);
    expect(byId["d-nothing"]?.error?.kind).toBe("invalid_result");
    expect(byId["e-slow"]).toMatchObject({ status: "error", error: { kind: "timeout" } });
    expect(byId["f-fine"]?.status).toBe("pass");
    expect(report.outcomes).toHaveLength(6);
  });
});

describe("dependencies", () => {
  const order: string[] = [];
  const tracked = (id: string, overrides = {}) =>
    recipe(id, {
      check: () => {
        order.push(id);
        return pass();
      },
      ...overrides,
    });

  test("recipes run in topological order, ties broken by id", async () => {
    order.length = 0;
    await run([
      tracked("z-leaf", { dependsOn: ["m-mid"] }),
      tracked("m-mid", { dependsOn: ["a-root"] }),
      tracked("b-other"),
      tracked("a-root"),
    ]);
    expect(order).toEqual(["a-root", "b-other", "m-mid", "z-leaf"]);
  });

  test("blocked when a dependency failed or errored; not_applicable when it does not apply", async () => {
    const { byId } = await run([
      recipe("base-fails", { check: () => fail({ message: "nope" }) }),
      recipe("base-errors", {
        check: () => {
          throw new Error("x");
        },
      }),
      recipe("base-na", { appliesTo: { fileExists: "Cargo.toml" } }),
      recipe("base-ok"),
      recipe("on-fail", { dependsOn: ["base-fails"] }),
      recipe("on-error", { dependsOn: ["base-errors"] }),
      recipe("on-na", { dependsOn: ["base-na"] }),
      recipe("on-ok", { dependsOn: ["base-ok"] }),
      recipe("on-mixed", { dependsOn: ["base-na", "base-fails", "base-ok"] }),
      recipe("on-blocked", { dependsOn: ["on-fail"] }),
      recipe("on-na-chain", { dependsOn: ["on-na"] }),
    ]);
    expect(byId["on-fail"]).toMatchObject({ status: "blocked", blockedBy: ["base-fails"] });
    expect(byId["on-error"]).toMatchObject({ status: "blocked", blockedBy: ["base-errors"] });
    expect(byId["on-na"]).toMatchObject({ status: "not_applicable", blockedBy: ["base-na"] });
    expect(byId["on-ok"]?.status).toBe("pass");
    expect(byId["on-mixed"]).toMatchObject({ status: "blocked", blockedBy: ["base-fails"] });
    expect(byId["on-blocked"]).toMatchObject({ status: "blocked", blockedBy: ["on-fail"] });
    expect(byId["on-na-chain"]?.status).toBe("not_applicable");
  });

  test("a dependency hands data to its dependents", async () => {
    const { byId } = await run([
      recipe("codeowners-exists", { check: () => pass({ data: { path: ".github/CODEOWNERS" } }) }),
      recipe("codeowners-nonempty", {
        dependsOn: ["codeowners-exists"],
        check: async (ctx) => {
          const dep = ctx.dep<{ path: string }>("codeowners-exists");
          const text = await ctx.files.read(dep.data.path);
          return text.trim() ? pass({ data: { status: dep.status } }) : fail({ message: "empty" });
        },
      }),
    ]);
    expect(byId["codeowners-nonempty"]).toMatchObject({ status: "pass", data: { status: "pass" } });
  });

  test("asking for a recipe that is not in dependsOn is an error", async () => {
    const { byId } = await run([recipe("a"), recipe("b", { check: (ctx) => pass({ data: ctx.dep("a") }) })]);
    expect(byId.b?.error?.message).toMatch(/"a" is not listed in this recipe's dependsOn/);
  });

  test("select evaluates a recipe and its dependencies only", async () => {
    const { report } = await run([recipe("a"), recipe("b", { dependsOn: ["a"] }), recipe("c")], { select: ["b"] });
    expect(report.outcomes.map((o) => o.recipeId)).toEqual(["a", "b"]);
  });

  test("unknown dependencies and cycles are refused", async () => {
    await expect(run([recipe("a", { dependsOn: ["ghost"] })])).rejects.toThrow(/depends on unknown recipe "ghost"/);
    await expect(
      run([recipe("a", { dependsOn: ["b"] }), recipe("b", { dependsOn: ["c"] }), recipe("c", { dependsOn: ["a"] })]),
    ).rejects.toThrow(/Dependency cycle: a → b → c → a/);
  });
});

describe("parameters", () => {
  // A hand-written schema: the engine only needs `safeParse`, not Zod itself.
  const schema = {
    safeParse(value: unknown) {
      const input = (value ?? {}) as { minApprovals?: unknown };
      const minApprovals = input.minApprovals ?? 1;
      if (typeof minApprovals !== "number") {
        return { success: false as const, error: { issues: [{ path: ["minApprovals"], message: "expected a number" }] } };
      }
      return { success: true as const, data: { minApprovals } };
    },
  };
  const approvals = recipe("approvals", {
    params: schema as never,
    check: ((ctx: { params: unknown }) => pass({ data: ctx.params })) as never,
  });

  test("defaults are applied and overrides are validated", async () => {
    expect((await run([approvals])).byId.approvals?.data).toEqual({ minApprovals: 1 });
    expect((await run([approvals], { params: { approvals: { minApprovals: 2 } } })).byId.approvals?.data).toEqual({ minApprovals: 2 });
  });

  test("invalid values are rejected before check runs, naming recipe and key", async () => {
    const { byId } = await run([approvals], { params: { approvals: { minApprovals: "two" } } });
    expect(byId.approvals).toMatchObject({
      status: "error",
      error: { kind: "invalid_params", message: 'Invalid parameters for recipe "approvals": minApprovals: expected a number' },
    });
  });
});

describe("containment", () => {
  test("evidence above 64 KB is truncated and flagged", async () => {
    const evidence = Array.from({ length: 4000 }, (_, i) => ({ path: `src/file-${i}.ts`, line: i, detail: "x".repeat(40) }));
    const { byId } = await run([
      recipe("noisy", { check: () => fail({ message: "many", evidence }) }),
      recipe("quiet", { check: () => fail({ message: "few", evidence: evidence.slice(0, 3) }) }),
    ]);
    expect(byId.noisy?.evidenceTruncated).toBe(true);
    expect(byId.noisy?.evidence.length).toBeLessThan(4000);
    expect(byId.noisy?.evidence.length).toBeGreaterThan(100);
    expect(Buffer.byteLength(JSON.stringify(byId.noisy?.evidence))).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES);
    expect(byId.quiet?.evidenceTruncated).toBeUndefined();
    expect(byId.quiet?.evidence).toHaveLength(3);
  });

  test("logs are attached to the evaluation", async () => {
    const { byId } = await run([
      recipe("chatty", {
        check: (ctx) => {
          ctx.log.info("looking", { at: "README.md" });
          ctx.log.warn("careful");
          return pass();
        },
      }),
    ]);
    expect(byId.chatty?.logs).toEqual([
      { level: "info", message: "looking", fields: { at: "README.md" } },
      { level: "warn", message: "careful" },
    ]);
  });

  test("the clock is the evaluation time, not the wall clock", async () => {
    const { byId } = await run([recipe("timed", { inputs: ["clock"], check: (ctx) => pass({ data: ctx.clock.now().toISOString() }) })]);
    expect(byId.timed?.data).toBe("2026-12-16T00:00:00.000Z");
  });

  test("a provider restriction never excludes a local checkout, but does exclude another provider", async () => {
    const only = recipe("gh-only", { providers: ["github"] });
    expect((await run([only])).byId["gh-only"]?.status).toBe("pass");
    expect((await run([only], { repo: { ...repo, provider: "azure-devops" } })).byId["gh-only"]?.status).toBe("not_applicable");
  });
});

describe("inputs that the environment cannot supply", () => {
  const needsOrg = recipe("needs-org", {
    inputs: ["content", "org"],
    check: async (ctx) => ((await ctx.org.exists("@alice")) ? pass() : fail({ message: "unknown" })),
  });
  const needsSettings = recipe("needs-settings", {
    inputs: ["settings"],
    check: async (ctx) =>
      ((await ctx.settings.get()).defaultBranch?.requiredApprovals ?? 0) >= 1 ? pass() : fail({ message: "unprotected" }),
  });
  const downstream = recipe("downstream", { dependsOn: ["needs-org"] });

  test("such recipes are skipped, with the reason, and so are their dependents", async () => {
    const { report } = await run([needsOrg, needsSettings, downstream, recipe("plain")]);
    expect(report.outcomes.map((o) => o.recipeId)).toEqual(["plain"]);
    expect(report.skipped).toEqual([
      { recipeId: "needs-org", title: "Recipe needs-org", reason: "input_unavailable", missingInputs: ["org"] },
      { recipeId: "needs-settings", title: "Recipe needs-settings", reason: "input_unavailable", missingInputs: ["settings"] },
      { recipeId: "downstream", title: "Recipe downstream", reason: "dependency_skipped", dependency: "needs-org" },
    ]);
  });

  test("they run when the data is supplied", async () => {
    const { report, byId } = await run([needsOrg, needsSettings, downstream], {
      org: { members: ["Alice"], teams: { platform: ["alice"] } },
      settings: { defaultBranch: { requiredApprovals: 2 } },
    });
    expect(report.skipped).toEqual([]);
    expect(byId["needs-org"]?.status).toBe("pass");
    expect(byId["needs-settings"]?.status).toBe("pass");
    expect(byId.downstream?.status).toBe("pass");
  });

  test("the directory answers for members and teams, ignoring @ and case", async () => {
    const probe = recipe("probe", {
      inputs: ["org"],
      check: async (ctx) =>
        pass({
          data: {
            alice: await ctx.org.exists("@Alice"),
            team: await ctx.org.exists("@acme/platform"),
            ghost: await ctx.org.exists("@ghost"),
            members: await ctx.org.members("platform"),
            missingTeam: await ctx.org.team("nope"),
          },
        }),
    });
    const { byId } = await run([probe], { org: { members: ["alice"], teams: { platform: ["alice", "bob"] } } });
    expect(byId.probe?.data).toEqual({ alice: true, team: true, ghost: false, members: ["alice", "bob"], missingTeam: null });
  });
});

describe("outbound HTTP", () => {
  const calls: string[] = [];
  const fakeFetch = (async (url: URL | string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ latest: "2.0.0" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  const lookup = (url: string) =>
    recipe("registry-lookup", {
      inputs: ["external"],
      ttl: "1h",
      network: ["registry.example.com", "*.internal.example"],
      check: async (ctx) => {
        const response = await ctx.http.fetch(url);
        return pass({ data: { status: response.status, body: await response.json() } });
      },
    });

  test("a declared host is reachable", async () => {
    calls.length = 0;
    const { byId } = await run([lookup("https://registry.example.com/pkg")], { allowNetwork: true, fetch: fakeFetch });
    expect(byId["registry-lookup"]?.data).toEqual({ status: 200, body: { latest: "2.0.0" } });
    expect(calls).toEqual(["https://registry.example.com/pkg"]);
  });

  test("wildcard hosts match subdomains", async () => {
    calls.length = 0;
    const { byId } = await run([lookup("https://npm.internal.example/pkg")], { allowNetwork: true, fetch: fakeFetch });
    expect(byId["registry-lookup"]?.status).toBe("pass");
  });

  test("an undeclared host fails before any connection is made", async () => {
    calls.length = 0;
    const { byId } = await run([lookup("https://evil.example.org/steal")], { allowNetwork: true, fetch: fakeFetch });
    expect(byId["registry-lookup"]?.error?.message).toMatch(/NetworkDeniedError: Request to evil\.example\.org denied/);
    expect(calls).toEqual([]);
  });

  test("without network permission the recipe is skipped, not run", async () => {
    const { report } = await run([lookup("https://registry.example.com/pkg")], { fetch: fakeFetch });
    expect(report.skipped[0]).toMatchObject({ recipeId: "registry-lookup", missingInputs: ["external"] });
  });
});

describe("transport boundary", () => {
  // Every kind of outcome, evaluated once directly and once with every call, argument and result
  // serialized as it would be across a process boundary. The reports must be identical.
  const everything: Recipe[] = [
    recipe("t-pass", {
      check: async (ctx) =>
        pass({
          data: {
            files: await ctx.files.glob("**/*"),
            pkg: await ctx.files.readJson("package.json"),
            yml: await ctx.files.readYaml("config.yml"),
          },
        }),
    }),
    recipe("t-fail", { check: () => fail({ message: "bad", evidence: [{ path: "a", line: 3, detail: "d" }], data: { n: 1 } }) }),
    recipe("t-na", { appliesTo: { fileExists: "nope" } }),
    recipe("t-blocked", { dependsOn: ["t-fail"] }),
    recipe("t-error", {
      check: async (ctx) => {
        await ctx.files.read("missing.txt");
        return pass();
      },
    }),
    recipe("t-dep", { dependsOn: ["t-pass"], check: (ctx) => pass({ data: ctx.dep("t-pass").data.files.length }) }),
    recipe("t-params", {
      params: { safeParse: () => ({ success: true as const, data: { when: "now" } }) } as never,
      check: ((ctx: { params: unknown; repo: unknown }) => pass({ data: [ctx.params, ctx.repo] })) as never,
    }),
    recipe("t-org", { inputs: ["org"], check: async (ctx) => pass({ data: await ctx.org.team("platform") }) }),
    recipe("t-settings", { inputs: ["settings"], check: async (ctx) => pass({ data: await ctx.settings.get() }) }),
  ];

  const evaluate = async (transport: TransportMode) => {
    const { report } = await run(everything, {
      transport,
      org: { members: ["alice"], teams: { platform: ["alice"] } },
      settings: { defaultBranch: { name: "main", requiredApprovals: 1 } },
    });
    for (const outcome of report.outcomes) outcome.durationMs = 0;
    return report;
  };

  test("direct and loopback transports produce identical reports", async () => {
    const direct = await evaluate("direct");
    const loopback = await evaluate("loopback");
    expect(loopback).toEqual(direct);
    expect(direct.outcomes.map((o) => `${o.recipeId}:${o.status}`)).toEqual([
      "t-error:error",
      "t-fail:fail",
      "t-na:not_applicable",
      "t-org:pass",
      "t-params:pass",
      "t-pass:pass",
      "t-settings:pass",
      "t-blocked:blocked",
      "t-dep:pass",
    ]);
  });

  test("under loopback a recipe cannot smuggle a non-serializable value out", async () => {
    const leaky = recipe("leaky", { check: () => pass({ data: { fn: () => 1, when: new Date(0), keep: "yes" } }) });
    const { byId } = await run([leaky], { transport: "loopback" });
    expect(byId.leaky?.data).toEqual({ when: "1970-01-01T00:00:00.000Z", keep: "yes" });
  });
});
