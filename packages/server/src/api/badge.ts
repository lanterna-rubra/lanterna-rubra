/**
 * The score badge (S15): a small picture of a repository's grade and score, for a README.
 *
 * A README is fetched by the provider's image proxy, which cannot sign in — so a badge is
 * served without sign-in. What stands in for the sign-in is the address: it contains a key
 * that cannot be guessed, one per repository, and says nothing about which repository it is.
 * Off unless the installation switches it on, because a grade is information about a
 * repository that may be private.
 */
import type { Db } from "@lanterna-rubra/store";

import { pathOf, type Register } from "./http.ts";
import { ApiError, type Route, route } from "./route.ts";
import * as s from "./schemas.ts";

export const badgePath = (key: string) => `/badges/${key}.svg`;

/** The grade ramp of the UI's light appearance, and the ink that reads on each step. */
const GRADES: Record<string, { fill: string; ink: string }> = {
  A: { fill: "#84b9f3", ink: "#0b0b0b" },
  B: { fill: "#519ced", ink: "#0b0b0b" },
  C: { fill: "#257de0", ink: "#0b0b0b" },
  D: { fill: "#1b64be", ink: "#ffffff" },
  F: { fill: "#0e3d7e", ink: "#ffffff" },
};
const UNSCORED = { fill: "#6b7280", ink: "#ffffff" };
const LABEL = "standards";

/** Roughly how wide a text is at 11 px in a sans-serif face; the picture then holds the text to it. */
const widthOf = (text: string) =>
  Math.round([...text].reduce((sum, char) => sum + (/[A-Z0-9]/.test(char) ? 7.6 : /[ ·]/.test(char) ? 3.8 : 6.4), 0));

/**
 * The picture. Everything in it comes from a grade and a number: nothing a repository or a
 * person wrote is ever part of it.
 */
export function badgeSvg(score: { grade: string | null; score: number | null }): string {
  const known = score.grade !== null && score.score !== null ? GRADES[score.grade] : undefined;
  const value = known ? `${score.grade} · ${Math.round(score.score as number)}` : "not scored";
  const said = known ? `${LABEL}: grade ${score.grade}, ${Math.round(score.score as number)} of 100` : `${LABEL}: not scored`;
  const { fill, ink } = known ?? UNSCORED;
  const [labelText, valueText] = [widthOf(LABEL), widthOf(value)];
  const [left, right] = [labelText + 14, valueText + 14];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${left + right}" height="20" viewBox="0 0 ${left + right} 20" role="img" aria-label="${said}">` +
    `<title>${said}</title>` +
    `<clipPath id="r"><rect width="${left + right}" height="20" rx="4"/></clipPath>` +
    `<g clip-path="url(#r)"><rect width="${left}" height="20" fill="#3a3f47"/><rect x="${left}" width="${right}" height="20" fill="${fill}"/></g>` +
    `<g font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">` +
    `<text x="${left / 2}" y="14" fill="#ffffff" textLength="${labelText}" lengthAdjust="spacingAndGlyphs">${LABEL}</text>` +
    `<text x="${left + right / 2}" y="14" fill="${ink}" font-weight="bold" textLength="${valueText}" lengthAdjust="spacingAndGlyphs">${value}</text>` +
    `</g></svg>`
  );
}

/** `GET /badges/<key>.svg`, answered to anyone who has the address — when badges are switched on. */
export function registerBadges(
  register: Register,
  options: { db: Db; enabled: () => Promise<boolean>; fail: (error: ApiError) => Response },
): void {
  register("GET", "/badges/:file", async (request) => {
    const missing = () => options.fail(new ApiError(404, "not_found", `${pathOf(request)} does not exist`));
    const key = /^([0-9a-f]{32})\.svg$/.exec((request.params as { file: string }).file)?.[1];
    // Switched off, an address that was handed out answers like one that never was.
    if (key === undefined || !(await options.enabled())) return missing();
    const row = await options.db
      .selectFrom("repository")
      .leftJoin("repository_score", "repository_score.repository_id", "repository.id")
      .select(["repository_score.grade", "repository_score.score"])
      .where("repository.badge_key", "=", key)
      .where("repository.deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) return missing();
    return new Response(badgeSvg(row), {
      headers: {
        "content-type": "image/svg+xml; charset=utf-8",
        // An image proxy keeps what it fetched; five minutes is how stale a README may be.
        "cache-control": "public, max-age=300",
        "content-security-policy": "default-src 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  });
}

export const badgeRoutes: Route[] = [
  route({
    method: "get",
    path: "/repositories/{id}/badge",
    summary: "Where the score badge of a repository is served, if the installation serves badges",
    tag: "Scores",
    permission: "scores:read",
    resource: "repository",
    params: s.idParam,
    response: s.badge,
    async handler({ db, badges, params }) {
      const row = await db.selectFrom("repository").select("badge_key").where("id", "=", params.id).executeTakeFirst();
      if (!row) throw new ApiError(404, "not_found", `Repository ${params.id} does not exist`);
      const enabled = await badges();
      return { enabled, path: enabled ? badgePath(row.badge_key) : null };
    },
  }),
];
