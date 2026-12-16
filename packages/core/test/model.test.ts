import { describe, expect, test } from "bun:test";

import { defineRecipe, describeInvalidResult, fail, isRecipe, pass } from "../src/index.ts";
import { recipe } from "./helpers.ts";

const valid = {
  id: "readme-exists",
  version: "1.0.0",
  title: "Has a README",
  description: "The repository has a README.",
  severity: "medium" as const,
  check: () => pass(),
};

describe("defineRecipe", () => {
  test("normalizes defaults", () => {
    const r = defineRecipe(valid);
    expect(r.inputs).toEqual(["content"]);
    expect(r.dependsOn).toEqual([]);
    expect(r.network).toEqual([]);
    expect(r.tags).toEqual([]);
    expect(isRecipe(r)).toBe(true);
    expect(Object.isFrozen(r)).toBe(true);
  });

  test("is idempotent, so a recipe defined by another SDK copy can be re-validated", () => {
    const once = defineRecipe({ ...valid, dependsOn: ["a-b"], inputs: ["content", "org"] });
    const twice = defineRecipe(once as never);
    expect(twice).toEqual(once);
  });

  test.each([
    ["id", { id: "Readme_Exists" }, /field "id"/],
    ["id", { id: "-leading" }, /field "id"/],
    ["version", { version: "1.0" }, /field "version".*semantic version/],
    ["severity", { severity: "urgent" }, /field "severity".*critical, high, medium, low/],
    ["inputs", { inputs: ["content", "weather"] }, /field "inputs".*"weather"/],
    ["inputs", { inputs: [] }, /field "inputs"/],
    ["providers", { providers: ["gitlab"] }, /field "providers".*"gitlab"/],
    ["title", { title: " " }, /field "title"/],
    ["description", { description: undefined }, /field "description"/],
    ["dependsOn", { dependsOn: ["readme-exists"] }, /field "dependsOn".*itself/],
    ["dependsOn", { dependsOn: ["Bad Id"] }, /field "dependsOn"/],
    ["network", { network: ["https://example.com/x"] }, /field "network".*not a host name/],
    ["params", { params: { nope: true } }, /field "params".*safeParse/],
    ["check", { check: "nope" }, /field "check"/],
    ["fix", { fix: 42 }, /field "fix"/],
  ])("rejects an invalid %s and names the field", (_field, override, message) => {
    expect(() => defineRecipe({ ...valid, ...override } as never)).toThrow(message);
  });

  test("the error names the recipe", () => {
    expect(() => defineRecipe({ ...valid, severity: "x" } as never)).toThrow(/"readme-exists"/);
  });
});

describe("results", () => {
  test("pass and fail produce plain serializable data", () => {
    const p = pass({ data: { path: "CODEOWNERS" } });
    const f = fail({ message: "No README", evidence: [{ path: "README.md", detail: "missing" }] });
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
    expect(JSON.parse(JSON.stringify(f))).toEqual(f);
    expect(f.evidence).toHaveLength(1);
    expect(fail({ message: "x" }).evidence).toEqual([]);
  });

  test("fail() without a message throws", () => {
    expect(() => fail({} as never)).toThrow(/non-empty message/);
    expect(() => fail({ message: "  " })).toThrow(/non-empty message/);
  });

  test("describeInvalidResult", () => {
    expect(describeInvalidResult(pass())).toBeNull();
    expect(describeInvalidResult(fail({ message: "m" }))).toBeNull();
    expect(describeInvalidResult(undefined)).toMatch(/must return pass\(\) or fail\(\)/);
    expect(describeInvalidResult({ status: "blocked" })).toMatch(/only return "pass" or "fail"/);
    expect(describeInvalidResult({ status: "fail" })).toMatch(/needs a message/);
    expect(describeInvalidResult({ status: "fail", message: "m", evidence: [{}] })).toMatch(/detail/);
  });
});

test("the test helper builds valid recipes", () => {
  expect(recipe("a").id).toBe("a");
});
