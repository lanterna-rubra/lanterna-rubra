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
