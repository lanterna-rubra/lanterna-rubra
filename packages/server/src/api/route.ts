/** What a route is, and the pieces every list handler shares. */
import type { AccessResource, Permission, Subject } from "@lanterna-rubra/core";
import type { Db } from "@lanterna-rubra/store";
import { type Expression, sql, type SqlBool } from "kysely";
import type { z } from "zod";

import type * as s from "./schemas.ts";

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503,
    readonly code: z.infer<typeof s.errorBody>["error"]["code"],
    message: string,
    readonly details?: Array<{ path: string; message: string }>,
  ) {
    super(message);
  }
}

export interface HandlerContext<P, Q, B> {
  db: Db;
  subject: Subject;
  /** Whether the caller may do something else as well, by the same policy that let it in here. */
  may(permission: Permission): Promise<boolean>;
  /** Whether this installation serves score badges, now. */
  badges: () => Promise<boolean>;
  params: P;
  query: Q;
  body: B;
}

export interface Route<P = unknown, Q = unknown, B = unknown> {
  method: "get" | "post";
  /** Below `/api/v1`, with `{name}` for path parameters. */
  path: string;
  summary: string;
  tag: string;
  /** What `AccessPolicy.can` is asked: this permission, about this kind of resource. */
  permission: Permission;
  resource: string;
  /**
   * For a list: what one item is about. The policy is asked for each, and an item it denies is
   * left out — so that hiding a repository hides it in every list, whatever the list is of.
   */
  itemResource?(item: any): AccessResource | undefined;
  /** For an answer that is not a list and still names resources: the same, done by the route. */
  redact?(result: any, allowed: (resource: AccessResource) => Promise<boolean>): Promise<unknown>;
  params?: z.ZodType<P>;
  query?: z.ZodType<Q>;
  body?: z.ZodType<B>;
  status?: 200 | 201 | 202;
  response: z.ZodType;
  handler(context: HandlerContext<P, Q, B>): Promise<unknown>;
}

/** How a subject is named in the audit log and on a run it asked for: readable, and unambiguous. */
export const actorOf = (subject: Subject): string =>
  subject.kind === "user" && subject.login !== undefined
    ? `${subject.login} (${subject.id})`
    : subject.kind === "token" && subject.name !== undefined
      ? `${subject.name} (${subject.id})`
      : subject.id;

/** The repository an item is about, for {@link Route.itemResource}. */
export const ofRepository = (item: { repositoryId: number }): AccessResource => ({ type: "repository", id: String(item.repositoryId) });

export function route<P, Q, B>(definition: Route<P, Q, B>): Route {
  return definition as unknown as Route;
}

export const encodeCursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export function decodeCursor<T>(cursor: string | undefined): T | undefined {
  if (cursor === undefined) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as T;
  } catch {
    throw new ApiError(400, "invalid_request", "The cursor is not one this API issued", [
      { path: "cursor", message: "not a valid cursor" },
    ]);
  }
}

/** Cut a result of `limit + 1` rows into a page and the cursor of the next one. */
export function paged<Row, Item>(
  rows: Row[],
  limit: number,
  cursorOf: (row: Row) => unknown,
  map: (row: Row) => Item,
): { items: Item[]; nextCursor: string | null } {
  const more = rows.length > limit;
  const kept = more ? rows.slice(0, limit) : rows;
  return { items: kept.map(map), nextCursor: more ? encodeCursor(cursorOf(kept.at(-1) as Row)) : null };
}

/**
 * What the built-in attributes of a selector are in a `repository` row, as JSON. The list is the
 * one `repositoryAttributes` of the core has; a test holds the two together (POL2).
 */
const BUILT_IN: Record<string, ReturnType<typeof sql<unknown>>> = {
  provider: sql`(select to_jsonb(connection.provider) from connection where connection.id = repository.connection_id)`,
  name: sql`to_jsonb(repository.name)`,
  full_name: sql`to_jsonb(repository.full_name)`,
  default_branch: sql`to_jsonb(repository.default_branch)`,
  visibility: sql`to_jsonb(repository.visibility)`,
  topics: sql`repository.topics`,
  languages: sql`repository.languages`,
};

/**
 * `name:value` filters over repository attributes, as conditions on a `repository` row in scope
 * of the query. They mean what a selector means (S6): the attribute is one of the built-in ones
 * unless the inventory has one of that name; a scalar must equal the value, as text; a list
 * must contain it.
 */
export function attributeConditions(filters: readonly string[] | undefined): Expression<SqlBool>[] {
  return (filters ?? []).map((filter) => {
    const separator = filter.indexOf(":");
    if (separator <= 0)
      throw new ApiError(400, "invalid_request", "An attribute filter is written name:value", [
        { path: "attribute", message: `"${filter}" is not name:value` },
      ]);
    const name = filter.slice(0, separator);
    const value = filter.slice(separator + 1);
    const builtIn = Object.hasOwn(BUILT_IN, name) ? BUILT_IN[name] : undefined;
    const actual = builtIn ? sql`coalesce(repository.attributes -> ${name}, ${builtIn})` : sql`repository.attributes -> ${name}`;
    return sql<SqlBool>`exists (select 1 from (select ${actual} as it) as attribute, jsonb_array_elements_text(case when jsonb_typeof(attribute.it) = 'array' then attribute.it else jsonb_build_array(attribute.it) end) as item where attribute.it is not null and jsonb_typeof(attribute.it) <> 'null' and item = ${value})`;
  });
}
