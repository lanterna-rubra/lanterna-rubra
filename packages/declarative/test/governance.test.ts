import { describe, expect, test } from "bun:test";

import { defineRecipe } from "@lanterna-rubra/core/model";
import { z } from "zod";

import { parseExemptions, parsePolicies, validateGovernance } from "../src/index.ts";

const HEAD = "apiVersion: lanterna-rubra/v1\n";

describe("the Policy kind", () => {
  test("a document becomes a policy; several documents in a file become several", () => {
    const { policies, issues } = parsePolicies(
      `${HEAD}kind: Policy
metadata:
  name: baseline
spec:
  recipes:
    - id: readme-exists
      enforcement: enforced
---
${HEAD}kind: Policy
metadata: { name: services, priority: 20, description: Things that run. }
spec:
  selector:
    attributes: { topics: [service, worker], tier: 1 }
    exclude: [{ repo: "github:acme/sandbox-*" }]
  recipes:
    - { id: readme-exists, enforcement: advisory, weight: 3, params: { sections: [Runbook] }, fix: { mode: auto } }
    - { id: license-exists, enforcement: off }
`,
      "policies/all.yml",
    );
    expect(issues).toEqual([]);
    expect(policies).toEqual([
      {
        name: "baseline",
        priority: 0,
        selector: {},
        recipes: [{ id: "readme-exists", enforcement: "enforced" }],
        file: "policies/all.yml",
      },
      {
        name: "services",
        priority: 20,
        description: "Things that run.",
        selector: { attributes: { topics: ["service", "worker"], tier: 1 }, exclude: [{ repo: "github:acme/sandbox-*" }] },
        recipes: [
          { id: "readme-exists", enforcement: "advisory", weight: 3, params: { sections: ["Runbook"] }, fixMode: "auto" },
          { id: "license-exists", enforcement: "off" },
        ],
        file: "policies/all.yml",
      },
    ]);
  });

  test("what is wrong is reported with file, line and path, and the rest of the file is still read", () => {
    const { policies, issues } = parsePolicies(
      `${HEAD}kind: Policy
metadata: { name: ok }
spec:
  recipes: [{ id: a, enforcement: enforced }]
---
${HEAD}kind: Policy
metadata: { name: Not_Ok, priority: -1 }
spec:
  selector: { atributes: { tier: 1 } }
  recipes:
    - { id: a, enforcement: maybe, weight: 0 }
---
{ not: [yaml
`,
      "policies/p.yml",
    );
    expect(policies.map((policy) => policy.name)).toEqual(["ok"]);
    const messages = issues.map((issue) => issue.message);
    expect(messages.filter((message) => message.startsWith("policies/p.yml:9 metadata.name")).length).toBe(1);
    expect(messages.some((message) => message.includes("metadata.priority"))).toBe(true);
    expect(messages.some((message) => message.includes("spec.selector.atributes: unknown field"))).toBe(true);
    expect(messages.some((message) => message.includes("spec.recipes[0].enforcement"))).toBe(true);
    expect(messages.some((message) => message.includes("spec.recipes[0].weight"))).toBe(true);
    expect(issues.every((issue) => issue.severity === "error" && issue.code === "invalid_policy" && issue.file === "policies/p.yml")).toBe(
      true,
    );
    expect(issues.length).toBeGreaterThanOrEqual(6);
  });
});

describe("the Exemption kind", () => {
  test("an exemption names its repositories or selects them, and has an identity of its own when it is not given one", () => {
    const { exemptions, issues } = parseExemptions(
      `${HEAD}kind: Exemption
spec:
  recipe: license-exists
  repos: ["github:acme/docs", "github:acme/site-*"]
  reason: Not distributed.
  ticket: PLAT-1
  expires: 2027-03-31
---
${HEAD}kind: Exemption
metadata: { name: fixtures }
spec:
  recipe: readme-exists
  repos: { attributes: { kind: fixture } }
  reason: Test data.
  permanent: true
`,
      "exemptions/e.yml",
    );
    expect(issues).toEqual([]);
    expect(exemptions).toMatchObject([
      {
        recipe: "license-exists",
        repos: ["github:acme/docs", "github:acme/site-*"],
        reason: "Not distributed.",
        ticket: "PLAT-1",
        expires: "2027-03-31",
        permanent: false,
      },
      { id: "fixtures", recipe: "readme-exists", repos: { attributes: { kind: "fixture" } }, permanent: true },
    ]);
    expect(exemptions[0]?.id).toMatch(/^x-[0-9a-f]{12}$/);
    // The identity is what is exempted: another reason and another date are the same exemption.
    const edited = parseExemptions(
      `${HEAD}kind: Exemption\nspec:\n  recipe: license-exists\n  repos: ["github:acme/site-*", "github:acme/docs"]\n  reason: Still not distributed.\n  expires: 2027-06-30\n`,
    );
    expect(edited.exemptions[0]?.id).toBe(exemptions[0]?.id as string);
  });

  test("an end is required, and only one kind of end", () => {
    const text = (rest: string) => `${HEAD}kind: Exemption\nspec:\n  recipe: a\n  repos: ["github:acme/x"]\n  reason: r\n${rest}`;
    const problems = (rest: string) => parseExemptions(text(rest), "e.yml").issues.map((issue) => issue.message);
    expect(problems("")).toEqual(["e.yml:1 spec.expires: required — an exemption ends on a date, unless it says permanent: true"]);
    expect(problems("  expires: 2027-02-30\n")[0]).toContain('"2027-02-30" is not a date');
    expect(problems("  expires: 2027-03-31\n  permanent: true\n")[0]).toContain("permanent");
    expect(problems("  permanent: true\n")).toEqual([]);
  });
});

describe("policies and exemptions against a catalog", () => {
  const recipe = (id: string, extra: Record<string, unknown> = {}) =>
    defineRecipe({
      id,
      version: "1.0.0",
      title: id,
      description: id,
      severity: "medium",
      check: async () => ({ status: "pass" }),
      ...extra,
    } as never);
  const recipes = [recipe("a"), recipe("b", { dependsOn: ["a"] }), recipe("c", { params: z.object({ n: z.number().default(1) }) })];
  const rules = { recipes, maxExemptionDays: 180, today: "2027-01-01" };
  const policy = (name: string, priority: number, entries: Array<Record<string, unknown>>) =>
    ({ name, priority, selector: {}, recipes: entries }) as never;
  const codes = (policies: unknown[], exemptions: unknown[] = []) =>
    validateGovernance(policies as never, exemptions as never, rules).map((issue) => `${issue.severity} ${issue.code}`);

  test("a sound set has nothing to report", () => {
    expect(
      codes([
        policy("base", 0, [
          { id: "a", enforcement: "enforced" },
          { id: "b", enforcement: "advisory" },
          { id: "c", enforcement: "enforced", params: { n: 2 } },
        ]),
        // The same recipe at another priority is how policies are meant to be layered.
        policy("strict", 10, [{ id: "b", enforcement: "enforced" }]),
      ]),
    ).toEqual([]);
  });

  test("each kind of mistake has its code", () => {
    expect(codes([policy("p", 0, [{ id: "nope", enforcement: "enforced" }])])).toEqual(["error unknown_recipe"]);
    expect(codes([policy("p", 0, [{ id: "c", enforcement: "enforced", params: { n: "two" } }])])).toEqual(["error invalid_params"]);
    expect(codes([policy("p", 0, [{ id: "a", enforcement: "enforced", params: { n: 1 } }])])).toEqual(["error invalid_params"]);
    expect(
      codes([
        policy("p", 0, [
          { id: "a", enforcement: "off" },
          { id: "b", enforcement: "enforced" },
        ]),
      ]),
    ).toEqual(["error dependency_off"]);
    expect(codes([policy("p", 5, [{ id: "a", enforcement: "enforced" }]), policy("q", 5, [{ id: "a", enforcement: "advisory" }])])).toEqual(
      ["error priority_tie"],
    );
    // The same priority is no tie when the two never speak of the same recipe.
    expect(codes([policy("p", 5, [{ id: "a", enforcement: "enforced" }]), policy("q", 5, [{ id: "c", enforcement: "advisory" }])])).toEqual(
      [],
    );
    expect(codes([policy("p", 0, [{ id: "a", enforcement: "enforced" }]), policy("p", 1, [{ id: "a", enforcement: "enforced" }])])).toEqual(
      ["error duplicate_policy"],
    );
  });

  test("auto mode for a recipe that has no fix is a warning: nothing breaks, and nothing will be opened", () => {
    const fixing = recipe("d", { fix: async () => ({ title: "t", body: "b" }) });
    const check = (entries: Array<Record<string, unknown>>) =>
      validateGovernance([policy("p", 0, entries)] as never, [], { ...rules, recipes: [...recipes, fixing] }).map(
        (issue) => `${issue.severity} ${issue.code} ${issue.message}`,
      );
    expect(check([{ id: "a", enforcement: "enforced", fixMode: "auto" }])).toEqual([
      'warning auto_without_fix policy "p" sets fix mode auto for recipe "a", which has no fix: nothing will be opened for it',
    ]);
    expect(check([{ id: "d", enforcement: "enforced", fixMode: "auto" }])).toEqual([]);
    expect(check([{ id: "a", enforcement: "enforced", fixMode: "manual" }])).toEqual([]);
    // Switched off, it says nothing about fixes.
    expect(check([{ id: "a", enforcement: "off", fixMode: "auto" }])).toEqual([]);
  });

  test("an exemption may run for the maximum and not a day longer; what has ended, or names nothing, is a warning", () => {
    const exemption = (id: string, fields: Record<string, unknown>) => ({
      id,
      recipe: "a",
      repos: [`github:acme/${id}`],
      reason: "r",
      permanent: false,
      ...fields,
    });
    expect(codes([], [exemption("on-the-limit", { expires: "2027-06-30" })])).toEqual([]);
    expect(codes([], [exemption("over", { expires: "2027-07-01" })])).toEqual(["error exemption_too_long"]);
    expect(codes([], [exemption("forever", { permanent: true })])).toEqual([]);
    expect(codes([], [exemption("past", { expires: "2026-12-31" })])).toEqual(["warning exemption_expired"]);
    expect(codes([], [exemption("ghost", { recipe: "gone", expires: "2027-02-01" })])).toEqual(["warning unknown_recipe"]);
    expect(codes([], [exemption("one", { expires: "2027-02-01" }), exemption("one", { expires: "2027-03-01" })])).toContain(
      "error duplicate_exemption",
    );
  });
});
