/**
 * `lr preview`: one recipe of a catalog built from a ref of the control repo, evaluated on the
 * repositories that catalog's policies apply it to — and nothing recorded where results live.
 *
 * It is a run, so that it can be followed, resumed and seen like any other; it shares the
 * workers, the sandbox and the cost of a run of one recipe. What sets it apart is what it does
 * not do: its catalog version is never the active one, it lists nothing at the provider, and it
 * has no stage that derives statuses, findings, scores or a snapshot.
 */
import type { Selector } from "@lanterna-rubra/core";
import {
  activeCatalogVersionId,
  createFixAttempt,
  type Db,
  FixInProgressError,
  getPreview,
  jobCounts,
  LIVE_FIX_STATES,
  loadCatalogVersion,
  previewCounts,
  type Querier,
  type RunRow,
  setPreviewFix,
  updatePreview,
  updateRun,
} from "@lanterna-rubra/store";

import { buildCatalog, CatalogBuildError, type CatalogBuildOptions } from "./catalog-build.ts";
import type { ControlSource, CoreDeps } from "./deps.ts";
import type { Logger } from "./log.ts";
import { planCatalog } from "./plan.ts";
import { type PlanResult, planRun } from "./planner.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The most failures a preview tries the recipe's fix on. Each is a job of its own. */
export const MAX_PREVIEW_FIXES = 50;

export interface PreviewReport {
  recipeId: string;
  ref: string;
  commit: string | null;
  catalogVersionId: number;
  recipe: {
    title: string;
    severity: string;
    version: string;
    hasFix: boolean;
    /** The active catalog has no recipe of this id. */
    isNew: boolean;
    /** The active catalog has it, and not as it is at the ref. */
    changed: boolean;
  };
  repositories: {
    inScope: number;
    /** Those the policies at the ref apply the recipe to, of those the preview was asked about. */
    applied: number;
    evaluated: number;
    /** Those whose job was given up. They have no result. */
    failed: number;
    sampled: boolean;
  };
  byStatus: Record<string, number>;
  newlyFailing: number;
  newlyPassing: number;
  notEvaluatedBefore: number;
  /** Null when fixes were not asked about, or the recipe has none. */
  fixes: { tried: number; verified: number } | null;
}

type Stage = <T extends Record<string, unknown>>(
  name: "catalog" | "plan" | "evaluate" | "remediate" | "finalize",
  body: (tx: Querier) => Promise<T>,
  atomic?: boolean,
) => Promise<T>;

export interface PreviewContext {
  deps: CoreDeps & { control: ControlSource; catalogOptions?: CatalogBuildOptions };
  run: RunRow;
  stage: Stage;
  checkpoint(): void;
  now(): Date;
  log: Logger;
  pollMs: number;
}

/** Record that a preview could not be made: its ref does not exist, or its catalog is not valid. */
export async function failPreview(db: Db, run: RunRow, message: string, at: Date): Promise<void> {
  if (run.params.previewId === undefined) return;
  await updatePreview(db, run.params.previewId, { status: "failed", error: message, finished_at: at });
}

export async function executePreview(context: PreviewContext): Promise<PreviewReport> {
  const { deps, run, stage, checkpoint, now, log, pollMs } = context;
  const { db } = deps;
  const preview = run.params.previewId === undefined ? undefined : await getPreview(db, run.params.previewId);
  if (!preview) throw new CatalogBuildError([`The preview of run ${run.id} does not exist any more`]);
  const recipeId = preview.recipe_id;

  // Stage 1 — the catalog at the ref, beside the active one. The run carries it, so that the
  // workers evaluate with it; nothing that asks for the active catalog counts a preview's run.
  const built = await stage("catalog", async () => {
    let source: ControlSource | undefined = deps.control;
    if (preview.ref !== "") {
      source = deps.control.at?.(preview.ref);
      if (!source)
        throw new CatalogBuildError([
          `The control repo (${deps.control.describe()}) has no refs: nothing can be previewed at "${preview.ref}"`,
        ]);
    }
    const result = await buildCatalog(deps, source, { ...deps.catalogOptions, now, preview: true });
    const version = await loadCatalogVersion(db, result.id);
    if (!version?.recipes.some((recipe) => recipe.id === recipeId))
      throw new CatalogBuildError([
        `The catalog ${preview.ref === "" ? "of the control repo" : `at "${preview.ref}"`} has no recipe "${recipeId}"`,
      ]);
    await updateRun(db, run.id, { catalog_version_id: result.id });
    await updatePreview(db, preview.id, { catalog_version_id: result.id, commit: result.commit ?? null, status: "running" });
    return { catalogVersionId: result.id, built: result.built, commit: result.commit ?? null, recipes: version.recipes.length };
  });
  const version = await loadCatalogVersion(db, built.catalogVersionId);
  if (!version) throw new Error(`Catalog version ${built.catalogVersionId} does not exist`);
  const catalog = planCatalog(version);
  const recipe = version.recipes.find((item) => item.id === recipeId);
  if (!recipe) throw new Error(`Catalog version ${version.id} has no recipe ${recipeId}`);

  // Stage 2 — the plan: a job for every repository the recipe is applied to, or for a sample.
  const plan = await stage<PlanResult & Record<string, unknown>>(
    "plan",
    async (tx) => ({
      ...(await planRun(tx, {
        runId: run.id,
        kind: "preview",
        params: run.params,
        clock: run.clock as Date,
        catalog,
        preview: {
          id: preview.id,
          recipeId,
          ...(preview.options.sample === undefined ? {} : { sample: preview.options.sample }),
          ...(preview.options.selector === undefined ? {} : { selector: preview.options.selector as Selector }),
        },
      })),
    }),
    true,
  );

  // Stage 3 — the workers evaluate; what they find goes to the preview and nowhere else.
  const evaluated = await stage("evaluate", async () => {
    for (;;) {
      const counts = await jobCounts(db, run.id);
      if (counts.queued + counts.active === 0) return { ...counts };
      checkpoint();
      await sleep(pollMs);
    }
  });

  // Stage 4 — on request: does the recipe's fix hold where the recipe fails? The fix is generated
  // and verified as "show the change first" does it, and — like there — delivered nowhere.
  const wanted = Math.min(preview.options.fixes ?? 0, MAX_PREVIEW_FIXES);
  const fixes = await stage("remediate", async () => {
    if (wanted <= 0) return { asked: false, tried: 0, verified: 0 };
    if (!recipe.manifest.hasFix) return { asked: true, tried: 0, verified: 0, skipped: "The recipe has no fix." };
    const failing = await db
      .selectFrom("preview_result")
      .innerJoin("repository", "repository.id", "preview_result.repository_id")
      .select(["preview_result.repository_id", "repository.connection_id"])
      .where("preview_result.preview_id", "=", preview.id)
      .where("preview_result.recipe_id", "=", recipeId)
      .where("preview_result.status", "=", "fail")
      .orderBy("preview_result.repository_id")
      .limit(wanted)
      .execute();
    for (const row of failing) {
      try {
        await createFixAttempt(db, {
          repositoryId: row.repository_id,
          recipeId,
          connectionId: row.connection_id,
          findingId: null,
          requestedBy: preview.requested_by,
          origin: "person",
          previewOnly: true,
          runId: run.id,
          available: true,
          cause: `asked for by preview ${preview.id}`,
        });
      } catch (error) {
        if (!(error instanceof FixInProgressError)) throw error;
        // A fix of this recipe is on its way there, or its pull request is open: that one is not disturbed.
        await setPreviewFix(
          db,
          preview.id,
          row.repository_id,
          recipeId,
          false,
          "A fix of this recipe is under way in the repository already.",
        );
      }
    }
    const live: readonly string[] = LIVE_FIX_STATES;
    for (;;) {
      const waiting = await db
        .selectFrom("fix_attempt")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("run_id", "=", run.id)
        .where("state", "in", live as string[] as never)
        .executeTakeFirstOrThrow();
      if (Number(waiting.count) === 0) break;
      checkpoint();
      await sleep(pollMs);
    }
    const attempts = await db.selectFrom("fix_attempt").select(["repository_id", "state", "reason"]).where("run_id", "=", run.id).execute();
    for (const attempt of attempts)
      await setPreviewFix(
        db,
        preview.id,
        attempt.repository_id,
        recipeId,
        attempt.state === "dry_run",
        attempt.state === "dry_run" ? null : (attempt.reason ?? `The fix ended as ${attempt.state}.`),
      );
    const counted = await previewCounts(db, preview.id, recipeId);
    return { asked: true, ...counted.fixes };
  });

  // Closing stage — the report. No statuses derived, no findings, no scores, no snapshot.
  let report: PreviewReport | undefined;
  await stage("finalize", async () => {
    const counts = await previewCounts(db, preview.id, recipeId);
    const activeId = await activeCatalogVersionId(db);
    const active = activeId === undefined ? undefined : await loadCatalogVersion(db, activeId);
    const before = active?.recipes.find((item) => item.id === recipeId);
    const jobs = evaluated as { done?: number; dead?: number };
    report = {
      recipeId,
      ref: preview.ref,
      commit: built.commit,
      catalogVersionId: version.id,
      recipe: {
        title: recipe.manifest.title,
        severity: recipe.manifest.severity,
        version: recipe.version,
        hasFix: recipe.manifest.hasFix,
        isNew: before === undefined,
        changed: before !== undefined && before.digest !== recipe.digest,
      },
      repositories: {
        inScope: plan.repositories,
        applied: plan.pairs,
        evaluated: jobs.done ?? 0,
        failed: jobs.dead ?? 0,
        sampled: plan.jobs < plan.pairs,
      },
      byStatus: counts.byStatus,
      newlyFailing: counts.newlyFailing,
      newlyPassing: counts.newlyPassing,
      notEvaluatedBefore: counts.notEvaluatedBefore,
      fixes: fixes.asked && recipe.manifest.hasFix ? counts.fixes : null,
    };
    await updatePreview(db, preview.id, { status: "completed", report: report as unknown as Record<string, unknown>, finished_at: now() });
    await updateRun(db, run.id, {
      health: {
        preview: report,
        repositories: {
          inScope: plan.repositories,
          planned: plan.jobs,
          evaluated: jobs.done ?? 0,
          failed: jobs.dead ?? 0,
          carriedForward: 0,
        },
      },
    });
    return { previewId: preview.id, recorded: "nothing" };
  });
  log.info("preview finished", { preview: preview.id, recipe: recipeId, ref: preview.ref });
  return report ?? ((await getPreview(db, preview.id))?.report as unknown as PreviewReport);
}
