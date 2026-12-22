import { type Configuration, DEFAULT_SESSION, storedConfigurationOrNone } from "@lanterna-rubra/declarative";
import { type Db, lastReadCatalogVersionId } from "@lanterna-rubra/store";

/** Who reaches the installation, and for how long: what `access` of the control repo's file decides. */
export interface Access {
  /** Logins that may sign in whether or not they are members of a connected organization. */
  users: readonly string[];
  /** Whether a member of a connected organization may sign in. */
  organizationMembers: boolean;
  /** How long a session lasts without a request. */
  idleMs: number;
  /** How long a session lasts at most. */
  maxMs: number;
  /** Whether score badges are served without sign-in. */
  badges: boolean;
}

/**
 * What the process was started with, for a field the control repo's file does not have: until
 * 1.0 a variable of the environment may still say it. Absent: the default.
 */
export interface StartedAccess {
  users?: readonly string[] | undefined;
  organizationMembers?: boolean | undefined;
  idleMinutes?: number | undefined;
  maxHours?: number | undefined;
  badges?: boolean | undefined;
}

/**
 * Field by field: what the file says, then what the process was started with, then the default.
 * A session is never idle for longer than it lasts, whichever of the two places said which.
 */
export function accessOf(config: Pick<Configuration, "access"> | undefined, started: StartedAccess = {}): Access {
  const file = config?.access;
  const maxHours = file?.session.maxHours ?? started.maxHours ?? DEFAULT_SESSION.maxHours;
  const idleMinutes = Math.min(file?.session.idleMinutes ?? started.idleMinutes ?? DEFAULT_SESSION.idleMinutes, maxHours * 60);
  return {
    users: file?.signIn.users ?? started.users ?? [],
    organizationMembers: file?.signIn.organizationMembers ?? started.organizationMembers ?? true,
    idleMs: idleMinutes * 60_000,
    maxMs: maxHours * 3_600_000,
    badges: file?.badges ?? started.badges ?? false,
  };
}

export interface FollowOptions {
  /** The clock, in milliseconds. A test moves it. */
  now?: () => number;
  /** How long an answer is held before the database is asked whether there is a newer version. */
  holdMs?: number;
}

/** How long the API goes without asking for a newer version: what a change in the file may wait, on top of its run. */
export const ACCESS_HOLD_MS = 5_000;

/**
 * What the control repo said of access when a run last read it, for a process that does not read
 * the control repo itself. Never the version of a preview: that is of a branch nobody merged.
 * The database is asked which version that is when the last answer is older than `holdMs`, and
 * for its configuration only when it is another one than before.
 *
 * Before any run, and where the version cannot be read, the answer is what the process was
 * started with — or what the last version that could be read said.
 */
export function followAccess(db: Db, started: StartedAccess = {}, options: FollowOptions = {}): () => Promise<Access> {
  const now = options.now ?? Date.now;
  const holdMs = options.holdMs ?? ACCESS_HOLD_MS;
  let access = accessOf(undefined, started);
  let version: number | undefined;
  let askedAt: number | undefined;
  let asking: Promise<Access> | undefined;

  const ask = async (): Promise<Access> => {
    const newest = await lastReadCatalogVersionId(db);
    if (newest !== undefined && newest !== version) {
      const row = await db.selectFrom("catalog_version").select("config").where("id", "=", newest).executeTakeFirst();
      const config = storedConfigurationOrNone(row?.config);
      // What cannot be read changes nothing: an invalid file never replaces a valid one, and neither does this.
      if (config !== undefined) access = accessOf(config, started);
      version = newest;
    }
    askedAt = now();
    return access;
  };

  return () => {
    if (askedAt !== undefined && now() - askedAt < holdMs) return Promise.resolve(access);
    // Requests that arrive together share one question.
    asking ??= ask().finally(() => {
      asking = undefined;
    });
    return asking;
  };
}
