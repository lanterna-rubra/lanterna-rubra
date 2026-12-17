import type { Selectable } from "kysely";

import { type Db, json, type Querier } from "./db.ts";
import type { ApiTokenTable } from "./schema.ts";

export type ApiTokenRow = Selectable<ApiTokenTable>;

export interface NewApiToken {
  name: string;
  tokenHash: string;
  hint: string;
  permissions: readonly string[];
  createdBy: string;
  at: Date;
  expiresAt: Date;
}

export async function createApiToken(db: Querier, token: NewApiToken): Promise<ApiTokenRow> {
  return db
    .insertInto("api_token")
    .values({
      name: token.name,
      token_hash: token.tokenHash,
      hint: token.hint,
      permissions: json([...token.permissions]),
      created_by: token.createdBy,
      created_at: token.at,
      expires_at: token.expiresAt,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Every token ever made, newest first: a revoked or expired one stays as a record of what existed. */
export async function listApiTokens(db: Querier): Promise<ApiTokenRow[]> {
  return db.selectFrom("api_token").selectAll().orderBy("id", "desc").execute();
}

/** How stale "last used" may be before a request bothers to write it. */
const TOUCH_EVERY_MS = 60_000;

/**
 * The token a request presented, if it is still good: not revoked, not past its end. Using it
 * is recorded, at most once a minute.
 */
export async function findApiToken(db: Db, tokenHash: string, now: Date): Promise<ApiTokenRow | undefined> {
  const row = await db.selectFrom("api_token").selectAll().where("token_hash", "=", tokenHash).executeTakeFirst();
  if (!row || row.revoked_at !== null || row.expires_at.getTime() <= now.getTime()) return undefined;
  if (row.last_used_at === null || now.getTime() - row.last_used_at.getTime() > TOUCH_EVERY_MS) {
    await db.updateTable("api_token").set({ last_used_at: now }).where("id", "=", row.id).execute();
  }
  return row;
}

/** Revoke a token. Answers with the row as it is afterwards, or nothing when there is no such token; revoking twice changes nothing. */
export async function revokeApiToken(
  db: Querier,
  id: number,
  by: string,
  at: Date,
): Promise<{ row: ApiTokenRow; revoked: boolean } | undefined> {
  const revoked = await db
    .updateTable("api_token")
    .set({ revoked_at: at, revoked_by: by })
    .where("id", "=", id)
    .where("revoked_at", "is", null)
    .returningAll()
    .executeTakeFirst();
  if (revoked) return { row: revoked, revoked: true };
  const row = await db.selectFrom("api_token").selectAll().where("id", "=", id).executeTakeFirst();
  return row ? { row, revoked: false } : undefined;
}
