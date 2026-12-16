import { describe, expect, test } from "bun:test";

import {
  type ChangeSet,
  fail,
  type FixOptions,
  generateFix,
  mapTemplates,
  MemoryContent,
  pass,
  type Recipe,
  renderTemplate,
  resolveChangeSet,
  type TransportMode,
} from "../src/index.ts";
import { recipe, repo } from "./helpers.ts";

const base = () => new MemoryContent({ "a.txt": "a\n", "docs/old.md": "old\n" });

describe("resolveChangeSet", () => {
  const resolve = (operations: ChangeSet["operations"]) => resolveChangeSet(base(), { operations });

  test("computes the net effect of ordered operations", async () => {
    const changes = await resolve([
      { op: "write", path: "./new.txt", content: "n" },
      { op: "move", from: "docs/old.md", to: "docs/new.md" },
      { op: "write", path: "a.txt", content: "A\n" },
      { op: "write", path: "tmp.txt", content: "t" },
      { op: "delete", path: "tmp.txt" },
    ]);
    expect([...changes.entries()]).toEqual([
      ["a.txt", "A\n"],
      ["docs/new.md", "old\n"],
      ["docs/old.md", null],
      ["new.txt", "n"],
    ]);
  });

  test.each([
    ["an empty change set", [], /empty change set/],
    ["a path above the root", [{ op: "write", path: "../x", content: "" }], /leaves the repository root/],
    ["an absolute path", [{ op: "write", path: "/etc/x", content: "" }], /Absolute paths/],
    ["a write into .git", [{ op: "write", path: ".git/hooks/pre-commit", content: "" }], /\.git/],
    ["deleting a missing file", [{ op: "delete", path: "nope.txt" }], /does not exist/],
    ["moving a missing file", [{ op: "move", from: "nope.txt", to: "x.txt" }], /does not exist/],
    ["a no-op", [{ op: "write", path: "a.txt", content: "a\n" }], /unchanged/],
    ["an unknown operation", [{ op: "chmod", path: "a.txt" }], /Unknown change operation/],
  ])("rejects %s", async (_name, operations, message) => {
    await expect(resolve(operations as never)).rejects.toThrow(message);
  });
});

describe("generateFix", () => {
  const hasLicense = (overrides = {}) =>
    recipe("license-exists", {
      check: async (ctx) =>
        (await ctx.files.exists("LICENSE")) ? pass() : fail({ message: "No LICENSE", evidence: [{ path: "LICENSE", detail: "missing" }] }),
      fix: async (ctx, result) => {
        ctx.changes.write(result.evidence[0]?.path ?? "LICENSE", await ctx.templates.render("license.hbs", { holder: ctx.repo.name }));
        return { title: "Add a LICENSE", body: "Every repository needs a license." };
      },
      ...overrides,
    });

  const options = (recipes: Recipe[], recipeId: string, extra: Partial<FixOptions> = {}): FixOptions => ({
    recipes,
    recipeId,
    content: base(),
    repo,
    templates: mapTemplates({ "license.hbs": "Copyright {{holder}}\n" }),
    ...extra,
  });

  test.each<TransportMode>(["direct", "loopback"])("produces a verified change set (%s transport)", async (transport) => {
    const content = base();
    const result = await generateFix(options([hasLicense()], "license-exists", { content, transport }));
    if (result.status !== "fixed") throw new Error(`expected fixed, got ${JSON.stringify(result)}`);
    expect(result.title).toBe("Add a LICENSE");
    expect(result.changeSet).toEqual({ operations: [{ op: "write", path: "LICENSE", content: "Copyright demo\n" }] });
    expect([...result.changes.entries()]).toEqual([["LICENSE", "Copyright demo\n"]]);
    // Nothing was written: the base content is untouched.
    expect(await content.has("LICENSE")).toBe(false);
  });

  test("a fix that does not make the check pass is rejected", async () => {
    const wrong = hasLicense({
      fix: (ctx: { changes: { write(p: string, c: string): void } }) => {
        ctx.changes.write("LICENCE.txt", "oops, wrong file name");
        return { title: "Add a LICENSE", body: "b" };
      },
    });
    const result = await generateFix(options([wrong], "license-exists"));
    expect(result).toMatchObject({
      status: "rejected",
      reason: "Fix rejected: with the change set applied, the check reports fail instead of pass (No LICENSE)",
    });
  });

  test("a fix cannot pass by breaking the recipe it depends on", async () => {
    const exists = recipe("notes-exist", {
      check: async (ctx) => ((await ctx.files.exists("a.txt")) ? pass() : fail({ message: "a.txt is gone" })),
    });
    const noOld = recipe("no-old-docs", {
      dependsOn: ["notes-exist"],
      check: async (ctx) => ((await ctx.files.glob("docs/old.md")).length === 0 ? pass() : fail({ message: "old docs present" })),
      fix: (ctx) => {
        ctx.changes.delete("docs/old.md");
        ctx.changes.delete("a.txt"); // collateral damage
        return { title: "Remove old docs", body: "b" };
      },
    });
    const result = await generateFix(options([exists, noOld], "no-old-docs"));
    expect(result).toMatchObject({ status: "rejected" });
    expect((result as { reason: string }).reason).toMatch(/its dependency "notes-exist" reports fail instead of pass \(a\.txt is gone\)/);
  });

  test.each([
    [
      "throws",
      () => {
        throw new Error("kaput");
      },
      /The fix threw: kaput/,
    ],
    ["records nothing", () => ({ title: "t", body: "b" }), /empty change set/],
    [
      "changes nothing",
      (ctx: { changes: { write(p: string, c: string): void } }) => {
        ctx.changes.write("a.txt", "a\n");
        return { title: "t", body: "b" };
      },
      /unchanged/,
    ],
    [
      "escapes the repository",
      (ctx: { changes: { write(p: string, c: string): void } }) => {
        ctx.changes.write("../../etc/cron.d/x", "x");
        return { title: "t", body: "b" };
      },
      /leaves the repository root/,
    ],
    [
      "returns no title",
      (ctx: { changes: { write(p: string, c: string): void } }) => {
        ctx.changes.write("LICENSE", "x");
        return { title: "", body: "b" };
      },
      /non-empty title and body/,
    ],
    [
      "uses a missing template",
      async (ctx: { templates: { render(n: string): Promise<string> } }) => {
        await ctx.templates.render("nope.hbs");
        return { title: "t", body: "b" };
      },
      /Template not found: nope\.hbs/,
    ],
  ])("a fix that %s is rejected", async (_name, fix, reason) => {
    const result = await generateFix(options([hasLicense({ fix })], "license-exists"));
    expect(result.status).toBe("rejected");
    expect((result as { reason: string }).reason).toMatch(reason);
  });

  test("nothing to do when the recipe passes, has no fix, or cannot be evaluated", async () => {
    const passing = await generateFix(options([hasLicense()], "license-exists", { content: new MemoryContent({ LICENSE: "x" }) }));
    expect(passing.status).toBe("not_failing");

    const noFix = await generateFix(options([hasLicense({ fix: undefined })], "license-exists"));
    expect(noFix.status).toBe("no_fix");

    const needsOrg = recipe("needs-org", { inputs: ["org"], check: () => fail({ message: "x" }), fix: () => ({ title: "t", body: "b" }) });
    expect((await generateFix(options([needsOrg], "needs-org"))).status).toBe("skipped");

    await expect(generateFix(options([hasLicense()], "ghost"))).rejects.toThrow(/Unknown recipe "ghost"/);
  });
});

describe("templates", () => {
  const source = mapTemplates({ "readme.md.hbs": "# {{repo.name}}\n\n{{description}}\n", "raw.hbs": "{{html}}" });

  test("renders with variables and tolerates a templates/ prefix", async () => {
    expect(await renderTemplate(source, "templates/readme.md.hbs", { repo: { name: "demo" }, description: "A & B" })).toBe(
      "# demo\n\nA & B\n",
    );
  });
  test("does not HTML-escape: templates produce files, not markup", async () => {
    expect(await renderTemplate(source, "raw.hbs", { html: "<b>&</b>" })).toBe("<b>&</b>");
  });
  test("a missing variable is an error, not an empty string", async () => {
    await expect(renderTemplate(source, "readme.md.hbs", { repo: { name: "demo" } })).rejects.toThrow(/"description" not defined/);
  });
  test("a missing template is an error", async () => {
    await expect(renderTemplate(source, "nope.hbs")).rejects.toThrow(/Template not found/);
    await expect(renderTemplate(undefined, "nope.hbs")).rejects.toThrow(/Template not found/);
    await expect(renderTemplate(source, "../secrets")).rejects.toThrow(/Invalid template name/);
  });
});
