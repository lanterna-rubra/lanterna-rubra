import { expect, test } from "bun:test";

import { testRecipe } from "@lanterna-rubra/sdk/testing";

import recipe, { baseImage, isPinned } from "./recipe.ts";

testRecipe(recipe, {
  "passes when every base image has a version": { fixture: "fixtures/pinned", expect: "pass" },
  "fails on untagged and :latest images, in every Dockerfile": {
    fixture: "fixtures/unpinned",
    expect: "fail",
    message: /^3 base images are not pinned/,
    evidence: [
      { path: "Dockerfile", line: 1, detail: "node is not pinned to a version" },
      { path: "Dockerfile", line: 7, detail: "nginx:latest is not pinned to a version" },
      { path: "services/api/Dockerfile", line: 1 },
    ],
  },
  "does not apply to a repository without a Dockerfile": { fixture: "fixtures/no-dockerfile", expect: "not_applicable" },
});

test("helpers", () => {
  expect(baseImage("FROM --platform=linux/amd64 node:22 AS build")).toBe("node:22");
  expect(baseImage("RUN echo FROM")).toBeUndefined();
  expect(isPinned("node:22.11-slim")).toBe(true);
  expect(isPinned("localhost:5000/node")).toBe(false);
  expect(isPinned("node@sha256:abc")).toBe(true);
});
