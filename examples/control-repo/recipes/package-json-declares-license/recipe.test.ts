import { testRecipe } from "@lanterna-rubra/sdk/testing";

testRecipe("recipe.yml", {
  "passes when a license is declared": { fixture: "fixtures/declared", expect: "pass" },
  "fails without one; the fix adds the default and keeps the file's formatting": {
    fixture: "fixtures/missing",
    expect: "fail",
    message: 'package.json has no "license" field.',
    fix: { files: { "package.json": '{\n    "name": "missing",\n    "version": "1.0.0",\n    "license": "UNLICENSED"\n}\n' } },
  },
  "the license the fix writes is a parameter": {
    fixture: "fixtures/missing",
    expect: "fail",
    params: { license: "Apache-2.0" },
    fix: { files: { "package.json": /"license": "Apache-2\.0"/ } },
  },
  "does not apply without a package.json": { fixture: "fixtures/not-a-node-project", expect: "not_applicable" },
});
