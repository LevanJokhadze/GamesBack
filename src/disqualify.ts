// Disqualification: a disqualified account cannot play (rooms or score sheets) until
// `disqualified_until`, unless the player types the unlock phrase. The phrase itself is
// never stored here, only its SHA-256 (override with DISQUALIFY_UNLOCK_SHA256).

import { createHash, timingSafeEqual } from "node:crypto";

const DEFAULT_UNLOCK_SHA256 = "38aa47d722d9e7890b4c9c14b694a956a4667bad788d408272a01b89d5f679a3";

/** Case and extra spaces don't matter. */
export function normalizePhrase(s: unknown): string {
  return String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 100);
}

export function unlockPhraseOk(input: unknown): boolean {
  const want = Buffer.from((process.env.DISQUALIFY_UNLOCK_SHA256 || DEFAULT_UNLOCK_SHA256).toLowerCase(), "hex");
  const got = createHash("sha256").update(normalizePhrase(input)).digest();
  return want.length === got.length && timingSafeEqual(want, got);
}

export function isDisqualified(until: string | null | undefined, now = Date.now()): boolean {
  return !!until && Date.parse(until) > now;
}

// Look-alike letters (Latin digits, Cyrillic, Georgian) folded to plain Latin, for finding
// names that look like "Killa" / "Kila".
const FOLD: Record<string, string> = {
  "1": "i", "!": "i", "|": "l", "0": "o", "3": "e", "4": "a", "@": "a",
  "к": "k", "и": "i", "і": "i", "й": "i", "л": "l", "а": "a", "ы": "i",
  "კ": "k", "ქ": "k", "ყ": "k", "ი": "i", "ლ": "l", "ა": "a",
};

export function foldName(s: string, oneAs = "i"): string {
  return [...s.normalize("NFKD").toLowerCase()]
    .map((c) => (c === "1" ? oneAs : FOLD[c] ?? c))
    .join("")
    .replace(/[^a-z]/g, "");
}

/** Broad net: anything with k-i-l in a row once look-alikes are folded (killa, kila, k1lla, კილა, кила...). */
export function looksLikeKilla(...names: string[]): boolean {
  return names.some((n) => /k+[iy]+l/.test(foldName(n)) || /k+[iy]+l/.test(foldName(n, "l")));
}
