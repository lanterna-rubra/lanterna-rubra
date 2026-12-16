/**
 * The repository score (SPEC §7.1).
 *
 * One function, used by `lr run` and by the server alike, so that a score seen locally is the
 * score production stores.
 */
import { SEVERITIES, type Severity, type Status, STATUSES } from "./model/index.ts";
import type { AppliedEnforcement } from "./policy.ts";

export const GRADES = ["A", "B", "C", "D", "F"] as const;
export type Grade = (typeof GRADES)[number];

export interface ScoringRules {
  /** Weight of a recipe by its severity, unless a policy gives it one. */
  weights: Record<Severity, number>;
  /** The lowest score of each grade; anything below `D` is an F. */
  grades: { A: number; B: number; C: number; D: number };
  /** The best grade of a repository that fails a critical recipe. `none` turns the cap off. */
  criticalCap: Grade | "none";
}

export const DEFAULT_SCORING: ScoringRules = {
  weights: { critical: 10, high: 5, medium: 2, low: 1 },
  grades: { A: 90, B: 75, C: 60, D: 40 },
  criticalCap: "C",
};

/** One result, as the score sees it. */
export interface ScoredResult {
  /** The effective status. */
  status: Status;
  enforcement: AppliedEnforcement;
  severity: Severity;
  /** A weight given by policy. */
  weight?: number;
}

export type StatusCounts = Record<Status, number>;

export interface RepositoryScore {
  /** 0–100, unrounded. `null` when nothing counts: the repository is unscored. */
  score: number | null;
  grade: Grade | null;
  /** True when the critical cap lowered the grade. */
  capped: boolean;
  passedWeight: number;
  failedWeight: number;
  /** Enforced results by effective status. Only `pass` and `fail` enter the score. */
  enforced: StatusCounts;
  /** Advisory results by effective status: shown next to the score, never in it. */
  advisory: StatusCounts;
  /** Enforced critical recipes that fail. */
  criticalFailures: number;
}

export function emptyCounts(): StatusCounts {
  return Object.fromEntries(STATUSES.map((status) => [status, 0])) as StatusCounts;
}

export function weightOf(result: Pick<ScoredResult, "severity" | "weight">, rules: ScoringRules): number {
  return result.weight ?? rules.weights[result.severity];
}

/** The grade of a score, before any cap. */
export function gradeOf(score: number, rules: ScoringRules): Grade {
  if (score >= rules.grades.A) return "A";
  if (score >= rules.grades.B) return "B";
  if (score >= rules.grades.C) return "C";
  if (score >= rules.grades.D) return "D";
  return "F";
}

/**
 * `score = 100 × Σ weight(passed) ÷ Σ weight(passed + failed)` over enforced recipes whose
 * effective status is `pass` or `fail`. The grade is read from the unrounded score, and the
 * critical cap is applied last.
 */
export function scoreRepository(results: Iterable<ScoredResult>, rules: ScoringRules = DEFAULT_SCORING): RepositoryScore {
  const out: RepositoryScore = {
    score: null,
    grade: null,
    capped: false,
    passedWeight: 0,
    failedWeight: 0,
    enforced: emptyCounts(),
    advisory: emptyCounts(),
    criticalFailures: 0,
  };
  for (const result of results) {
    out[result.enforcement][result.status]++;
    if (result.enforcement !== "enforced") continue;
    if (result.status === "pass") out.passedWeight += weightOf(result, rules);
    else if (result.status === "fail") {
      out.failedWeight += weightOf(result, rules);
      if (result.severity === "critical") out.criticalFailures++;
    }
  }
  const total = out.passedWeight + out.failedWeight;
  if (total <= 0) return out;
  out.score = (100 * out.passedWeight) / total;
  let grade = gradeOf(out.score, rules);
  if (out.criticalFailures > 0 && rules.criticalCap !== "none" && GRADES.indexOf(grade) < GRADES.indexOf(rules.criticalCap)) {
    grade = rules.criticalCap;
    out.capped = true;
  }
  out.grade = grade;
  return out;
}

/** The mean of the scores of scored members; `null` when none is scored. */
export function groupScore(scores: Iterable<number | null>): number | null {
  let sum = 0;
  let count = 0;
  for (const score of scores) {
    if (score === null) continue;
    sum += score;
    count++;
  }
  return count === 0 ? null : sum / count;
}

/** A score as it is shown: one decimal, no trailing `.0`. */
export function formatScore(score: number | null): string {
  if (score === null) return "unscored";
  const rounded = Math.round(score * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Problems with scoring rules, as messages; empty when they are usable. */
export function scoringProblems(rules: ScoringRules): string[] {
  const problems: string[] = [];
  for (const severity of SEVERITIES) {
    const weight = rules.weights[severity];
    if (!(Number.isFinite(weight) && weight >= 0)) problems.push(`weights.${severity}: must be a number, 0 or more`);
  }
  const { A, B, C, D } = rules.grades;
  if (!(A <= 100 && A > B && B > C && C > D && D > 0)) problems.push("grades: must descend from A to D, between 100 and 0");
  return problems;
}
