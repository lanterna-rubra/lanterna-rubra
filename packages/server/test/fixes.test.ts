import { describe, expect, test } from "bun:test";

import { ProviderError } from "@lanterna-rubra/core";

import type { ProviderKit } from "../src/deps.ts";
import { branchFor, changeSetLimits, inert, pullRequestText, readFooter } from "../src/remediation/fixes.ts";
import { Pacer } from "../src/run/broker.ts";
import { kitsByProvider } from "../src/wiring.ts";

describe("text made inert for a pull request", () => {
  test("it neither begins a comment nor ends one, in either of the ways a comment ends", () => {
    const text = inert("before <!-- inside --> between --!> after");
    expect(text).not.toContain("<!--");
    expect(text).not.toContain("-->");
    expect(text).not.toContain("--!>");
    expect(text).not.toMatch(/[<>]/);
    expect(text).toBe("before &lt;\\!-- inside --\\&gt; between --!\\&gt; after");
  });

  test("it mentions nobody, refers to no issue and closes none", () => {
    const text = inert("thanks @alice, see #12, fixes #13");
    expect(text).not.toContain("@alice");
    expect(text).not.toMatch(/#\d/);
    expect(text).not.toMatch(/fixes #/);
  });
});

describe("the branch of a recipe's fix", () => {
  test("a recipe of the control repo has its id; a package's has its namespace, two dashes, and its id", () => {
    expect(branchFor("has-license")).toBe("lanterna-rubra/has-license");
    expect(branchFor("docs.readme-exists")).toBe("lanterna-rubra/docs--readme-exists");
    // No id has two dashes in a row, so no two recipes share a branch; and none ends as a lock file does.
    expect(branchFor("docs.lock")).toBe("lanterna-rubra/docs--lock");
  });
});

describe("what a provider guards, and what a connection has of it", () => {
  const remediation = { maxFiles: 10, maxChangeSetMb: 1, forbiddenPaths: ["secrets/**"] } as Parameters<typeof changeSetLimits>[0];

  test("a guarded path is refused where the connection may not change it, and nowhere else", () => {
    const github = [".github/workflows/"];
    expect(changeSetLimits(remediation, { paths: github, allowed: false }).forbidden?.(".github/workflows/ci.yml")).toContain(
      "workflow files",
    );
    expect(changeSetLimits(remediation, { paths: github, allowed: true }).forbidden?.(".github/workflows/ci.yml")).toBeUndefined();
    expect(changeSetLimits(remediation, { paths: github, allowed: false }).forbidden?.(".github/CODEOWNERS")).toBeUndefined();
    // A provider that guards nothing: the same file is a file like any other.
    expect(changeSetLimits(remediation, { paths: [], allowed: false }).forbidden?.(".github/workflows/ci.yml")).toBeUndefined();
    expect(changeSetLimits(remediation, { paths: [], allowed: false }).forbidden?.("secrets/a")).toContain("forbiddenPaths");
  });
});

describe("a pull request's text, by how long a body the provider takes", () => {
  const text = (maxBody: number | undefined, body: string) =>
    pullRequestText({
      attempt: {
        id: 7,
        recipe_id: "docs.readme-exists",
        recipe_version: "1.0.0",
        title: "Add a README",
        body,
        finding_message: "There is no README.",
        finding_evidence: [],
        change_set_hash: "sha256:abc",
      },
      files: [{ path: "README.md", action: "create" }],
      recipe: { title: "A README exists", description: "Every repository says what it is." },
      remediation: { titlePrefix: "[lanterna-rubra]", exemptionHelp: "" },
      ...(maxBody === undefined ? {} : { maxBody }),
    });

  test("a long body is one piece, as it was", () => {
    const made = text(undefined, "It adds one.");
    expect(made.rest).toBeUndefined();
    expect(made).toEqual(text(60_000, "It adds one."));
    expect(made.body).toContain("## If this change is not wanted");
  });

  test("what fits a short body is not divided", () => {
    const made = text(4000, "It adds one.");
    expect(made.rest).toBeUndefined();
    expect(made.body).toBe(text(undefined, "It adds one.").body);
  });

  test("what does not fit goes on in a comment: whole sections, the footer kept, nothing lost", () => {
    const long = "A long explanation. ".repeat(300);
    const made = text(4000, long);
    expect(made.body.length).toBeLessThanOrEqual(4000);
    expect(readFooter(made.body)).toEqual({ recipe: "docs.readme-exists", version: "1.0.0", changeSet: "sha256:abc", attempt: 7 });
    expect(made.body).toContain("## What is wrong");
    expect(made.body).toContain("The rest is in the first comment.");
    expect(made.body).not.toContain("## What this pull request changes");
    expect(made.rest).toStartWith("## What this pull request changes");
    expect(made.rest).toContain(long.trim());
    expect(made.rest).toContain("## If this change is not wanted");
    // The footer is the pull request's, never the comment's.
    expect(readFooter(made.rest ?? "")).toBeUndefined();
  });

  test("a first section that is too long by itself is shortened in the body and whole in the comment", () => {
    const made = pullRequestText({
      attempt: {
        id: 7,
        recipe_id: "r",
        recipe_version: "1.0.0",
        title: "t",
        body: "b",
        finding_message: "m".repeat(1900),
        finding_evidence: Array.from({ length: 20 }, (_, index) => ({ path: `src/file-${index}.ts`, detail: "d".repeat(300) })),
        change_set_hash: "sha256:abc",
      },
      files: [],
      recipe: { title: "t" },
      remediation: { titlePrefix: "", exemptionHelp: "" },
      maxBody: 1000,
    });
    expect(made.body.length).toBeLessThanOrEqual(1000);
    expect(readFooter(made.body)?.attempt).toBe(7);
    expect(made.rest).toStartWith("## What is wrong");
  });
});

describe("kits by provider", () => {
  const kit = (name: string, extra: Partial<ProviderKit> = {}): ProviderKit => ({
    provider: () => {
      throw new Error(name);
    },
    fetchContent: () => Promise.reject(new Error(name)),
    traits: () => ({ guardedPaths: [name], pullRequestBodyLimit: 1, fileModes: true, labels: "listed" }),
    ...extra,
  });
  const kits = kitsByProvider({
    github: kit("github", { contentCost: () => 6 }),
    "azure-devops": kit("azure", { contentBudget: () => 120 }),
  });
  const connection = (provider: string) => ({ id: "c", provider, organization: "acme" });

  test("a connection is served by the kit of its provider", () => {
    expect(kits.traits(connection("github")).guardedPaths).toEqual(["github"]);
    expect(kits.traits(connection("azure-devops")).guardedPaths).toEqual(["azure"]);
    expect(() => kits.provider(connection("azure-devops"))).toThrow("azure");
    expect(kits.contentCost?.(connection("github"))).toBe(6);
    expect(kits.contentCost?.(connection("azure-devops"))).toBe(1);
    expect(kits.contentBudget?.(connection("github"))).toBeUndefined();
    expect(kits.contentBudget?.(connection("azure-devops"))).toBe(120);
  });

  test("a provider with no kit is refused where it is used, by name", () => {
    expect(() => kits.traits(connection("gitlab"))).toThrow(ProviderError);
    expect(() => kits.traits(connection("gitlab"))).toThrow(/"gitlab", which this server does not support/);
    expect(() => kits.traits(connection("constructor"))).toThrow(ProviderError);
  });
});

describe("the pacer, with a budget that is a connection's own", () => {
  test("a connection is paced by its own budget where it has one, and by the installation's where not", () => {
    let now = 0;
    const pacer = new Pacer(600, () => now);
    // The installation's: 600 a minute, a quarter of a minute at most held.
    for (let index = 0; index < 150; index++) expect(pacer.take("github", 1)).toBeUndefined();
    expect(pacer.take("github", 1)?.getTime()).toBe(100);
    // Its own: 60 a minute, so fifteen at once and then one a second.
    for (let index = 0; index < 15; index++) expect(pacer.take("azure", 1, 60)).toBeUndefined();
    expect(pacer.take("azure", 1, 60)?.getTime()).toBe(1000);
    now = 1000;
    expect(pacer.take("azure", 1, 60)).toBeUndefined();
    // None at all where the kit says so.
    for (let index = 0; index < 1000; index++) expect(pacer.take("free", 1, 0)).toBeUndefined();
  });
});
