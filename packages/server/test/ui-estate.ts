/**
 * A small estate with a history, behind a server that serves the web UI: what the UI's browser
 * tests look at, and what `bun run ui:demo` shows a person.
 *
 * Twelve repositories of three teams, four recipes under two policies, an exemption, and nine
 * days of runs in which things are fixed and broken — enough for every view to have something
 * to say, built in memory and gone when it is closed.
 */
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { calendarDay, MemoryProvider } from "@lanterna-rubra/core";
import { buildUi } from "@lanterna-rubra/ui/build";

import { createApp } from "../src/api/app.ts";
import { configYaml, providerKit, type TestInstallation, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";

const recipe = (id: string, title: string, severity: string, description: string, spec: string) => `apiVersion: lanterna-rubra/v1
kind: Recipe
metadata:
  id: ${id}
  version: 1.0.0
  title: ${title}
  description: ${description}
  severity: ${severity}
  category: basics
spec:
${spec}
`;
const policy = (name: string, priority: number, body: string) =>
  `apiVersion: lanterna-rubra/v1\nkind: Policy\nmetadata:\n  name: ${name}\n  priority: ${priority}\nspec:\n${body}\n`;

const FULL = { "README.md": "# Service\n", LICENSE: "MIT", ".github/workflows/ci.yml": "on: push", CODEOWNERS: "* @acme/platform" };
const without = (...names: string[]) => Object.fromEntries(Object.entries(FULL).filter(([name]) => !names.includes(name)));

export interface UiEstate {
  installation: TestInstallation;
  /** The directory of the control repo, for a test that changes it. */
  control: string;
  /** The UI that is served, by path. */
  ui: Record<string, string>;
  url: string;
  /** A token that may do everything, and one that may only read. */
  token: string;
  readOnlyToken: string;
  /** Carry out whatever runs were asked for through the API. */
  drive(): Promise<void>;
  close(): Promise<void>;
}

export async function uiEstate(options: { port?: number; ui?: Record<string, string> } = {}): Promise<UiEstate> {
  const days = 9;
  let clock = new Date(Date.now() - (days - 1) * 86_400_000);
  const provider = new MemoryProvider("acme", {
    repositories: [
      { name: "billing-api", files: FULL, properties: { team: "payments", tier: "1" } },
      { name: "ledger", files: without("CODEOWNERS"), properties: { team: "payments", tier: "1" } },
      { name: "invoices", files: without("LICENSE"), properties: { team: "payments", tier: "2" } },
      {
        name: "checkout-web",
        files: without(".github/workflows/ci.yml"),
        properties: { team: "payments", tier: "2" },
        visibility: "public",
      },
      { name: "gateway", files: FULL, properties: { team: "platform", tier: "1" } },
      { name: "deploy-tools", files: without("README.md", "LICENSE"), properties: { team: "platform", tier: "2" } },
      { name: "observability", files: without("CODEOWNERS", ".github/workflows/ci.yml"), properties: { team: "platform", tier: "1" } },
      { name: "design-system", files: FULL, properties: { team: "growth", tier: "2" }, visibility: "public" },
      { name: "landing", files: without("LICENSE", "README.md", ".github/workflows/ci.yml"), properties: { team: "growth", tier: "2" } },
      { name: "experiments", files: without("README.md"), properties: { team: "growth", tier: "2" } },
      { name: "old-monolith", files: { "main.c": "int main(){}" }, archived: true, properties: { team: "platform", tier: "2" } },
      { name: "sandbox", files: {}, empty: true },
    ],
  });
  const control = await writeControlRepo({
    "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nrollups:\n  dimensions: [team]\nschedule:\n  cron: '0 3 29 2 *'\n"),
    "recipes/has-license.yml": recipe(
      "has-license",
      "Has a license",
      "critical",
      "The repository states the terms it is shared under, in a LICENSE file at its root.",
      "  check:\n    fileExists: LICENSE",
    ),
    "recipes/has-readme.yml": recipe(
      "has-readme",
      "Has a README",
      "medium",
      "The repository says what it is, in a README.md at its root.",
      "  check:\n    fileExists: README.md",
    ),
    "recipes/has-ci.yml": recipe(
      "has-ci",
      "Runs CI",
      "high",
      "The repository has at least one GitHub Actions workflow.",
      "  check:\n    fileExists: '.github/workflows/*.yml'",
    ),
    "recipes/has-codeowners.yml": recipe(
      "has-codeowners",
      "Names its owners",
      "high",
      "The repository has a CODEOWNERS file, so that changes find a reviewer.",
      '  check:\n    fileExists: CODEOWNERS\n  fix:\n    title: Add a CODEOWNERS file\n    body: Names the platform team as the owner of everything, until the team says otherwise.\n    createFile:\n      path: CODEOWNERS\n      content: "* @acme/platform\\n"',
    ),
    "policies/baseline.yml": policy(
      "baseline",
      0,
      "  recipes:\n    - { id: has-license, enforcement: enforced }\n    - { id: has-readme, enforcement: enforced }\n    - { id: has-ci, enforcement: advisory }",
    ),
    "policies/tier-1.yml": policy(
      "tier-1",
      10,
      '  selector:\n    attributes: { tier: "1" }\n  recipes:\n    - { id: has-codeowners, enforcement: enforced }\n    - { id: has-ci, enforcement: enforced }',
    ),
  });
  const installation = await testInstallation({
    control,
    kit: providerKit({ main: provider }),
    scheduler: { now: () => clock },
    worker: { now: () => clock },
  });
  const nextDay = () => {
    clock = new Date(clock.getTime() + 86_400_000);
  };
  const run = async () => {
    const finished = await installation.run();
    if (finished.status !== "completed") throw new Error(`The estate's run ${finished.id} ended ${finished.status}: ${finished.error}`);
  };

  // Day 1: as found.
  await run();
  // Day 2: two repairs.
  nextDay();
  provider.push("invoices", { LICENSE: "MIT" });
  provider.push("ledger", { CODEOWNERS: "* @acme/payments" });
  await run();
  // Day 3: an exemption for what cannot be repaired soon.
  nextDay();
  await updateControlRepo(control, {
    "exemptions/landing-license.yml": `apiVersion: lanterna-rubra/v1\nkind: Exemption\nmetadata:\n  name: landing-license\nspec:\n  recipe: has-license\n  repos: ['github:acme/landing']\n  reason: The agency that built it is choosing a license with legal.\n  ticket: GROW-112\n  expires: ${calendarDay(new Date(Date.now() + 12 * 86_400_000))}\n`,
  });
  await run();
  // Day 4: no run. Day 5: something breaks that used to work.
  nextDay();
  nextDay();
  provider.push("gateway", { CODEOWNERS: null });
  provider.push("experiments", { "README.md": "# Experiments\n" });
  await run();
  // Day 6: CI becomes enforced everywhere.
  nextDay();
  await updateControlRepo(control, {
    "policies/baseline.yml": policy(
      "baseline",
      0,
      "  recipes:\n    - { id: has-license, enforcement: enforced }\n    - { id: has-readme, enforcement: enforced }\n    - { id: has-ci, enforcement: enforced }",
    ),
  });
  await run();
  // Day 7 and 8: repairs.
  nextDay();
  provider.push("checkout-web", { ".github/workflows/ci.yml": "on: push" });
  provider.push("gateway", { CODEOWNERS: "* @acme/platform" });
  await run();
  nextDay();
  provider.push("deploy-tools", { "README.md": "# Deploy tools\n" });
  await run();
  // Today: one more breaks.
  nextDay();
  provider.push("billing-api", { LICENSE: null });
  await run();

  const token = randomUUID();
  const readOnlyToken = randomUUID();
  const ui = options.ui ?? Object.fromEntries(await builtFiles());
  const app = createApp({
    db: installation.db,
    log: installation.log,
    api: {
      tokens: [
        { name: "admin", token },
        {
          name: "viewer",
          token: readOnlyToken,
          permissions: ["status:read", "inventory:read", "catalog:read", "results:read", "scores:read", "runs:read"],
        },
      ],
      badges: true,
    },
    ui,
  });
  const http = Bun.serve({ hostname: "127.0.0.1", port: options.port ?? 0, fetch: app.fetch });
  return {
    installation,
    control,
    ui,
    url: `http://127.0.0.1:${http.port}`,
    token,
    readOnlyToken,
    async drive() {
      for (;;) {
        await installation.scheduler.tick();
        const open = await installation.db.selectFrom("run").select("id").where("status", "in", ["pending", "running"]).execute();
        if (open.length === 0) return;
      }
    },
    async close() {
      await http.stop(true);
      await installation.close();
      await rm(control, { recursive: true, force: true });
    },
  };
}

/** The UI, built into a directory of its own and read back, so that a test never serves a stale build. */
async function builtFiles(): Promise<Array<[string, string]>> {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const outdir = await mkdtemp(join(tmpdir(), "lr-ui-"));
  try {
    const built = await buildUi({ outdir });
    return await Promise.all(
      built.files.map(async (file) => [file.path, await Bun.file(join(outdir, file.path)).text()] as [string, string]),
    );
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
}
