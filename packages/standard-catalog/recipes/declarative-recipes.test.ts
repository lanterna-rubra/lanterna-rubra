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
