import { canCarryForward } from "@lanterna-rubra/core";
import { type Db, enqueueJobs, loadStates, type NewJob, type Querier, type RunKind } from "@lanterna-rubra/store";

import { dependentsOf, fingerprints, type PlanCatalog } from "./plan.ts";

export interface PlanInput {
  runId: number;
  kind: RunKind;
  params: { repositoryId?: number; recipeId?: string };
  clock: Date;
  catalog: PlanCatalog;
}

export interface PlanResult {
  repositories: number;
  pairs: number;
  stale: number;
  carriedForward: number;
  jobs: number;
  /** Jobs that download repository content. */
  downloads: number;
}

const PAGE = 2000;

/**
 * Stage 3 of a run: decide, for every in-scope repository and every recipe, whether the stored
 * result still stands, and enqueue one job per repository that has something to evaluate.
 *
 * Reads fingerprints and statuses only — no evidence — in one pass over the repositories, in
 * pages. Pass a transaction to have the whole plan enqueued atomically.
 */
export async function planRun(db: Querier, input: PlanInput): Promise<PlanResult> {
  const { catalog } = input;
  const result: PlanResult = { repositories: 0, pairs: 0, stale: 0, carriedForward: 0, jobs: 0, downloads: 0 };
  const directoryHashes = new Map(
    (await db.selectFrom("connection").select(["id", "directory_hash"]).execute()).map((row) => [row.id, row.directory_hash]),
  );
  const allIds = catalog.recipes.map((recipe) => recipe.id);
  // "Run one recipe everywhere" re-evaluates that recipe and whatever is built on it.
  const forced =
    input.kind === "recipe" && input.params.recipeId !== undefined ? dependentsOf(catalog, [input.params.recipeId]) : undefined;

  for (let after = 0; ;) {
    let query = db
      .selectFrom("repository")
      .select(["id", "connection_id", "head_sha", "settings_hash", "descriptor_hash"])
      .where("in_scope", "=", true)
      .where("id", ">", after)
      .orderBy("id")
      .limit(PAGE);
    if (input.kind === "rescan") query = query.where("id", "=", input.params.repositoryId ?? -1);
    const repositories = await query.execute();
    if (repositories.length === 0) break;
    after = (repositories.at(-1) as { id: number }).id;

    const ignoreStored = input.kind === "full" || input.kind === "rescan";
    const states =
      ignoreStored || forced
        ? new Map()
        : await loadStates(
            db,
            repositories.map((repository) => repository.id),
          );
    const jobs: NewJob[] = [];
    for (const repository of repositories) {
      result.repositories++;
      result.pairs += allIds.length;
      let stale: string[];
      if (ignoreStored) {
        stale = allIds;
      } else if (forced) {
        stale = allIds.filter((id) => forced.has(id));
      } else {
        const current = fingerprints(
          catalog,
          {
            headSha: repository.head_sha,
            settingsHash: repository.settings_hash,
            directoryHash: directoryHashes.get(repository.connection_id) ?? null,
            clock: input.clock,
          },
          repository.descriptor_hash,
        );
        const stored = states.get(repository.id);
        stale = allIds.filter((id) => !canCarryForward(stored?.get(id), current.get(id) as string));
      }
      result.stale += stale.length;
      result.carriedForward += allIds.length - stale.length;
      if (stale.length === 0) continue;
      const needsContent = stale.some((id) => catalog.needsContent.has(id));
      if (needsContent) result.downloads++;
      jobs.push({
        runId: input.runId,
        repositoryId: repository.id,
        connectionId: repository.connection_id,
        needsContent,
        payload: { headSha: repository.head_sha, recipes: stale.length === allIds.length ? "all" : stale },
      });
    }
    result.jobs += await enqueueJobs(db, jobs);
    if (repositories.length < PAGE) break;
  }
  return result;
}

export type { Db };
