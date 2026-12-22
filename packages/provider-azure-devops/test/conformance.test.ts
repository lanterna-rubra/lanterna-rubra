import { type ConformanceEstate, providerConformance, writeConformance } from "@lanterna-rubra/core/conformance";

import { FakeAzureDevOps } from "../src/fake/index.ts";
import { AzureDevOpsProvider, personalAccessToken } from "../src/index.ts";

const ORGANIZATION = "contoso";

/** The suite's estate, expressed in a project: the estate's owner is the project's name. */
function fakeFor(estate: ConformanceEstate) {
  const fake = new FakeAzureDevOps({
    organization: ORGANIZATION,
    project: estate.owner,
    tokens: { "read-token": { name: "engine" }, "write-token": { name: "engine", write: true } },
  });
  for (const repository of estate.repositories) {
    fake.addRepository({
      name: repository.name,
      files: repository.files,
      // There is no archive: a repository that is put away is disabled.
      disabled: repository.archived,
      fork: repository.fork,
      empty: repository.empty,
    });
    if (repository.protected) fake.protect(repository.name, 1);
  }
  fake.members = estate.members;
  fake.teams = estate.teams;
  return fake.start();
}

providerConformance("Azure DevOps (personal access token)", async (estate) => {
  const fake = fakeFor(estate);
  const provider = new AzureDevOpsProvider({
    organization: ORGANIZATION,
    project: estate.owner,
    baseUrl: fake.url,
    pageSize: 4,
    credential: personalAccessToken("read-token"),
  });
  return {
    provider,
    lacks: ["topics", "description", "archive"],
    ownTeams: { [`${estate.owner} Team`]: [...estate.members].sort() },
    push: (name, changes) => fake.push(name, changes),
    rename: (from, to) => fake.rename(from, to),
    remove: (name) => fake.remove(name),
    close: () => fake.stop(),
  };
});

// The write side, against the stand-in: with the token that writes.
writeConformance("Azure DevOps (personal access token)", async () => {
  const fake = new FakeAzureDevOps({
    organization: ORGANIZATION,
    project: "acme",
    tokens: { "write-token": { name: "engine", write: true } },
    mergeChecks: 1,
  });
  fake.addRepository({ name: "api", files: { "README.md": "# api\n", "scripts/old.sh": "#!/bin/sh\n", "src/main.go": "package main\n" } });
  fake.start();
  const provider = new AzureDevOpsProvider({
    organization: ORGANIZATION,
    project: "acme",
    baseUrl: fake.url,
    credential: personalAccessToken("write-token"),
  });
  return {
    provider,
    repository: "acme/api",
    defaultBranch: "main",
    removable: "scripts/old.sh",
    branchPrefix: "lanterna-rubra/test-",
    close: () => fake.stop(),
  };
});
