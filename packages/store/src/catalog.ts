import { type Db, json, type Querier } from "./db.ts";
import type { RecipeManifestRecord, RecipeVersionTable, StoredGovernance } from "./schema.ts";

export interface StoredRecipe {
  id: string;
  digest: string;
  version: string;
  kind: RecipeVersionTable["kind"];
  origin: RecipeVersionTable["origin"];
  /** The package of a recipe whose origin is `package`, at the version that was installed. */
  package?: { name: string; version: string };
  file?: string;
  manifest: RecipeManifestRecord;
  /** The bundle or document. Absent for a recipe of the standard catalog, stored before 0.5. */
  source?: string;
}

export interface NewCatalogVersion {
  sourceKey: string;
  controlCommit?: string;
  digest: string;
  config: Record<string, unknown>;
  issues: Array<{ severity: string; code: string; message: string; file?: string; recipeId?: string }>;
  engineVersion: string;
  recipes: StoredRecipe[];
  governance: StoredGovernance;
  /** The control repo's templates, by name. */
  templates?: Record<string, string>;
  /** Built for a preview: stored beside the versions of the catalog, and not one of them. */
  preview?: boolean;
}

export interface CatalogVersion {
  id: number;
  sourceKey: string;
  controlCommit: string | null;
  digest: string;
  config: Record<string, unknown>;
  issues: NewCatalogVersion["issues"];
  engineVersion: string;
  createdAt: Date;
  recipes: StoredRecipe[];
  /** Null for a version built before policies existed: every recipe is enforced everywhere. */
  governance: StoredGovernance | null;
  /** The control repo's templates, by name. Empty for a version built before fixes ran on the server. */
  templates: Record<string, string>;
}

export async function findCatalogVersion(db: Db, sourceKey: string): Promise<number | undefined> {
  return (await db.selectFrom("catalog_version").select("id").where("source_key", "=", sourceKey).executeTakeFirst())?.id;
}

/**
 * Store a catalog version. It is written once and never changed: storing the same source key
 * again returns the version that is already there.
 */
export async function insertCatalogVersion(db: Db, version: NewCatalogVersion): Promise<number> {
  return db.transaction().execute(async (tx) => {
    const inserted = await tx
      .insertInto("catalog_version")
      .values({
        source_key: version.sourceKey,
        control_commit: version.controlCommit ?? null,
        digest: version.digest,
        config: json(version.config),
        issues: json(version.issues),
        governance: json(version.governance),
        templates: json(version.templates ?? {}),
        engine_version: version.engineVersion,
        preview: version.preview ?? false,
      })
      .onConflict((conflict) => conflict.column("source_key").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!inserted) {
      return (await tx.selectFrom("catalog_version").select("id").where("source_key", "=", version.sourceKey).executeTakeFirstOrThrow()).id;
    }
    for (const recipe of version.recipes) {
      await tx
        .insertInto("recipe_version")
        .values({
          digest: recipe.digest,
          recipe_id: recipe.id,
          version: recipe.version,
          kind: recipe.kind,
          origin: recipe.origin,
          file: recipe.file ?? null,
          manifest: json(recipe.manifest),
          source: recipe.source ?? null,
        })
        .onConflict((conflict) => conflict.column("digest").doNothing())
        .execute();
      await tx
        .insertInto("catalog_recipe")
        .values({
          catalog_version_id: inserted.id,
          recipe_id: recipe.id,
          digest: recipe.digest,
          origin: recipe.origin,
          package: recipe.package?.name ?? null,
          package_version: recipe.package?.version ?? null,
        })
        .execute();
      // What the installation knows of a recipe — its title, its severity, where it was last
      // seen — is what the catalog says, not what a branch somebody is trying says.
      if (version.preview) continue;
      await tx
        .insertInto("recipe")
        .values({
          id: recipe.id,
          title: recipe.manifest.title,
          severity: recipe.manifest.severity,
          category: recipe.manifest.category ?? null,
          last_catalog_version_id: inserted.id,
        })
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet({
            title: recipe.manifest.title,
            severity: recipe.manifest.severity,
            category: recipe.manifest.category ?? null,
            last_catalog_version_id: inserted.id,
          }),
        )
        .execute();
    }
    return inserted.id;
  });
}

export async function loadCatalogVersion(db: Db, id: number): Promise<CatalogVersion | undefined> {
  const row = await db.selectFrom("catalog_version").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) return undefined;
  const recipes = await db
    .selectFrom("catalog_recipe")
    .innerJoin("recipe_version", "recipe_version.digest", "catalog_recipe.digest")
    .select([
      "recipe_version.recipe_id",
      "recipe_version.digest",
      "recipe_version.version",
      "recipe_version.kind",
      "recipe_version.origin",
      "recipe_version.file",
      "recipe_version.manifest",
      "recipe_version.source",
      "catalog_recipe.origin as catalog_origin",
      "catalog_recipe.package",
      "catalog_recipe.package_version",
    ])
    .where("catalog_recipe.catalog_version_id", "=", id)
    .orderBy("recipe_version.recipe_id")
    .execute();
  return {
    id: row.id,
    sourceKey: row.source_key,
    controlCommit: row.control_commit,
    digest: row.digest,
    config: row.config,
    issues: row.issues,
    governance: row.governance,
    templates: row.templates ?? {},
    engineVersion: row.engine_version,
    createdAt: row.created_at,
    recipes: recipes.map((recipe) => {
      const stored: StoredRecipe = {
        id: recipe.recipe_id,
        digest: recipe.digest,
        version: recipe.version,
        kind: recipe.kind,
        origin: recipe.catalog_origin ?? recipe.origin,
        manifest: recipe.manifest,
      };
      if (recipe.package !== null && recipe.package_version !== null) {
        stored.package = { name: recipe.package, version: recipe.package_version };
      }
      if (recipe.file !== null) stored.file = recipe.file;
      if (recipe.source !== null) stored.source = recipe.source;
      return stored;
    }),
  };
}

/** The catalog version of the latest run that got as far as having one. */
export async function activeCatalogVersionId(db: Db): Promise<number | undefined> {
  const row = await db
    .selectFrom("run")
    .select("catalog_version_id")
    .where("catalog_version_id", "is not", null)
    // A preview runs with a catalog of its own, which is never the active one.
    .where("kind", "<>", "preview")
    .where("status", "in", ["running", "completed"])
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.catalog_version_id ?? undefined;
}

/**
 * The catalog version of the latest run that read the control repo, whatever became of the run
 * afterwards: what the control repo said when it was last read. A version that was built earlier
 * and found again counts — a control repo that is put back as it was is read as it was — and
 * one of a preview never does. `beforeRun` leaves that run and the later ones out.
 */
export async function lastReadCatalogVersionId(db: Querier, beforeRun?: number): Promise<number | undefined> {
  let query = db.selectFrom("run").select("catalog_version_id").where("catalog_version_id", "is not", null).where("kind", "<>", "preview");
  if (beforeRun !== undefined) query = query.where("id", "<", beforeRun);
  return (await query.orderBy("id", "desc").limit(1).executeTakeFirst())?.catalog_version_id ?? undefined;
}

/** The newest version of the catalog: what the control repo says now. Not one that was built for a preview. */
export async function newestCatalogVersionId(db: Querier): Promise<number | undefined> {
  return (
    await db.selectFrom("catalog_version").select("id").where("preview", "=", false).orderBy("id", "desc").limit(1).executeTakeFirst()
  )?.id;
}
