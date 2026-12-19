/**
 * POL2, S6: one meaning for a selector. Policies, exemptions and roll-ups ask the core's
 * `selectorMatches`; the API's `attribute=` filter asks PostgreSQL, because a list is cut into
 * pages there. This holds the two together: over the same repositories, every filter finds
 * exactly the repositories the selector matches.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { repositoryAttributes, selectorMatches } from "@lanterna-rubra/core";
import { type TestDatabase, testDatabase } from "@lanterna-rubra/store/testing";

import { createApp } from "../src/api/app.ts";
import { repoInfoFromRow } from "../src/catalog/plan.ts";
import { silentLogger } from "../src/log.ts";
import { API_TOKEN } from "./support.ts";

interface Fixture {
  name: string;
  connection?: string;
  visibility?: string;
  branch?: string | null;
  topics?: string[];
  languages?: string[];
  attributes?: Record<string, unknown>;
}

const REPOSITORIES: Fixture[] = [
  {
    name: "billing",
    topics: ["backend", "payments"],
    languages: ["TypeScript", "Go"],
    attributes: { team: "payments", tier: "1", org: "acme" },
  },
  { name: "ledger", visibility: "public", topics: ["backend"], attributes: { team: "payments", tier: 1, critical: true, org: "acme" } },
  { name: "web", branch: "trunk", languages: ["TypeScript"], attributes: { team: ["web", "design"], tier: "2", org: "acme" } },
  { name: "docs", branch: null, visibility: "internal", attributes: { team: [], org: "acme", scores: [1, 2] } },
  // An attribute of the inventory with the name of a built-in one is the one that counts.
  { name: "odd", topics: ["backend"], attributes: { visibility: "secret", topics: ["frontend"], name: "renamed", "with:colon": "a:b" } },
  { name: "bare" },
  { name: "elsewhere", connection: "contoso", attributes: { team: "payments", tier: "10" } },
];

const FILTERS: Array<[string, string]> = [
  ["team", "payments"],
  ["team", "web"],
  ["team", "design"],
  ["team", "Payments"],
  ["team", ""],
  ["tier", "1"],
  ["tier", "2"],
  ["tier", "10"],
  ["critical", "true"],
  ["critical", "false"],
  ["scores", "2"],
  ["org", "acme"],
  ["missing", "x"],
  ["provider", "github"],
  ["provider", "azure-devops"],
  ["name", "billing"],
  ["name", "odd"],
  ["name", "renamed"],
  ["full_name", "acme/web"],
  ["default_branch", "main"],
  ["default_branch", "trunk"],
  ["visibility", "private"],
  ["visibility", "public"],
  ["visibility", "secret"],
  ["topics", "backend"],
  ["topics", "frontend"],
  ["topics", "payments"],
  ["languages", "TypeScript"],
  ["languages", "Go"],
  ["languages", "typescript"],
  ["with", "colon:a:b"],
  ["toString", "x"],
];

describe("one selector", () => {
  let database: TestDatabase;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    database = await testDatabase();
    const { db } = database;
    await db
      .insertInto("connection")
      .values([
        { id: "acme", provider: "github", organization: "acme" },
        { id: "contoso", provider: "azure-devops", organization: "contoso" },
      ])
      .execute();
    for (const fixture of REPOSITORIES) {
      const connection = fixture.connection ?? "acme";
      await db
        .insertInto("repository")
        .values({
          connection_id: connection,
          provider_id: fixture.name,
          name: fixture.name,
          full_name: `${connection}/${fixture.name}`,
          url: `https://example.test/${connection}/${fixture.name}`,
          default_branch: fixture.branch === undefined ? "main" : fixture.branch,
          visibility: fixture.visibility ?? "private",
          archived: false,
          disabled: false,
          empty: false,
          fork: false,
          topics: JSON.stringify(fixture.topics ?? []),
          languages: JSON.stringify(fixture.languages ?? []),
          attributes: JSON.stringify(fixture.attributes ?? {}),
          settings: "{}",
          settings_hash: "",
          descriptor_hash: "",
          in_scope: true,
          last_seen_at: new Date(),
        })
        .execute();
    }
    app = createApp({ db, log: silentLogger, api: { tokens: [{ name: "ops", token: API_TOKEN }] } });
  });
  afterAll(async () => {
    await database.close();
  });

  const listed = async (query: string): Promise<string[]> => {
    const response = await app.request(`http://lr.test/api/v1/repositories?limit=500&${query}`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    expect([query, response.status]).toEqual([query, 200]);
    return ((await response.json()) as { items: Array<{ fullName: string }> }).items.map((item) => item.fullName).sort();
  };

  test("POL2: the API's attribute filter finds exactly what a selector with the same attribute matches", async () => {
    const providers = new Map(
      (await database.db.selectFrom("connection").select(["id", "provider"]).execute()).map((row) => [row.id, row.provider]),
    );
    const rows = await database.db.selectFrom("repository").selectAll().execute();
    const repos = rows.map((row) => repoInfoFromRow(providers.get(row.connection_id) as string, row, row.head_sha));
    const matched: Record<string, string[]> = {};
    const found: Record<string, string[]> = {};
    let hits = 0;
    for (const [name, value] of FILTERS) {
      const key = `${name}:${value}`;
      matched[key] = repos
        .filter((repo) => selectorMatches({ attributes: { [name]: value } }, repo))
        .map((repo) => repo.fullName)
        .sort();
      found[key] = await listed(`attribute=${encodeURIComponent(key)}`);
      hits += (matched[key] as string[]).length;
    }
    expect(found).toEqual(matched);
    // The comparison is of something: most filters do find repositories, and some find none.
    expect(hits).toBeGreaterThan(25);
    expect(matched["missing:x"]).toEqual([]);
    expect(matched["visibility:secret"]).toEqual(["acme/odd"]);
    expect(matched["tier:1"]).toEqual(["acme/billing", "acme/ledger"]);

    // Two filters are both required, as two attributes of one selector are.
    expect(await listed("attribute=team:payments&attribute=tier:1")).toEqual(
      repos
        .filter((repo) => selectorMatches({ attributes: { team: "payments", tier: "1" } }, repo))
        .map((repo) => repo.fullName)
        .sort(),
    );
  });

  test("POL2: every built-in attribute of the core is one the filter knows, and no other", async () => {
    const [row] = await database.db.selectFrom("repository").selectAll().where("name", "=", "bare").execute();
    const builtIn = Object.keys(repositoryAttributes(repoInfoFromRow("github", row as NonNullable<typeof row>, null))).sort();
    expect(builtIn).toEqual(["default_branch", "full_name", "languages", "name", "provider", "topics", "visibility"]);
    // Each finds the bare repository — which has nothing but its built-in attributes — by its own value.
    for (const [name, value] of [
      ["provider", "github"],
      ["name", "bare"],
      ["full_name", "acme/bare"],
      ["default_branch", "main"],
      ["visibility", "private"],
    ]) {
      expect([name, await listed(`attribute=${name}:${value}`)]).toEqual([name, expect.arrayContaining(["acme/bare"])]);
    }
  });
});
