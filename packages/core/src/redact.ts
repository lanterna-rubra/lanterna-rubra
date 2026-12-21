import type { Evidence } from "./model/index.ts";
import { type Mask, maskValue } from "./secrets.ts";

const MASK = "[REDACTED]";
/** Text longer than this is cut before it is scanned, so that redaction is bounded in time. */
const MAX_SCAN_CHARS = 256 * 1024;

/**
 * Patterns of common credentials. Each one is linear: no nested quantifiers, bounded repetition.
 * The second element, when present, is the replacement (it keeps the key and masks the value).
 */
const PATTERNS: Array<[RegExp, string?]> = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g],
  [/\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g],
  [/\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g],
  [/\bglpat-[A-Za-z0-9_-]{20,64}\b/g],
  // A personal access token of Azure DevOps: 84 characters, with the service's mark near the end.
  [/\b[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}\b/g],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,200}\b/g],
  [/\bsk_(?:live|test)_[A-Za-z0-9]{16,128}\b/g],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g],
  [/\beyJ[A-Za-z0-9_-]{8,2048}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,1024}\b/g],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,512}/gi, `$1 ${MASK}`],
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{1,128}):[^\s@/]{1,256}@/gi, `$1:${MASK}@`],
  [
    /\b([A-Za-z0-9_.-]{0,40}(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_.-]{0,20}["']?\s{0,3}[:=]\s{0,3}["']?)[^\s"',;]{6,512}/gi,
    `$1${MASK}`,
  ],
];

/**
 * Mask what looks like a credential — and, given a mask of the secrets handed to recipes, what
 * is one whatever it looks like. Never throws; the result is never longer than the input plus a note.
 */
export function redactText(text: string, mask?: Mask): string {
  try {
    // The known values first, over the whole text: cutting must not leave the tail of one behind.
    const known = mask ? mask(text) : text;
    let out = known.length > MAX_SCAN_CHARS ? `${known.slice(0, MAX_SCAN_CHARS)}… [truncated]` : known;
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement ?? MASK);
    return out;
  } catch {
    return MASK;
  }
}

/** Redact every string inside a JSON-like value, to a bounded depth. */
export function redactValue<T>(value: T, mask?: Mask, depth = 0): T {
  if (typeof value === "string") return redactText(value, mask) as T;
  if (value === null || typeof value !== "object") return value;
  // Below the depth that is scanned for patterns, the known values are still masked.
  if (depth > 8) return mask ? maskValue(value, mask) : value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, mask, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>))
    out[mask ? mask(key) : key] = redactValue(item, mask, depth + 1);
  return out as T;
}

export interface Redactable {
  message?: string;
  evidence: Evidence[];
  error?: { kind: string; message: string };
  logs?: Array<{ level: string; message: string; fields?: Record<string, unknown> }>;
  /** What a recipe hands to its dependents. */
  data?: unknown;
}

/**
 * What is stored about an evaluation, with credentials masked (SPEC §12.1). With a mask of the
 * secrets handed to recipes, their values are removed from every part of it — the data handed
 * to dependents and the paths of the evidence included, which are otherwise left as they are.
 */
export function redactOutcome<T extends Redactable>(outcome: T, mask?: Mask): T {
  const out: T = {
    ...outcome,
    evidence: outcome.evidence.map((item) => {
      const evidence = { ...item, detail: redactText(item.detail, mask) };
      if (mask && typeof item.path === "string") evidence.path = mask(item.path);
      return evidence;
    }),
  };
  if (outcome.message !== undefined) out.message = redactText(outcome.message, mask);
  if (outcome.error) out.error = { ...outcome.error, message: redactText(outcome.error.message, mask) };
  if (outcome.logs) out.logs = outcome.logs.map((entry) => redactValue(entry, mask));
  if (mask && outcome.data !== undefined) out.data = maskValue(outcome.data, mask);
  return out;
}
