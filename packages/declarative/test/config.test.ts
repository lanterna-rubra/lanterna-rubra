import { describe, expect, test } from "bun:test";

import {
  ConfigurationError,
  cronProblem,
  deepEqual,
  isValidCron,
  parseConfiguration,
  storedConfiguration,
  storedConfigurationOrNone,
} from "../src/index.ts";

const config = (cron: string) => `apiVersion: lanterna-rubra/v1\nkind: Config\nschedule:\n  cron: ${JSON.stringify(cron)}\n`;

describe("schedule.cron", () => {
  test("what the runtime can run is accepted: five fields, names, nicknames", () => {
    for (const cron of [
      "0 1 * * *",
      "*/15 2 * * 1-5",
      "0,30 1 1,15 * *",
      "0 1 * * MON",
      "0 1 * jan-mar *",
      "0 1 * * 7",
      "@daily",
      " 0 1 * * * ",
    ]) {
      expect(isValidCron(cron), cron).toBe(true);
      expect(parseConfiguration(config(cron)).schedule.cron, cron).toBe(cron);
    }
  });

  test("a value out of range is refused when the configuration is read, not when the scheduler starts", () => {
    for (const cron of ["61 * * * *", "0 24 * * *", "0 1 32 * *", "0 1 * 13 *", "0 1 * * 8", "*/0 * * * *", "5-1 * * * *"]) {
      expect(isValidCron(cron), cron).toBe(false);
      expect(() => parseConfiguration(config(cron)), cron).toThrow(ConfigurationError);
    }
  });

  test("the wrong number of fields is refused, and the message says what was expected", () => {
    expect(cronProblem("0 1 * *")).toContain("5");
    expect(cronProblem("0 1 * * * *")).toContain("5 fields");
    expect(cronProblem("nonsense")).toBeString();
    expect(cronProblem("")).toBeString();
    expect(cronProblem("0 1 * * *")).toBeUndefined();
    try {
      parseConfiguration(config("0 1 * *"), "lanterna-rubra.yml");
      throw new Error("accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).issues).toEqual([
        { path: "schedule.cron", message: expect.stringMatching(/^"0 1 \* \*" is not a cron expression: expected 5 /) },
      ]);
    }
  });
});

describe("deepEqual", () => {
  test("maps regardless of key order, sequences in order, types kept apart", () => {
    expect(deepEqual({ a: 1, b: [1, { c: null }] }, { b: [1, { c: null }], a: 1 })).toBe(true);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual(1, "1")).toBe(false);
    expect(deepEqual(null, undefined)).toBe(false);
    expect(deepEqual({ a: [] }, { a: {} })).toBe(false);
    expect(deepEqual("x", "x")).toBe(true);
  });

  test("a key that holds nothing is not the same as no key", () => {
    expect(deepEqual({ a: undefined }, {})).toBe(false);
    expect(deepEqual({ a: null }, {})).toBe(false);
    expect(deepEqual([1, undefined], [1])).toBe(false);
  });
});

describe("a configuration as a catalog version stores it", () => {
  const read = parseConfiguration("apiVersion: lanterna-rubra/v1\nkind: Config\nschedule:\n  cron: '0 3 * * *'\n");

  test("what this version stored is read as it is", () => {
    expect(storedConfiguration(structuredClone(read))).toEqual(read);
  });

  test("a field that has left the schema is left out, wherever it is: catalog.standard, which every version until 0.4 stored", () => {
    const stored = {
      ...structuredClone(read),
      catalog: { packages: [], standard: true },
      schedule: { ...read.schedule, once: "a field of some earlier version" },
      gone: { entirely: true },
    };
    expect(storedConfiguration(stored)).toEqual(read);
    // What was stored is not changed by reading it.
    expect(stored.catalog).toEqual({ packages: [], standard: true });
    // A file is another matter: there the field is refused, with what to do about it.
    expect(() => parseConfiguration("apiVersion: lanterna-rubra/v1\nkind: Config\ncatalog:\n  standard: true\n")).toThrow(
      /catalog\.standard/,
    );
  });

  test("what does not fit for another reason is still an error", () => {
    const broken = { ...structuredClone(read), catalog: { packages: [], standard: true }, schedule: { ...read.schedule, cron: 5 } };
    expect(() => storedConfiguration(broken)).toThrow();
    expect(storedConfigurationOrNone(broken)).toBeUndefined();
    expect(storedConfigurationOrNone(undefined)).toBeUndefined();
    expect(storedConfigurationOrNone({ ...structuredClone(read), catalog: { standard: false } })).toEqual(read);
  });
});

describe("a connection, by its provider", () => {
  const connection = (lines: string) =>
    `apiVersion: lanterna-rubra/v1\nkind: Config\nconnections:\n  - id: main\n${lines
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n")}\n`;
  const problems = (lines: string): string[] => {
    try {
      parseConfiguration(connection(lines));
      return [];
    } catch (error) {
      return (error as ConfigurationError).issues.map((issue) => `${issue.path}: ${issue.message}`);
    }
  };

  test("Azure DevOps: an organization and one project of it", () => {
    const read = parseConfiguration(connection("provider: azure-devops\norganization: acme\nproject: Payments Platform"));
    expect(read.connections).toEqual([
      {
        id: "main",
        provider: "azure-devops",
        organization: "acme",
        project: "Payments Platform",
        mode: "read-only",
        allowWorkflows: false,
      },
    ]);
    expect(problems("provider: azure-devops\norganization: acme")).toEqual([
      expect.stringMatching(/^connections\[0\]\.project: .*one project/),
    ]);
    expect(problems("provider: azure-devops\norganization: acme\nproject: a/b")).toEqual([expect.stringMatching(/project: .*no \//)]);
    expect(problems("provider: azure-devops\norganization: acme/payments\nproject: p")).toEqual([
      expect.stringMatching(/organization: .*organization alone/),
    ]);
  });

  test("what is one provider's is refused at the other, and the message says whose it is", () => {
    expect(problems("provider: azure-devops\norganization: acme\nproject: p\napiUrl: https://tfs.example.com/acme")).toEqual([
      expect.stringMatching(/apiUrl: .*Azure DevOps Services/),
    ]);
    expect(problems("provider: azure-devops\norganization: acme\nproject: p\nallowWorkflows: true")).toEqual([
      expect.stringMatching(/allowWorkflows: is GitHub's/),
    ]);
    // Said as false it is what it would be anyway.
    expect(problems("provider: azure-devops\norganization: acme\nproject: p\nallowWorkflows: false")).toEqual([]);
    expect(problems("provider: github\norganization: acme\nproject: p")).toEqual([expect.stringMatching(/project: is Azure DevOps'/)]);
    expect(problems("provider: github\norganization: acme\napiUrl: https://github.example.com/api/v3\nallowWorkflows: true")).toEqual([]);
  });
});

describe("settings that were variables of the environment", () => {
  const HEAD = "apiVersion: lanterna-rubra/v1\nkind: Config\n";
  const problems = (body: string): string[] => {
    try {
      parseConfiguration(HEAD + body);
      return [];
    } catch (error) {
      return (error as ConfigurationError).issues.map((issue) => `${issue.path}: ${issue.message}`);
    }
  };

  test("a field the file does not have stays absent, so that it can be told from one that was written", () => {
    const read = parseConfiguration(`${HEAD}connections:\n  - id: main\n    provider: github\n    organization: acme\n`);
    expect(read.access).toEqual({ signIn: {}, session: {} });
    expect(read.remediation.requestsPerMinute).toBeUndefined();
    expect(read.remediation.requestsPerHour).toBeUndefined();
    expect(read.connections[0]?.pacePerMinute).toBeUndefined();
  });

  test("written, each is read as it is", () => {
    const read = parseConfiguration(
      `${HEAD}connections:\n  - id: main\n    provider: github\n    organization: acme\n    pacePerMinute: 0\n` +
        "remediation:\n  requestsPerMinute: 30\n  requestsPerHour: 200\n" +
        "access:\n  signIn:\n    organizationMembers: false\n    users: [octocat, Mona-Lisa]\n  session:\n    idleMinutes: 60\n    maxHours: 8\n  badges: true\n",
    );
    expect(read.connections[0]?.pacePerMinute).toBe(0);
    expect(read.remediation).toMatchObject({ requestsPerMinute: 30, requestsPerHour: 200 });
    expect(read.access).toEqual({
      signIn: { organizationMembers: false, users: ["octocat", "Mona-Lisa"] },
      session: { idleMinutes: 60, maxHours: 8 },
      badges: true,
    });
    expect(storedConfiguration(structuredClone(read))).toEqual(read);
  });

  test("a value out of range, or a login that is not one, is refused by the field's name", () => {
    expect(problems("access:\n  signIn:\n    users: [not a login]\n")).toEqual([
      expect.stringMatching(/^access\.signIn\.users\[0\]: .*is not a login/),
    ]);
    expect(problems("access:\n  session:\n    idleMinutes: 1\n")).toEqual([expect.stringMatching(/^access\.session\.idleMinutes: /)]);
    expect(problems("access:\n  session:\n    maxHours: 0\n")).toEqual([expect.stringMatching(/^access\.session\.maxHours: /)]);
    expect(problems("remediation:\n  requestsPerMinute: 1\n")).toEqual([expect.stringMatching(/^remediation\.requestsPerMinute: /)]);
    expect(problems("connections:\n  - id: main\n    provider: github\n    organization: acme\n    pacePerMinute: -1\n")).toEqual([
      expect.stringMatching(/^connections\[0\]\.pacePerMinute: /),
    ]);
    expect(problems("access:\n  badge: true\n")).toEqual(["access.badge: unknown field"]);
  });

  test("a session cannot be idle for longer than it lasts, whichever of the two was written", () => {
    expect(problems("access:\n  session:\n    idleMinutes: 600\n    maxHours: 8\n")).toEqual([
      "access.session.idleMinutes: cannot be longer than access.session.maxHours (8 hours)",
    ]);
    // Against the default of the one that was not written: a week, and half a day.
    expect(problems("access:\n  session:\n    idleMinutes: 20000\n")).toEqual([expect.stringMatching(/maxHours \(168 hours\)/)]);
    expect(problems("access:\n  session:\n    maxHours: 6\n")).toEqual([expect.stringMatching(/^access\.session\.idleMinutes: /)]);
    expect(problems("access:\n  session:\n    idleMinutes: 480\n    maxHours: 8\n")).toEqual([]);
  });

  test("a configuration stored before these fields existed is read, with every one of them absent", () => {
    const read = parseConfiguration(HEAD);
    const before = structuredClone(read) as Record<string, unknown>;
    delete before.access;
    expect(storedConfiguration(before)).toEqual(read);
  });
});
