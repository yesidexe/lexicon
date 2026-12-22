import { parseRichSegments } from "@/lib/text-tokens";

export type StudyDisplayMode = "reading" | "cloze" | "listening";

export interface ClozeDiffChar {
  char: string;
  status: "match" | "wrong" | "missing" | "extra";
}

export interface ClozeCheckResult {
  isExact: boolean;
  expected: string;
  typedClean: string;
  diff: ClozeDiffChar[];
}

export function extractClozeTargets(en: string): string[] {
  const segments = parseRichSegments(en);
  const targets: string[] = [];
  for (const seg of segments) {
    if (!seg.isBold) continue;
    const text = seg.tokens
      .map((t) => t.text)
      .join("")
      .trim();
    if (text) targets.push(text);
  }
  return targets;
}

/**
 * Bucketed blank width in `ch` units so the blank feels proportional
 * without revealing the exact character count.
 */
export function buildClozeBlankWidthCh(target: string): number {
  const len = target.trim().length;
  if (len <= 5) return 7;
  if (len <= 9) return 10;
  if (len <= 14) return 13;
  return 17;
}

export function buildClozeHint(targets: string[]): string {
  return targets
    .map((target) =>
      target
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => {
          const clean = word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
          if (clean.length <= 1) return word;
          return `${clean[0]}${"·".repeat(Math.min(7, clean.length - 1))}`;
        })
        .join(" ")
    )
    .join(" · ");
}

export function normalizeClozeAnswer(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .trim()
    .toLowerCase()
    .replace(/^[.,!?;:"()[\]{}]+|[.,!?;:"()[\]{}]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Compares user's typed Cloze answer against the expected target(s),
 * returning an exactness flag and a character-level LCS diff.
 */
export function compareClozeAnswer(
  typed: string,
  targets: string[]
): ClozeCheckResult {
  const expectedRaw = targets.join(" ").trim();
  const expectedNorm = normalizeClozeAnswer(expectedRaw);
  const typedNorm = normalizeClozeAnswer(typed);

  if (typedNorm === expectedNorm) {
    return {
      isExact: true,
      expected: expectedRaw,
      typedClean: typed.trim(),
      diff: Array.from(expectedNorm).map((char) => ({
        char,
        status: "match",
      })),
    };
  }

  const a = Array.from(typedNorm);
  const b = Array.from(expectedNorm);
  const n = a.length;
  const m = b.length;

  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  );
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const diff: ClozeDiffChar[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      diff.push({ char: a[i], status: "match" });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] === dp[i][j + 1] && i + 1 <= n && j + 1 <= m) {
      // Substitution: show wrong typed char
      diff.push({ char: a[i], status: "wrong" });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] > dp[i][j + 1]) {
      diff.push({ char: a[i], status: "extra" });
      i += 1;
    } else {
      diff.push({ char: b[j], status: "missing" });
      j += 1;
    }
  }
  while (i < n) {
    diff.push({ char: a[i], status: "extra" });
    i += 1;
  }
  while (j < m) {
    diff.push({ char: b[j], status: "missing" });
    j += 1;
  }

  return {
    isExact: false,
    expected: expectedRaw,
    typedClean: typed.trim(),
    diff,
  };
}
