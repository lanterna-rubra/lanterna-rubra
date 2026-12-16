import { testRecipe } from "@lanterna-rubra/sdk/testing";

const templates = { templates: "../templates" };

testRecipe(
  "readme-exists.yml",
  {
    "passes with README.md": { files: { "README.md": "# x" }, expect: "pass" },
    "passes with another README format": { files: { "README.rst": "x" }, expect: "pass" },
    "a README in a subdirectory does not count": { files: { "docs/README.md": "# x" }, expect: "fail" },
    "fails without one and adds a starter README": {
      files: { "main.go": "package main" },
      expect: "fail",
      message: /^No README found at the repository root/,
      repo: { name: "billing-api" },
      fix: { files: { "README.md": /^# billing-api\n\n> \*\*TODO:\*\*/ } },
    },
  },
  templates,
);

testRecipe("license-exists.yml", {
  "passes with LICENSE": { files: { LICENSE: "MIT" }, expect: "pass" },
  "passes with LICENSE.md": { files: { "LICENSE.md": "MIT" }, expect: "pass" },
  "passes with the British spelling": { files: { "LICENCE.txt": "MIT" }, expect: "pass" },
  "passes with COPYING": { files: { COPYING: "GPL" }, expect: "pass" },
  "fails without one": { files: { "README.md": "x" }, expect: "fail", message: /^No license file found/ },
  "a license in a subdirectory does not count": { files: { "vendor/x/LICENSE": "MIT" }, expect: "fail" },
});

testRecipe(
  "gitignore-exists.yml",
  {
    passes: { files: { ".gitignore": "dist/" }, expect: "pass" },
    "fails without one and adds a minimal .gitignore": {
      files: { "README.md": "x" },
      expect: "fail",
      message: "No .gitignore found at the repository root.",
      fix: { files: { ".gitignore": /^# Operating system\n\.DS_Store\n[\s\S]*\.env\n/ } },
    },
  },
  templates,
);

testRecipe("security-policy-exists.yml", {
  "passes at the root": { files: { "SECURITY.md": "x" }, expect: "pass" },
  "passes under .github": { files: { ".github/SECURITY.md": "x" }, expect: "pass" },
  "passes under docs": { files: { "docs/SECURITY.md": "x" }, expect: "pass" },
  "fails without one": { files: { "README.md": "x" }, expect: "fail", message: /^No SECURITY\.md found/ },
});

testRecipe("ci-workflow-exists.yml", {
  "passes with a GitHub Actions workflow": { files: { ".github/workflows/ci.yml": "on: push" }, expect: "pass" },
  "passes with a .yaml workflow": { files: { ".github/workflows/build.yaml": "on: push" }, expect: "pass" },
  "passes with Azure Pipelines": { files: { "azure-pipelines.yml": "trigger: [main]" }, expect: "pass" },
  "passes with an .azure-pipelines directory": { files: { ".azure-pipelines/ci.yml": "trigger: [main]" }, expect: "pass" },
  "an empty workflows directory does not count": { files: { ".github/workflows/README.md": "x" }, expect: "fail" },
  "fails without one": { files: { "README.md": "x" }, expect: "fail", message: /^No CI pipeline definition found/ },
});

testRecipe("default-branch-protected.yml", {
  "passes when the default branch is protected": { settings: { defaultBranch: { name: "main", protected: true } }, expect: "pass" },
  "fails when it is not": {
    settings: { defaultBranch: { name: "main", protected: false } },
    expect: "fail",
    message: /^The default branch is not protected\./,
    evidence: [{ detail: "defaultBranch.protected is false, expected true" }],
  },
  "fails when the provider reports no protection at all": { settings: {}, expect: "fail" },
});

testRecipe("default-branch-requires-review.yml", {
  "passes with one required approval": {
    settings: { defaultBranch: { protected: true, requiredApprovals: 1 } },
    deps: { "default-branch-protected": { status: "pass" } },
    expect: "pass",
  },
  "fails when no approval is required": {
    settings: { defaultBranch: { protected: true, requiredApprovals: 0 } },
    deps: { "default-branch-protected": { status: "pass" } },
    expect: "fail",
    message: /does not require 1 approving review/,
  },
  "the number of approvals is a parameter": {
    settings: { defaultBranch: { protected: true, requiredApprovals: 1 } },
    deps: { "default-branch-protected": { status: "pass" } },
    params: { minApprovals: 2 },
    expect: "fail",
    message: /does not require 2 approving review/,
  },
  "is blocked while the branch is unprotected": {
    settings: { defaultBranch: { protected: false } },
    deps: { "default-branch-protected": { status: "fail" } },
    expect: "blocked",
  },
});

testRecipe("default-branch-name.yml", {
  "passes for main": { settings: { defaultBranch: { name: "main" } }, expect: "pass" },
  "fails for master": { settings: { defaultBranch: { name: "master" } }, expect: "fail", message: /is not named "main"/ },
  "the expected name is a parameter": { settings: { defaultBranch: { name: "trunk" } }, params: { name: "trunk" }, expect: "pass" },
});

testRecipe("repo-has-description.yml", {
  "passes with a description": { settings: { description: "Billing API" }, expect: "pass" },
  "fails without one": { settings: {}, expect: "fail", message: /^The repository has no description\./ },
  "a blank description does not count": { settings: { description: "   " }, expect: "fail" },
});
