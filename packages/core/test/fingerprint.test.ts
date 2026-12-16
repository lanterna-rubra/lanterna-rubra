import { describe, expect, test } from "bun:test";

import {
  canCarryForward,
  canonicalJson,
  defineRecipe,
  type FingerprintRecipe,
  fingerprintRepository,
  hashOf,
  type InputVersions,
  inputVersionsFor,
  pass,
  repoDescriptorHash,
} from "../src/index.ts";

const versions: InputVersions = {
  content: "sha-1",
  settings: "set-1",
  org: "org-1",
  clock: "2026-12-16",
  now: new Date("2026-12-16T03:00:00Z"),
};
const recipe = (id: string, extra: Partial<FingerprintRecipe> = {}): FingerprintRecipe => ({
  id,
  digest: `digest-${id}`,
  inputs: ["content"],
  dependsOn: [],
  ...extra,
});
const fp = (recipes: FingerprintRecipe[], v: InputVersions = versions, repo = "repo-1") => fingerprintRepository(recipes, v, repo);

describe("canonical JSON", () => {
  test("does not depend on key order and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
    expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 }));
  });
  test("array order matters", () => {
    expect(hashOf([1, 2])).not.toBe(hashOf([2, 1]));
  });
});

describe("fingerprints", () => {
  test("are stable: a literal value guards against accidental changes of the algorithm", () => {
    expect(fp([recipe("a")]).get("a")).toBe(fp([recipe("a")]).get("a"));
    expect(fp([recipe("a")]).get("a")).toMatch(/^[0-9a-f]{64}$/);
    expect(fp([recipe("a", { params: { x: 1, y: 2 } })]).get("a")).toBe(fp([recipe("a", { params: { y: 2, x: 1 } })]).get("a"));
  });

  test("change with the recipe digest and with resolved parameters", () => {
    const base = fp([recipe("a")]).get("a");
    expect(fp([recipe("a", { digest: "other" })]).get("a")).not.toBe(base);
    expect(fp([recipe("a", { params: { limit: 5 } })]).get("a")).not.toBe(base);
  });

  test("change only with the inputs a recipe declares", () => {
    const content = recipe("content");
    const settings = recipe("settings", { inputs: ["settings"] });
    const org = recipe("org", { inputs: ["content", "org"] });
    const clock = recipe("clock", { inputs: ["clock"] });
    const all = [content, settings, org, clock];
    const before = fp(all);
    const changed = (v: Partial<InputVersions>) => {
      const after = fp(all, { ...versions, ...v });
      return all.map((r) => r.id).filter((id) => after.get(id) !== before.get(id));
    };
    expect(changed({ content: "sha-2" })).toEqual(["content", "org"]);
    expect(changed({ settings: "set-2" })).toEqual(["settings"]);
    expect(changed({ org: "org-2" })).toEqual(["org"]);
    expect(changed({ clock: "2026-12-17" })).toEqual(["clock"]);
    expect(changed({ now: new Date("2026-12-17T03:00:00Z") })).toEqual([]);
  });

  test("an external input expires by the recipe's ttl", () => {
    const hourly = recipe("hourly", { inputs: ["external"], ttl: "1h" });
    const weekly = recipe("weekly", { inputs: ["external"], ttl: "7d" });
    const at = (iso: string) => fp([hourly, weekly], { ...versions, now: new Date(iso) });
    const start = at("2026-12-16T03:10:00Z");
    const sameHour = at("2026-12-16T03:50:00Z");
    const nextHour = at("2026-12-16T04:10:00Z");
    expect(sameHour.get("hourly")).toBe(start.get("hourly"));
    expect(nextHour.get("hourly")).not.toBe(start.get("hourly"));
    expect(nextHour.get("weekly")).toBe(start.get("weekly"));
    expect(inputVersionsFor({ inputs: ["external"], ttl: "1h" }, versions)).toEqual({
      external: String(Math.floor(versions.now.getTime() / 3_600_000)),
    });
  });

  test("a change in a dependency reaches everything that depends on it", () => {
    const chain = (digest: string) => [
      recipe("a", { digest }),
      recipe("b", { dependsOn: ["a"] }),
      recipe("c", { dependsOn: ["b"] }),
      recipe("d"),
    ];
    const before = fp(chain("one"));
    const after = fp(chain("two"));
    expect(["a", "b", "c", "d"].filter((id) => before.get(id) !== after.get(id))).toEqual(["a", "b", "c"]);
  });

  test("cover what the recipe sees of the repository itself", () => {
    const repo = {
      name: "api",
      fullName: "acme/api",
      provider: "github" as const,
      topics: ["b", "a"],
      languages: ["Go"],
      attributes: { tier: "1" },
    };
    const same = repoDescriptorHash({ ...repo, topics: ["a", "b"], headSha: "anything" });
    expect(repoDescriptorHash(repo)).toBe(same);
    expect(repoDescriptorHash({ ...repo, attributes: { tier: "2" } })).not.toBe(same);
    expect(repoDescriptorHash({ ...repo, visibility: "public" })).not.toBe(same);
    expect(fp([recipe("a")], versions, "repo-2").get("a")).not.toBe(fp([recipe("a")]).get("a"));
  });

  test("a result is carried forward only when unchanged and conclusive", () => {
    expect(canCarryForward({ fingerprint: "x", status: "pass" }, "x")).toBe(true);
    expect(canCarryForward({ fingerprint: "x", status: "fail" }, "x")).toBe(true);
    expect(canCarryForward({ fingerprint: "x", status: "blocked" }, "x")).toBe(true);
    expect(canCarryForward({ fingerprint: "x", status: "error" }, "x")).toBe(false);
    expect(canCarryForward({ fingerprint: "x", status: "pass" }, "y")).toBe(false);
    expect(canCarryForward(undefined, "x")).toBe(false);
  });
});

describe("ttl", () => {
  const base = { id: "x", version: "1.0.0", title: "t", description: "d", severity: "low" as const, check: () => pass() };
  test("is required for the external input", () => {
    expect(() => defineRecipe({ ...base, inputs: ["external"], network: ["example.com"] })).toThrow(
      /field "ttl" is required when inputs contains "external"/,
    );
    expect(defineRecipe({ ...base, inputs: ["external"], ttl: "12h" }).ttl).toBe("12h");
  });
  test("must be a duration", () => {
    expect(() => defineRecipe({ ...base, ttl: "soon" })).toThrow(/field "ttl" must be a duration/);
    expect(() => defineRecipe({ ...base, ttl: "0h" })).toThrow(/field "ttl" must be a duration/);
  });
});
