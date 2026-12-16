/**
 * Policies, exemptions and scoring applied to the raw results of one repository. `lr run` and
 * the server's tests share it, so that "local equals production" is one function, not two.
 */
import type { Severity, Status } from "./model/index.ts";
import { type AppliedEnforcement, effectiveStatus, type Exemption, type Resolution } from "./policy.ts";
import { DEFAULT_SCORING, type RepositoryScore, scoreRepository, type ScoringRules, weightOf } from "./score.ts";

export interface GovernedResult {
  recipeId: string;
  /** What the recipe found. */
  rawStatus: Status;
  /** What counts: `exempt` when an active exemption covers a conclusive result. */
  status: Status;
  /** `null` for a recipe no policy applies: evaluated because another recipe depends on it, or because it was asked for. */
  enforcement: AppliedEnforcement | null;
  /** What the result weighs in the score; `null` when it is not applied. */
  weight: number | null;
  /** The policy that decided. */
  policy: string | null;
  exemption: Pick<Exemption, "id" | "reason" | "ticket" | "expires" | "permanent"> | null;
}

export interface GovernedRepository {
  results: GovernedResult[];
  /** Over the applied results only. */
  score: RepositoryScore;
}

export function governOutcomes(
  outcomes: Iterable<{ recipeId: string; status: Status; severity: Severity }>,
  resolution: Resolution,
  exemptions: ReadonlyMap<string, Exemption>,
  rules: ScoringRules = DEFAULT_SCORING,
): GovernedRepository {
  const results: GovernedResult[] = [];
  const scored = [];
  for (const outcome of outcomes) {
    const applied = resolution.applied.get(outcome.recipeId);
    const exemption = applied ? exemptions.get(outcome.recipeId) : undefined;
    const status = effectiveStatus(outcome.status, exemption !== undefined);
    const result: GovernedResult = {
      recipeId: outcome.recipeId,
      rawStatus: outcome.status,
      status,
      enforcement: applied?.enforcement ?? null,
      weight: applied ? weightOf({ severity: outcome.severity, weight: applied.weight }, rules) : null,
      policy: applied?.policy ?? null,
      exemption: null,
    };
    if (exemption) {
      result.exemption = { id: exemption.id, reason: exemption.reason, permanent: exemption.permanent };
      if (exemption.ticket !== undefined) result.exemption.ticket = exemption.ticket;
      if (exemption.expires !== undefined) result.exemption.expires = exemption.expires;
    }
    results.push(result);
    if (applied) {
      scored.push({
        status,
        enforcement: applied.enforcement,
        severity: outcome.severity,
        ...(applied.weight === undefined ? {} : { weight: applied.weight }),
      });
    }
  }
  return { results, score: scoreRepository(scored, rules) };
}
