import { canCarryForward, type Selector, selectorMatches, sha256Hex } from "@lanterna-rubra/core";
import { type Db, enqueueJobs, loadStates, type NewJob, type Querier, type RunKind } from "@lanterna-rubra/store";

import { dependentsOf, fingerprints, type PlanCatalog, repoInfoFromRow } from "../catalog/plan.ts";

export interface PlanInput {
  runId: number;
  kind: RunKind;
  params: { repositoryId?: number; recipeId?: string };
  clock: Date;
  catalog: PlanCatalog;
  /** For a run of kind `preview`: which recipe, and on which of the repositories it is applied to. */
  preview?: { id: number; recipeId: string; sample?: number; selector?: Selector };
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
 * Stage 3 of a run: decide, for every in-scope repository and every recipe its policies apply
 * there, whether the stored result still stands, and enqueue one job per repository that has
 * something to evaluate.
 *
 * A pair is planned only where a policy applies the recipe, or where an applied recipe depends
 * on it. The parameters a policy sets are part of the fingerprint; enforcement, weight and
 * exemptions are not, so changing those evaluates nothing.
 *
 * Reads fingerprints and statuses only — no evidence — in one pass over the repositories, in
 * pages. Pass a transaction to have the whole plan enqueued atomically.
 */
export async function planRun(db: Querier, input: PlanInput): Promise<PlanResult> {
  const { catalog } = input;
  const result: PlanResult = { repositories: 0, pairs: 0, stale: 0, carriedForward: 0, jobs: 0, downloads: 0 };
  // A campaign that begins evaluates nothing: it acts on the results that are stored.
  if (input.kind === "campaign") return result;
  if (input.kind === "preview") return planPreview(db, input, result);
  const connections = new Map(
    (await db.selectFrom("connection").select(["id", "provider", "directory_hash"]).execute()).map((row) => [row.id, row]),
  );
  // "Run one recipe everywhere" re-evaluates that recipe and whatever is built on it.
  const forced =
    input.kind === "recipe" && input.params.recipeId !== undefined ? dependentsOf(catalog, [input.params.recipeId]) : undefined;

  for (let after = 0; ;) {
    let query = db
      .selectFrom("repository")
      .select([
        "id",
        "connection_id",
        "head_sha",
        "settings_hash",
        "descriptor_hash",
        // What selectors match against.
        "name",
        "full_name",
        "visibility",
        "default_branch",
        "topics",
        "languages",
        "attributes",
      ])
      .where("in_scope", "=", true)
      .where("id", ">", after)
      .orderBy("id")
      .limit(PAGE);
    // A fix run looks at its one repository the way a nightly run would: what is stale, and no more.
    if (input.kind === "rescan" || input.kind === "fix") query = query.where("id", "=", input.params.repositoryId ?? -1);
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
      const connection = connections.get(repository.connection_id);
      const resolved = catalog.resolve(repoInfoFromRow(connection?.provider ?? "", repository, repository.head_sha));
      const allIds = resolved.ids;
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
            directoryHash: connection?.directory_hash ?? null,
            clock: input.clock,
          },
          repository.descriptor_hash,
          resolved,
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

/**
 * The plan of a preview: one job for each repository the policies of the previewed catalog
 * apply the recipe to — or for a sample of them. Nothing stored is consulted: every one of them
 * is evaluated, as a run of one recipe would.
 */
async function planPreview(db: Querier, input: PlanInput, result: PlanResult): Promise<PlanResult> {
  const { catalog, preview } = input;
  if (!preview || !catalog.byId.has(preview.recipeId)) return result;
  const connections = new Map((await db.selectFrom("connection").select(["id", "provider"]).execute()).map((row) => [row.id, row]));
  const applied: Array<{ id: number; connection_id: string; head_sha: string | null }> = [];
  for (let after = 0; ;) {
    const repositories = await db
      .selectFrom("repository")
      .select(["id", "connection_id", "head_sha", "name", "full_name", "visibility", "default_branch", "topics", "languages", "attributes"])
      .where("in_scope", "=", true)
      .where("id", ">", after)
      .orderBy("id")
      .limit(PAGE)
      .execute();
    if (repositories.length === 0) break;
    after = (repositories.at(-1) as { id: number }).id;
    for (const repository of repositories) {
      result.repositories++;
      const info = repoInfoFromRow(connections.get(repository.connection_id)?.provider ?? "", repository, repository.head_sha);
      if (preview.selector && !selectorMatches(preview.selector, info)) continue;
      if (!catalog.resolve(info).resolution.applied.has(preview.recipeId)) continue;
      applied.push(repository);
    }
    if (repositories.length < PAGE) break;
  }
  result.pairs = applied.length;
  // A sample is the same for the same preview, and spread over the estate rather than its first repositories.
  const chosen =
    preview.sample !== undefined && preview.sample < applied.length
      ? applied
          .map((repository) => ({ repository, order: sha256Hex(`${preview.id}:${repository.id}`) }))
          .sort((a, b) => (a.order < b.order ? -1 : 1))
          .slice(0, preview.sample)
          .map((item) => item.repository)
      : applied;
  const needsContent = catalog.needsContent.has(preview.recipeId);
  const jobs: NewJob[] = chosen.map((repository) => ({
    runId: input.runId,
    repositoryId: repository.id,
    connectionId: repository.connection_id,
    needsContent,
    payload: { headSha: repository.head_sha, recipes: [preview.recipeId] },
  }));
  result.stale = jobs.length;
  result.carriedForward = applied.length - jobs.length;
  result.downloads = needsContent ? jobs.length : 0;
  result.jobs = await enqueueJobs(db, jobs);
  return result;
}

export type { Db };
