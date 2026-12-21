import { expect, test } from "bun:test";

import { redactOutcome, redactText } from "../src/index.ts";

// Built at run time so that no credential-shaped literal sits in the repository.
const join = (...parts: string[]) => parts.join("");
const samples: Record<string, string> = {
  "GitHub personal token": join("ghp", "_", "a".repeat(36)),
  "GitHub server token": join("ghs", "_", "B1".repeat(18)),
  "GitHub fine-grained token": join("github", "_pat_", "11ABCDEFG0", "x".repeat(50)),
  "GitLab token": join("glpat", "-", "x".repeat(20)),
  "AWS access key id": join("AKIA", "IOSFODNN7EXAMPLE"),
  "Slack token": join("xoxb", "-123456789012-", "a".repeat(24)),
  "Stripe key": join("sk", "_live_", "a".repeat(24)),
  "Google API key": join("AIza", "S".repeat(35)),
  "Azure DevOps personal access token": join("a1B2".repeat(19), "AZ", "DO", "x9Yz"),
  "JSON web token": join("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "s".repeat(43)),
  "private key": join("-----BEGIN RSA ", "PRIVATE KEY-----\nMIIEow", "A".repeat(60), "\n-----END RSA ", "PRIVATE KEY-----"),
};

for (const [name, secret] of Object.entries(samples)) {
  test(`masks a ${name}`, () => {
    const out = redactText(`config.yml line 3: value ${secret} found`);
    expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED]");
    expect(out).toStartWith("config.yml line 3: value ");
  });
}

test("masks values assigned to secret-looking keys, and keeps the key", () => {
  expect(redactText('db_password = "hunter2hunter2"')).toBe('db_password = "[REDACTED]"');
  expect(redactText("API_KEY=abcdef123456")).toBe("API_KEY=[REDACTED]");
  expect(redactText("client-secret: s3cr3tvalue")).toBe("client-secret: [REDACTED]");
});

test("masks credentials in URLs and authorization headers", () => {
  expect(redactText("clone https://deploy:hunter2@git.example.com/x.git")).toBe("clone https://deploy:[REDACTED]@git.example.com/x.git");
  expect(redactText("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe("Authorization: Bearer [REDACTED]");
});

test("leaves ordinary evidence alone", () => {
  for (const text of [
    "README.md not found",
    "CODEOWNERS line 3: @acme/payments is not a team",
    "defaultBranch.requiredApprovals is 0, expected at least 1",
    "commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "the token input is documented in docs/tokens.md",
  ]) {
    expect(redactText(text)).toBe(text);
  }
});

test("is bounded: a huge or hostile string is cut, not scanned forever", () => {
  const started = performance.now();
  const out = redactText(`${"a=".repeat(400_000)}${"-----BEGIN PRIVATE KEY-----".repeat(5_000)}`);
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(out.length).toBeLessThanOrEqual(256 * 1024 + 20);
  expect(out).toEndWith("… [truncated]");
});

test("redacts every stored part of an outcome", () => {
  const secret = samples["GitHub personal token"] as string;
  const out = redactOutcome({
    recipeId: "x",
    message: `found ${secret}`,
    evidence: [{ path: ".env", line: 2, detail: `TOKEN=${secret}` }],
    error: { kind: "exception", message: `request with ${secret} failed` },
    logs: [{ level: "info", message: `using ${secret}`, fields: { header: `Bearer ${secret}`, nested: { list: [secret] } } }],
  });
  expect(JSON.stringify(out)).not.toContain(secret);
  expect(out.evidence[0]).toMatchObject({ path: ".env", line: 2 });
  expect(out.recipeId).toBe("x");
});
