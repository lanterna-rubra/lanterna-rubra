/** How the API handles what must not leak: tokens and session ids. */
import { timingSafeEqual } from "node:crypto";

import { sha256Hex } from "@lanterna-rubra/core";

/** What is stored of a secret. The secret itself is never written anywhere. */
export const hashSecret = (secret: string): string => sha256Hex(secret);

const bytes = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest();

/** Compare two secrets without revealing, through timing, how much of a guess was right. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(bytes(a), bytes(b));
}
