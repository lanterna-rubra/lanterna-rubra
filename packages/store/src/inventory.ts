import { sql } from "kysely";

import { chunks, type Db, json, type Querier } from "./db.ts";
import type { StoredRateLimit } from "./schema.ts";

export interface ConnectionConfig {
  id: string;
  provider: string;
  organization: string;
  project?: string;
  apiUrl?: string;
  mode?: "read-only" | "read-write";
  allowWorkflows?: boolean;
  /** Absent: the provider's default. */
  pacePerMinute?: number | undefined;
}

/** Make the stored connections match the configuration. A connection that is no longer configured is kept, marked removed. */
export async function syncConnections(db: Db, configured: readonly ConnectionConfig[]): Promise<void> {
  await db.transaction().execute(async (tx) => {
    for (const item of configured) {
      await tx
        .insertInto("connection")
        .values({
          id: item.id,
          provider: item.provider,
          organization: item.organization,
          project: item.project ?? null,
          api_url: item.apiUrl ?? null,
          mode: item.mode ?? "read-only",
          allow_workflows: item.allowWorkflows ?? false,
          pace_per_minute: item.pacePerMinute ?? null,
        })
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet({
            provider: item.provider,
            organization: item.organization,
            project: item.project ?? null,
            api_url: item.apiUrl ?? null,
            mode: item.mode ?? "read-only",
            allow_workflows: item.allowWorkflows ?? false,
            pace_per_minute: item.pacePerMinute ?? null,
            removed_at: null,
          }),
        )
        .execute();
    }
    const ids = configured.map((item) => item.id);
    let removal = tx.updateTable("connection").set({ removed_at: new Date() }).where("removed_at", "is", null);
    if (ids.length > 0) removal = removal.where("id", "not in", ids);
    await removal.execute();
  });
}

export interface RepositoryUpsert {
  providerId: string;
  name: string;
  fullName: string;
  url: string;
  defaultBranch?: string;
  headSha?: string;
  visibility: string;
  archived: boolean;
  disabled: boolean;
  empty: boolean;
  fork: boolean;
  topics: string[];
  languages: string[];
  attributes: Record<string, string | number | boolean | string[]>;
  settings: Record<string, unknown>;
  settingsHash: string;
  descriptorHash: string;
  /** Null when the repository is evaluated; otherwise why it is not. */
  excludedReason: string | null;
  owners?: Array<{ kind: "team" | "user"; id: string; name?: string }>;
  createdAt?: string;
  pushedAt?: string;
}

/**
 * Insert or update one page of repositories, keyed by the provider's immutable identifier:
 * a renamed or transferred repository keeps its row, and with it its history.
 */
export async function upsertRepositories(
  db: Querier,
  connectionId: string,
  rows: readonly RepositoryUpsert[],
  seenAt: Date,
): Promise<void> {
  for (const batch of chunks(rows, 500)) {
    await db
      .insertInto("repository")
      .values(
        batch.map((row) => ({
          connection_id: connectionId,
          provider_id: row.providerId,
          name: row.name,
          full_name: row.fullName,
          url: row.url,
          default_branch: row.defaultBranch ?? null,
          head_sha: row.headSha ?? null,
          visibility: row.visibility,
          archived: row.archived,
          disabled: row.disabled,
          empty: row.empty,
          fork: row.fork,
          topics: json(row.topics),
          languages: json(row.languages),
          attributes: json(row.attributes),
          settings: json(row.settings),
          settings_hash: row.settingsHash,
          descriptor_hash: row.descriptorHash,
          in_scope: row.excludedReason === null,
          excluded_reason: row.excludedReason,
          owners: json(row.owners ?? []),
          provider_created_at: row.createdAt ?? null,
          pushed_at: row.pushedAt ?? null,
          last_seen_at: seenAt,
          deleted_at: null,
        })),
      )
      .onConflict((conflict) =>
        conflict.columns(["connection_id", "provider_id"]).doUpdateSet((eb) => ({
          name: eb.ref("excluded.name"),
          full_name: eb.ref("excluded.full_name"),
          url: eb.ref("excluded.url"),
          default_branch: eb.ref("excluded.default_branch"),
          head_sha: eb.ref("excluded.head_sha"),
          visibility: eb.ref("excluded.visibility"),
          archived: eb.ref("excluded.archived"),
          disabled: eb.ref("excluded.disabled"),
          empty: eb.ref("excluded.empty"),
          fork: eb.ref("excluded.fork"),
          topics: eb.ref("excluded.topics"),
          languages: eb.ref("excluded.languages"),
          attributes: eb.ref("excluded.attributes"),
          settings: eb.ref("excluded.settings"),
          settings_hash: eb.ref("excluded.settings_hash"),
          descriptor_hash: eb.ref("excluded.descriptor_hash"),
          in_scope: eb.ref("excluded.in_scope"),
          excluded_reason: eb.ref("excluded.excluded_reason"),
          owners: eb.ref("excluded.owners"),
          provider_created_at: eb.ref("excluded.provider_created_at"),
          pushed_at: eb.ref("excluded.pushed_at"),
          last_seen_at: eb.ref("excluded.last_seen_at"),
          // A repository that comes back is no longer deleted.
          deleted_at: null,
        })),
      )
      .execute();
  }
}

/**
 * Close a sync that listed every repository of the connection: whatever was not seen in it is
 * gone. Call this only after a complete listing — a page that failed to load must never make
 * repositories look deleted.
 */
export async function completeInventory(db: Db, connectionId: string, seenAt: Date): Promise<{ deleted: number }> {
  return db.transaction().execute(async (tx) => {
    const gone = await tx
      .updateTable("repository")
      .set({ deleted_at: seenAt, in_scope: false, excluded_reason: "deleted" })
      .where("connection_id", "=", connectionId)
      .where("deleted_at", "is", null)
      .where("last_seen_at", "<", seenAt)
      .executeTakeFirst();
    await tx.updateTable("connection").set({ last_synced_at: seenAt, last_sync_error: null }).where("id", "=", connectionId).execute();
    return { deleted: Number(gone.numUpdatedRows) };
  });
}

export async function failInventory(db: Db, connectionId: string, message: string): Promise<void> {
  await db
    .updateTable("connection")
    .set({ last_sync_error: message.slice(0, 2000) })
    .where("id", "=", connectionId)
    .execute();
}

export async function saveDirectory(
  db: Db,
  connectionId: string,
  directory: { members: string[]; teams?: Record<string, string[]> },
  hash: string,
): Promise<void> {
  await db
    .updateTable("connection")
    .set({ directory: json(directory), directory_hash: hash, directory_synced_at: new Date() })
    .where("id", "=", connectionId)
    .execute();
}

/**
 * Record what a provider said about a rate limit. Shared by every process of the installation:
 * each of them reports here, and the queue reads `paused_until` before handing out work.
 */
export async function reportRateLimit(db: Db, connectionId: string, resource: string, limit: StoredRateLimit): Promise<void> {
  await db
    .updateTable("connection")
    .set({ rate_limits: sql`rate_limits || ${json({ [resource]: limit })}::jsonb` })
    .where("id", "=", connectionId)
    .execute();
}

/** Hold back jobs that need this connection's API until the given time. Never shortens an existing pause. */
export async function pauseConnection(db: Db, connectionId: string, until: Date): Promise<void> {
  await db
    .updateTable("connection")
    .set({ paused_until: sql`greatest(coalesce(paused_until, ${until}), ${until})` })
    .where("id", "=", connectionId)
    .execute();
}

export async function inventoryCounts(db: Db): Promise<{ total: number; inScope: number; excluded: Record<string, number> }> {
  const rows = await db
    .selectFrom("repository")
    .select(["excluded_reason", (eb) => eb.fn.countAll<number>().as("count")])
    .groupBy("excluded_reason")
    .execute();
  const excluded: Record<string, number> = {};
  let total = 0;
  let inScope = 0;
  for (const row of rows) {
    const count = Number(row.count);
    total += count;
    if (row.excluded_reason === null) inScope += count;
    else excluded[row.excluded_reason] = count;
  }
  return { total, inScope, excluded };
}
