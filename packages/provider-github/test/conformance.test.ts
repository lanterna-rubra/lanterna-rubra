import { generateKeyPairSync } from "node:crypto";

import { type ConformanceEstate, providerConformance } from "@lanterna-rubra/core/conformance";

import { FakeGitHub } from "../src/fake/index.ts";
import { GitHubProvider } from "../src/index.ts";

function fakeFor(estate: ConformanceEstate, appPublicKey?: string) {
  const fake = new FakeGitHub({ owner: estate.owner, appPublicKey });
  for (const repository of estate.repositories) {
    fake.addRepository({
      name: repository.name,
      files: repository.files,
      archived: repository.archived,
      fork: repository.fork,
      empty: repository.empty,
      topics: repository.topics,
      description: repository.description ?? null,
      properties: repository.properties,
      protection: repository.protected ? { requiredApprovals: 1 } : null,
    });
  }
  fake.members = estate.members;
  fake.teams = estate.teams;
  return fake.start();
}

// The whole suite twice: once as a GitHub App, whose tokens are minted and scoped, and once with a personal token.
providerConformance("GitHub (App)", async (estate) => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const fake = fakeFor(estate, publicKey);
  const provider = new GitHubProvider({
    owner: estate.owner,
    apiUrl: fake.url,
    pageSize: 4,
    auth: { kind: "app", appId: 12345, privateKey },
  });
  return {
    provider,
    push: (name, changes) => fake.push(name, changes),
    rename: (from, to) => fake.rename(from, to),
    remove: (name) => fake.remove(name),
    close: () => fake.stop(),
  };
});

providerConformance("GitHub (personal token)", async (estate) => {
  const fake = fakeFor(estate);
  const provider = new GitHubProvider({
    owner: estate.owner,
    apiUrl: fake.url,
    pageSize: 4,
    auth: { kind: "token", token: "fake-personal-token" },
  });
  return {
    provider,
    push: (name, changes) => fake.push(name, changes),
    rename: (from, to) => fake.rename(from, to),
    remove: (name) => fake.remove(name),
    close: () => fake.stop(),
  };
});
