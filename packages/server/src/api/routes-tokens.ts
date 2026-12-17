/**
 * API tokens that people make (S14): a name, a set of permissions and an end. The server keeps
 * a hash; the token is shown once, in the answer that creates it.
 */
import { createHash, randomBytes } from "node:crypto";

import { type Permission, PERMISSIONS } from "@lanterna-rubra/core";
import { type ApiTokenRow, audit, createApiToken, listApiTokens, revokeApiToken } from "@lanterna-rubra/store";

import { actorOf, ApiError, type Route, route } from "./route.ts";
import * as s from "./schemas.ts";

/** How a token made here begins: what tells it from one configured at deployment, and lets a scanner recognise a leaked one. */
export const MANAGED_TOKEN_PREFIX = "lr_";

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const toToken = (row: ApiTokenRow, now: Date) => ({
  id: row.id,
  name: row.name,
  hint: row.hint,
  permissions: row.permissions,
  state:
    row.revoked_at !== null ? ("revoked" as const) : row.expires_at.getTime() <= now.getTime() ? ("expired" as const) : ("active" as const),
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  expiresAt: row.expires_at.toISOString(),
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
  revokedAt: row.revoked_at?.toISOString() ?? null,
  revokedBy: row.revoked_by,
});

export const tokenRoutes: Route[] = [
  route({
    method: "get",
    path: "/tokens",
    summary: "API tokens made here, newest first — never the tokens themselves",
    tag: "Session",
    permission: "tokens:manage",
    resource: "token",
    response: s.page(s.apiToken),
    async handler({ db }) {
      const now = new Date();
      return { items: (await listApiTokens(db)).map((row) => toToken(row, now)), nextCursor: null };
    },
  }),

  route({
    method: "post",
    path: "/tokens",
    summary: "Make an API token. The answer is the only time the token is shown.",
    tag: "Session",
    permission: "tokens:manage",
    resource: "token",
    body: s.newApiToken,
    status: 201,
    response: s.createdApiToken,
    async handler({ db, subject, may, body }) {
      const known = new Set(Object.keys(PERMISSIONS));
      const permissions = [...new Set(body.permissions)].sort();
      const problems: Array<{ path: string; message: string }> = [];
      for (const permission of permissions) {
        if (!known.has(permission)) problems.push({ path: "permissions", message: `"${permission}" is not a permission` });
        // A token that could make tokens would outlive its own end, and its maker's leaving.
        else if (permission === "tokens:manage") problems.push({ path: "permissions", message: "A token cannot manage tokens" });
        // Nobody hands out what they do not have.
        else if (!(await may(permission as Permission)))
          problems.push({ path: "permissions", message: `You do not have "${permission}" to give` });
      }
      if (problems.length > 0) throw new ApiError(400, "invalid_request", "The token cannot have these permissions", problems);

      const token = `${MANAGED_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
      const at = new Date();
      return db.transaction().execute(async (tx) => {
        const row = await createApiToken(tx, {
          name: body.name,
          tokenHash: hashToken(token),
          hint: token.slice(-4),
          permissions,
          createdBy: actorOf(subject),
          at,
          expiresAt: new Date(at.getTime() + body.expiresInDays * 86_400_000),
        });
        await audit(tx, {
          actor: actorOf(subject),
          action: "token.created",
          resourceType: "token",
          resourceId: String(row.id),
          detail: { name: row.name, permissions, expiresAt: row.expires_at.toISOString() },
        });
        return { ...toToken(row, at), token };
      });
    },
  }),

  route({
    method: "post",
    path: "/tokens/{id}/revoke",
    summary: "Revoke an API token: from the next request on, it is not known",
    tag: "Session",
    permission: "tokens:manage",
    resource: "token",
    params: s.idParam,
    response: s.apiToken,
    async handler({ db, subject, params }) {
      const at = new Date();
      return db.transaction().execute(async (tx) => {
        const outcome = await revokeApiToken(tx, params.id, actorOf(subject), at);
        if (!outcome) throw new ApiError(404, "not_found", `Token ${params.id} does not exist`);
        if (outcome.revoked) {
          await audit(tx, {
            actor: actorOf(subject),
            action: "token.revoked",
            resourceType: "token",
            resourceId: String(outcome.row.id),
            detail: { name: outcome.row.name },
          });
        }
        return toToken(outcome.row, at);
      });
    },
  }),
];
