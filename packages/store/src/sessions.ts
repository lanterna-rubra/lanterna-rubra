import type { Selectable } from "kysely";

import { type Db, json } from "./db.ts";
import type { SessionTable } from "./schema.ts";

export type SessionRow = Selectable<SessionTable>;

export interface NewSession {
  idHash: string;
  provider: string;
  subjectKind: "user" | "token";
  subjectId: string;
  login: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  groups?: string[];
  permissions?: readonly string[];
  credentialHash?: string;
  at: Date;
  expiresAt: Date;
}

export async function createSession(db: Db, session: NewSession): Promise<void> {
  await db
    .insertInto("session")
    .values({
      id_hash: session.idHash,
      provider: session.provider,
      subject_kind: session.subjectKind,
      subject_id: session.subjectId,
      login: session.login,
      name: session.name ?? null,
      email: session.email ?? null,
      avatar_url: session.avatarUrl ?? null,
      groups: json(session.groups ?? []),
      permissions: session.permissions === undefined ? null : json([...session.permissions]),
      credential_hash: session.credentialHash ?? null,
      created_at: session.at,
      last_seen_at: session.at,
      expires_at: session.expiresAt,
    })
    .execute();
}

/** How stale "last seen" may be before a request bothers to write it. */
const TOUCH_EVERY_MS = 60_000;

/**
 * The session behind a cookie, if it is still good: not past its absolute end, and seen within
 * the idle time. A session that is not good any more is removed on the way. Seeing it counts as
 * activity, written at most once a minute.
 */
export async function findSession(db: Db, idHash: string, now: Date, idleMs: number): Promise<SessionRow | undefined> {
  const row = await db.selectFrom("session").selectAll().where("id_hash", "=", idHash).executeTakeFirst();
  if (!row) return undefined;
  if (row.expires_at.getTime() <= now.getTime() || now.getTime() - row.last_seen_at.getTime() > idleMs) {
    await db.deleteFrom("session").where("id_hash", "=", idHash).execute();
    return undefined;
  }
  if (now.getTime() - row.last_seen_at.getTime() > TOUCH_EVERY_MS) {
    await db.updateTable("session").set({ last_seen_at: now }).where("id_hash", "=", idHash).execute();
  }
  return row;
}

/** Sign-out. True when there was a session to end. */
export async function endSession(db: Db, idHash: string): Promise<SessionRow | undefined> {
  return db.deleteFrom("session").where("id_hash", "=", idHash).returningAll().executeTakeFirst();
}

/** Remove what has run out; called when someone signs in, so that the table does not grow with the years. */
export async function deleteExpiredSessions(db: Db, now: Date, idleMs: number): Promise<number> {
  const result = await db
    .deleteFrom("session")
    .where((eb) => eb.or([eb("expires_at", "<=", now), eb("last_seen_at", "<", new Date(now.getTime() - idleMs))]))
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/**
 * What the inventory knows about an account: whether it is a member of a connected
 * organization, and of which of its teams — `<organization>/<team>`. Compared without regard to
 * case, as the provider does.
 */
export async function membershipOf(
  db: Db,
  provider: string,
  login: string,
): Promise<{ member: boolean; organizations: string[]; groups: string[] }> {
  const wanted = login.toLowerCase();
  const rows = await db
    .selectFrom("connection")
    .select(["organization", "directory"])
    .where("provider", "=", provider)
    .where("removed_at", "is", null)
    .execute();
  const organizations: string[] = [];
  const groups: string[] = [];
  for (const row of rows) {
    const directory = row.directory;
    // An account is always a member of its own: a connection to a personal account has no member list.
    const member =
      row.organization.toLowerCase() === wanted || (directory?.members ?? []).some((candidate) => candidate.toLowerCase() === wanted);
    if (!member) continue;
    organizations.push(row.organization);
    for (const [team, members] of Object.entries(directory?.teams ?? {})) {
      if (members.some((candidate) => candidate.toLowerCase() === wanted)) groups.push(`${row.organization}/${team}`);
    }
  }
  return { member: organizations.length > 0, organizations: organizations.sort(), groups: groups.sort() };
}
