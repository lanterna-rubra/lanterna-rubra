import { expect, test } from "bun:test";

import {
  directoryHash,
  exclusionReason,
  EXTRA_CERTIFICATES_VARIABLE,
  providerMetadataAttributes,
  type ProviderRepository,
  repoInfoOf,
  settingsHash,
  untrustedCertificate,
} from "../src/index.ts";

const repository: ProviderRepository = {
  id: "42",
  owner: "acme",
  name: "api",
  fullName: "acme/api",
  url: "https://github.com/acme/api",
  defaultBranch: "main",
  headSha: "abc",
  visibility: "private",
  archived: false,
  disabled: false,
  empty: false,
  fork: false,
  topics: ["payments", "go"],
  languages: ["Go"],
  properties: { tier: "1", archived: "spoofed" },
  createdAt: "2020-01-01T00:00:00Z",
  pushedAt: "2026-12-01T00:00:00Z",
  settings: {},
};

test("scope: archived, disabled, empty and forked repositories are excluded by default, each switchable", () => {
  expect(exclusionReason(repository)).toBeNull();
  expect(exclusionReason({ ...repository, archived: true })).toBe("archived");
  expect(exclusionReason({ ...repository, disabled: true })).toBe("disabled");
  expect(exclusionReason({ ...repository, empty: true })).toBe("empty");
  expect(exclusionReason({ ...repository, headSha: undefined })).toBe("empty");
  expect(exclusionReason({ ...repository, fork: true })).toBe("fork");
  expect(exclusionReason({ ...repository, fork: true }, { archived: true, disabled: true, empty: true, forks: false })).toBeNull();
});

test("attributes come from provider metadata; a custom property cannot replace a built-in one", () => {
  const attributes = providerMetadataAttributes.resolve(repository, { id: "github", organization: "acme" });
  expect(attributes).toEqual({
    tier: "1",
    archived: false,
    fork: false,
    connection: "github",
    org: "acme",
    created_at: "2020-01-01T00:00:00Z",
  });
  expect(repoInfoOf("github", repository, attributes)).toEqual({
    name: "api",
    fullName: "acme/api",
    provider: "github",
    visibility: "private",
    defaultBranch: "main",
    headSha: "abc",
    topics: ["go", "payments"],
    languages: ["Go"],
    attributes,
  });
});

test("snapshot hashes ignore order and case where they carry no meaning", () => {
  expect(directoryHash({ members: ["Bob", "alice"], teams: { Core: ["bob", "Alice"] } })).toBe(
    directoryHash({ members: ["alice", "bob"], teams: { core: ["alice", "bob"] } }),
  );
  expect(directoryHash({ members: ["alice"] })).not.toBe(directoryHash({ members: ["alice", "bob"] }));
  expect(settingsHash({ visibility: "private", defaultBranch: { name: "main", protected: true } })).toBe(
    settingsHash({ defaultBranch: { protected: true, name: "main" }, visibility: "private" }),
  );
  expect(settingsHash({ defaultBranch: { protected: true } })).not.toBe(settingsHash({ defaultBranch: { protected: false } }));
});

test("a certificate that is not trusted is told from a network that fails, and says what to give the process", () => {
  const inspected = Object.assign(new Error("self signed certificate in certificate chain"), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
  const said = untrustedCertificate(inspected, "https://api.github.com/rate_limit");
  expect(said).toContain("the certificate of api.github.com is not trusted (SELF_SIGNED_CERT_IN_CHAIN)");
  expect(said).toContain(EXTRA_CERTIFICATES_VARIABLE);
  // One that carries no code is known by what it says.
  expect(untrustedCertificate(new Error("unable to get local issuer certificate"), "https://ghe.example.com/api/v3")).toContain(
    "the certificate of ghe.example.com is not trusted",
  );
  // A refused connection, a name that does not resolve, a certificate that ran out: not this.
  for (const other of [
    Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" }),
    Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }),
    new Error("getaddrinfo ENOTFOUND"),
    "not an error at all",
    undefined,
  ])
    expect(untrustedCertificate(other, "https://api.github.com")).toBeUndefined();
});
