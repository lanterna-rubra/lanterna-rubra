import { afterEach, describe, expect, test } from "bun:test";

import { FakeAzureDevOps, selfSignedCertificate } from "../src/fake/index.ts";
import { authorizationFor, AzureDevOpsProvider, clientAssertion, servicePrincipal } from "../src/index.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const item of cleanup.splice(0)) await item();
});

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET = "the-secret-of-the-principal";
const service = (options: ConstructorParameters<typeof FakeAzureDevOps>[0] = {}) => {
  const fake = new FakeAzureDevOps({
    organization: "contoso",
    project: "acme",
    principals: { [CLIENT]: { name: "engine", tenantId: TENANT, secret: SECRET, write: true } },
    ...options,
  }).start();
  cleanup.push(() => fake.stop());
  return fake;
};
const tokenRequests = (fake: FakeAzureDevOps) => fake.requests.filter((line) => line.includes("/oauth2/v2.0/token")).length;
const failure = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("a service principal of Microsoft Entra ID", () => {
  test("its token is asked for once, kept, and sent as a bearer", async () => {
    const fake = service();
    fake.addRepository({ name: "billing", files: { "README.md": "# billing\n" } });
    const credential = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, authority: fake.loginUrl });
    expect(credential.expiresAt()).toBeUndefined();
    const provider = new AzureDevOpsProvider({ organization: "contoso", project: "acme", credential, baseUrl: fake.url });

    const repositories: string[] = [];
    for await (const page of provider.listRepositories()) repositories.push(...page.map((repository) => repository.fullName));
    expect(repositories).toEqual(["acme/billing"]);
    await provider.getRepository("acme/billing");
    expect(tokenRequests(fake)).toBe(1);

    const token = await credential.token();
    expect(authorizationFor(token)).toBe(`Bearer ${token}`);
    expect(fake.issued).toHaveLength(1);
    expect(tokenRequests(fake)).toBe(1);
  });

  test("several requests at once wait for one answer", async () => {
    const fake = service();
    const credential = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, authority: fake.loginUrl });
    const tokens = await Promise.all([credential.token(), credential.token(), credential.token()]);
    expect(new Set(tokens).size).toBe(1);
    expect(tokenRequests(fake)).toBe(1);
  });

  test("a token is renewed before it runs out, and not sooner", async () => {
    const fake = service({ tokenSeconds: 3600 });
    let now = Date.parse("2026-12-21T10:00:00Z");
    const credential = servicePrincipal({
      tenantId: TENANT,
      clientId: CLIENT,
      clientSecret: SECRET,
      authority: fake.loginUrl,
      now: () => now,
    });
    const first = await credential.token();
    expect(credential.expiresAt()).toBe("2026-12-21T11:00:00.000Z");

    now += 54 * 60_000;
    expect(await credential.token()).toBe(first);
    expect(tokenRequests(fake)).toBe(1);

    // Less than five minutes are left: nothing is sent with a token that may run out on the way.
    now += 2 * 60_000;
    const second = await credential.token();
    expect(second).not.toBe(first);
    expect(credential.expiresAt()).toBe("2026-12-21T11:56:00.000Z");
    expect(tokenRequests(fake)).toBe(2);
  });

  test("what a worker is handed is the principal's token, with the time it runs out", async () => {
    const fake = service();
    const credential = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, authority: fake.loginUrl });
    const provider = new AzureDevOpsProvider({ organization: "contoso", project: "acme", credential, baseUrl: fake.url });
    const handed = await provider.mintToken("acme/billing");
    expect(handed.token).toBe(await credential.token());
    expect(handed.expiresAt).toBe(credential.expiresAt() as string);
    expect(Date.parse(handed.expiresAt as string) - Date.now()).toBeLessThanOrEqual(3_600_000);
  });

  test("a token that ran out is refused by the service, as a personal one is", async () => {
    const fake = service();
    fake.addRepository({ name: "billing", files: { "README.md": "# billing\n" } });
    const credential = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, authority: fake.loginUrl });
    const provider = new AzureDevOpsProvider({ organization: "contoso", project: "acme", credential, baseUrl: fake.url });
    expect(await provider.getRepository("acme/billing")).not.toBeNull();
    fake.expireTokens();
    expect(await failure(() => provider.getRepository("acme/billing"))).toContain("401");
  });

  test("it signs in with a certificate in place of a secret", async () => {
    const pair = selfSignedCertificate();
    const fake = service({ principals: { [CLIENT]: { name: "engine", tenantId: TENANT, certificate: pair.certificate, write: true } } });
    fake.addRepository({ name: "billing", files: { "README.md": "# billing\n" } });
    const credential = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, certificate: pair.withKey, authority: fake.loginUrl });
    const provider = new AzureDevOpsProvider({ organization: "contoso", project: "acme", credential, baseUrl: fake.url });
    expect((await provider.getRepository("acme/billing"))?.fullName).toBe("acme/billing");

    // Another certificate's key signs nothing the directory accepts.
    const other = servicePrincipal({
      tenantId: TENANT,
      clientId: CLIENT,
      certificate: selfSignedCertificate().withKey,
      authority: fake.loginUrl,
    });
    expect(await failure(() => other.token())).toBe(
      "Microsoft Entra ID gave the Azure DevOps service principal no token: AADSTS700027: Client assertion failed signature validation.",
    );
  });

  test("the statement a certificate signs names the principal, the directory's endpoint and a few minutes", () => {
    const pair = selfSignedCertificate();
    const now = Date.parse("2026-12-21T10:00:00Z");
    const assertion = clientAssertion({
      clientId: CLIENT,
      audience: "https://login.example/tenant/oauth2/v2.0/token",
      certificate: pair.withKey,
      now,
    });
    const [header, claims] = assertion
      .split(".")
      .slice(0, 2)
      .map((part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>);
    expect(header).toMatchObject({ alg: "PS256", typ: "JWT" });
    expect(typeof header?.["x5t#S256"]).toBe("string");
    expect(header?.["x5t"]).toBeUndefined();
    expect(claims).toMatchObject({
      aud: "https://login.example/tenant/oauth2/v2.0/token",
      iss: CLIENT,
      sub: CLIENT,
      nbf: now / 1000 - 60,
      exp: now / 1000 + 300,
    });
    expect(assertion).not.toContain("PRIVATE KEY");
  });

  test("what is wrong is said in words, and never with the secret", async () => {
    const fake = service();
    const wrong = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: "not-the-secret-at-all", authority: fake.loginUrl });
    const said = await failure(() => wrong.token());
    expect(said).toBe(
      "Microsoft Entra ID gave the Azure DevOps service principal no token: AADSTS7000215: Invalid client secret provided.",
    );
    expect(said).not.toContain("not-the-secret-at-all");

    const unknown = servicePrincipal({ tenantId: TENANT, clientId: "nobody", clientSecret: SECRET, authority: fake.loginUrl });
    expect(await failure(() => unknown.token())).toContain("AADSTS700016");
    const elsewhere = servicePrincipal({ tenantId: "another-directory", clientId: CLIENT, clientSecret: SECRET, authority: fake.loginUrl });
    expect(await failure(() => elsewhere.token())).toContain("AADSTS700016");

    // A failure is not kept: the next request asks again.
    const before = tokenRequests(fake);
    await failure(() => wrong.token());
    expect(tokenRequests(fake)).toBe(before + 1);

    const unreachable = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, authority: "http://127.0.0.1:1" });
    expect(await failure(() => unreachable.token())).toStartWith(
      "Microsoft Entra ID could not be reached for the token of the Azure DevOps service principal",
    );
  });

  test("a secret or a certificate: one of them, and a certificate with its key", () => {
    const pair = selfSignedCertificate();
    expect(() => servicePrincipal({ tenantId: TENANT, clientId: CLIENT })).toThrow("one of them, not both");
    expect(() => servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, certificate: pair.withKey })).toThrow(
      "one of them, not both",
    );
    const sign = (certificate: string) => () => clientAssertion({ clientId: CLIENT, audience: "x", certificate, now: Date.now() });
    expect(sign(pair.certificate)).toThrow("has to hold its private key");
    expect(sign(pair.withKey.replace(pair.certificate, ""))).toThrow("holds no certificate");
    expect(sign("nothing of the kind")).toThrow("holds no certificate");
  });

  test("a principal that may not write is told so by the service, as a token is", async () => {
    const fake = service({ principals: { [CLIENT]: { name: "engine", tenantId: TENANT, secret: SECRET } } });
    fake.addRepository({ name: "billing", files: { "README.md": "# billing\n" } });
    const credential = servicePrincipal({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, authority: fake.loginUrl });
    const provider = new AzureDevOpsProvider({ organization: "contoso", project: "acme", credential, baseUrl: fake.url });
    expect((await provider.writeAccess()).granted).toBe(false);
  });
});
