import { describe, expect, test } from "bun:test";

import { ConfigurationError, cronProblem, deepEqual, isValidCron, parseConfiguration } from "../src/index.ts";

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
