export type InboxMatchKind =
  | "in_deck_exact"
  | "in_deck_usage"
  | "in_deck_typo"
  | "in_deck_split"
  | "in_deck_root"
  | "pending";

export interface DeckEntryLike {
  slug: string;
  term: string;
}

export interface DeckSenseLike {
  entrySlug: string;
  en: string;
  meaningEs?: string;
}

export type InboxMatchConfidence = "exact" | "high" | "low";

export interface InboxDeckMatch {
  kind: InboxMatchKind;
  confidence: InboxMatchConfidence;
  statusLabel: string;
  statusDetail: string;
  isResolvedInDeck: boolean;
  inDeckSlug: string | null;
  inDeckTerm: string | null;
  secondaryMatches?: { slug: string; term: string }[];
}

const BOLD_SPAN_RE = /\*\*(.+?)\*\*/g;

const IRREGULAR_ROOTS: Record<string, string> = {
  am: "be",
  is: "be",
  are: "be",
  was: "be",
  were: "be",
  been: "be",
  being: "be",
  brought: "bring",
  bought: "buy",
  caught: "catch",
  chose: "choose",
  chosen: "choose",
  came: "come",
  did: "do",
  done: "do",
  drew: "draw",
  drawn: "draw",
  drove: "drive",
  driven: "drive",
  ate: "eat",
  eaten: "eat",
  fell: "fall",
  fallen: "fall",
  felt: "feel",
  fought: "fight",
  found: "find",
  flew: "fly",
  flown: "fly",
  forgot: "forget",
  forgotten: "forget",
  got: "get",
  gotten: "get",
  gave: "give",
  given: "give",
  went: "go",
  gone: "go",
  grew: "grow",
  grown: "grow",
  had: "have",
  has: "have",
  heard: "hear",
  held: "hold",
  kept: "keep",
  knew: "know",
  known: "know",
  laid: "lay",
  led: "lead",
  left: "leave",
  lost: "lose",
  made: "make",
  meant: "mean",
  met: "meet",
  paid: "pay",
  ran: "run",
  said: "say",
  saw: "see",
  seen: "see",
  sold: "sell",
  sent: "send",
  shook: "shake",
  shaken: "shake",
  slept: "sleep",
  spoke: "speak",
  spoken: "speak",
  spent: "spend",
  stood: "stand",
  struck: "strike",
  took: "take",
  taken: "take",
  taught: "teach",
  told: "tell",
  thought: "think",
  threw: "throw",
  thrown: "throw",
  understood: "understand",
  woke: "wake",
  woken: "wake",
  wore: "wear",
  worn: "wear",
  won: "win",
  wrote: "write",
  written: "write",
};

function stripEdgePunctuation(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/…/g, "")
    .replace(/^[\s{}[\]().,!?;:"“”']+/, "")
    .replace(/[\s{}[\]().,!?;:"“”']+$/, "")
    .replace(/\s+/g, " ");
}

function normalizePhrase(raw: string): string {
  const cleaned = stripEdgePunctuation(raw).replace(/\./g, "");
  return cleaned.replace(/\s+/g, " ").trim();
}

function normalizeCompact(raw: string): string {
  return normalizePhrase(raw).replace(/[-_\s']/g, "");
}

function normalizeVerbTokens(phrase: string): string {
  return phrase
    .split(" ")
    .map((tok) => IRREGULAR_ROOTS[tok] ?? tok)
    .join(" ");
}

function normalizeSkeleton(phrase: string): string {
  return phrase
    .split(" ")
    .filter(
      (tok) =>
        tok &&
        !/^(?:it|them|that|this|me|you|us|him|her|someone|somebody|something|one)$/.test(
          tok
        )
    )
    .map((tok) => stemWord(tok)[0] ?? tok)
    .join(" ");
}

function stemPhrase(phrase: string): string {
  return phrase
    .split(" ")
    .filter(Boolean)
    .map((tok) => stemWord(tok)[0] ?? tok)
    .join(" ");
}

function stemWord(word: string): string[] {
  const w = word.toLowerCase();
  const candidates = new Set<string>();
  if (IRREGULAR_ROOTS[w]) candidates.add(IRREGULAR_ROOTS[w]);
  if (w.endsWith("ies") && w.length > 4) candidates.add(`${w.slice(0, -3)}y`);
  if (w.endsWith("es") && w.length > 3) candidates.add(w.slice(0, -2));
  if (w.endsWith("s") && w.length > 3) candidates.add(w.slice(0, -1));
  if (w.endsWith("ied") && w.length > 4) candidates.add(`${w.slice(0, -3)}y`);
  if (w.endsWith("ed") && w.length > 4) {
    const base = w.slice(0, -2);
    if (base.length >= 3 && base.at(-1) === base.at(-2) && !/(ss|ll|ff|zz)$/.test(base)) {
      candidates.add(base.slice(0, -1));
    }
    candidates.add(base);
    candidates.add(`${base}e`);
    if (base.length >= 3 && base.at(-1) === base.at(-2)) {
      candidates.add(base.slice(0, -1));
    }
  }
  if (w.endsWith("ing") && w.length > 5) {
    const base = w.slice(0, -3);
    if (base.length >= 3 && base.at(-1) === base.at(-2) && !/(ss|ll|ff|zz)$/.test(base)) {
      candidates.add(base.slice(0, -1));
    }
    candidates.add(base);
    candidates.add(`${base}e`);
    if (base.length >= 3 && base.at(-1) === base.at(-2)) {
      candidates.add(base.slice(0, -1));
    }
  }
  candidates.delete(w);
  return Array.from(candidates);
}

/** Damerau-Levenshtein distance (supports adjacent character transpositions like ai<->ia). */
export function damerauLevenshtein(a: string, b: string): number {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;

  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  );
  for (let i = 0; i <= n; i += 1) dp[i][0] = i;
  for (let j = 0; j <= m; j += 1) dp[0][j] = j;

  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[n][m];
}

function expandTermKeys(entry: DeckEntryLike): string[] {
  const keys = new Set<string>();
  const addKey = (k: string) => {
    const norm = normalizePhrase(k);
    if (norm) keys.add(norm);
  };

  addKey(entry.slug);
  addKey(entry.slug.replace(/-/g, " "));
  addKey(entry.term);

  // Split by '/', 'vs.', ',' so "income vs. revenue" -> ["income", "revenue"]
  const rawParts = entry.term.split(/\s*(?:\/|,|\bvs\.?)\s*/i);
  for (const part of rawParts) {
    const full = normalizePhrase(part);
    if (full) keys.add(full);

    const noParens = normalizePhrase(part.replace(/\([^)]*\)/g, " "));
    if (noParens) {
      keys.add(noParens);
      // Allow "a bunch of" -> "bunch of", "keep a lid on" -> "keep a lid"
      if (/^(?:a|an)\s+/.test(noParens)) {
        keys.add(noParens.replace(/^(?:a|an)\s+/, "").trim());
      }
      if (noParens.startsWith("be ")) {
        const rest = noParens.slice(3);
        for (const cop of ["is", "are", "was", "were", "been", "being"]) {
          keys.add(`${cop} ${rest}`);
        }
      }
      // Allow idiomatic "get <word> of" -> "<word>" (e.g. "get rid of" -> "rid")
      const getOfMatch = noParens.match(/^get\s+([a-z]{3,})\s+(?:of|on|in|to)$/);
      if (getOfMatch) {
        keys.add(getOfMatch[1]);
      }
      const words = noParens.split(" ");
      if (words.length >= 3 && /^(on|off|of|up|out|in|to|for)$/.test(words.at(-1)!)) {
        keys.add(words.slice(0, -1).join(" "));
      }
    }
  }

  return Array.from(keys);
}

export class DeckInboxMatcher {
  private readonly exactIndex = new Map<string, DeckEntryLike>();
  private readonly compactIndex = new Map<string, DeckEntryLike>();
  private readonly usageIndex = new Map<string, DeckEntryLike>();
  private readonly stemPhraseIndex = new Map<string, DeckEntryLike>();
  private readonly skeletonIndex = new Map<string, DeckEntryLike>();
  private readonly fuzzyCandidates: Array<{ key: string; entry: DeckEntryLike }> = [];

  constructor(entries: DeckEntryLike[], senses: DeckSenseLike[]) {
    const bySlug = new Map<string, DeckEntryLike>();
    const registerPhraseAliases = (phrase: string, entry: DeckEntryLike) => {
      const stemmed = stemPhrase(normalizeVerbTokens(phrase));
      if (stemmed && !this.stemPhraseIndex.has(stemmed)) {
        this.stemPhraseIndex.set(stemmed, entry);
      }
      const skeleton = normalizeSkeleton(normalizeVerbTokens(phrase));
      if (
        skeleton &&
        skeleton.includes(" ") &&
        !this.skeletonIndex.has(skeleton)
      ) {
        this.skeletonIndex.set(skeleton, entry);
      }
    };

    for (const entry of entries) {
      bySlug.set(entry.slug, entry);
      for (const key of expandTermKeys(entry)) {
        if (!this.exactIndex.has(key)) {
          this.exactIndex.set(key, entry);
          this.fuzzyCandidates.push({ key, entry });
        }
        registerPhraseAliases(key, entry);
        const compact = normalizeCompact(key);
        if (compact && !this.compactIndex.has(compact)) {
          this.compactIndex.set(compact, entry);
        }
      }
      // Special suffix pattern like "-ish" -> "ish"
      const suffixMatch = entry.term.trim().toLowerCase().match(/^-([a-z]{2,})$/);
      if (suffixMatch) {
        this.exactIndex.set(`-${suffixMatch[1]}`, entry);
        this.exactIndex.set(suffixMatch[1], entry);
      }
    }

    for (const sense of senses) {
      const entry = bySlug.get(sense.entrySlug);
      if (!entry) continue;
      BOLD_SPAN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = BOLD_SPAN_RE.exec(sense.en)) !== null) {
        const boldNorm = normalizePhrase(m[1]);
        if (!boldNorm) continue;
        if (!this.usageIndex.has(boldNorm)) {
          this.usageIndex.set(boldNorm, entry);
          if (!this.exactIndex.has(boldNorm)) {
            this.fuzzyCandidates.push({ key: boldNorm, entry });
          }
        }
        registerPhraseAliases(boldNorm, entry);
      }
    }
  }

  match(rawWord: string): InboxDeckMatch {
    const rawTrimmed = rawWord.trim();
    const norm = normalizePhrase(rawTrimmed);
    if (!norm) {
      return {
        kind: "pending",
        confidence: "low",
        statusLabel: "Pendiente",
        statusDetail: "Todavía no aparece en data/vocabulary.json.",
        isResolvedInDeck: false,
        inDeckSlug: null,
        inDeckTerm: null,
      };
    }

    const hadEdgeJunk = rawTrimmed.toLowerCase() !== norm && !rawTrimmed.includes("-");

    // 1. Direct match on entry headwords / aliases
    const exactHit = this.exactIndex.get(norm);
    if (exactHit) {
      if (hadEdgeJunk) {
        return {
          kind: "in_deck_typo",
          confidence: "high",
          statusLabel: "Limpiada y en mazo",
          statusDetail: `Limpiada e incorporada como "${exactHit.term}".`,
          isResolvedInDeck: true,
          inDeckSlug: exactHit.slug,
          inDeckTerm: exactHit.term,
        };
      }
      return {
        kind: "in_deck_exact",
        confidence: "exact",
        statusLabel: "Ya en tu mazo",
        statusDetail: `Disponible en tu biblioteca como "${exactHit.term}".`,
        isResolvedInDeck: true,
        inDeckSlug: exactHit.slug,
        inDeckTerm: exactHit.term,
      };
    }

    // 2. Match ignoring hyphens/spaces (e.g. "worth while" -> "worthwhile", "horsedrawn" -> "horse-drawn")
    const compact = normalizeCompact(rawTrimmed);
    const compactHit = this.compactIndex.get(compact);
    if (compactHit && compact.length >= 4) {
      const isExactVariant = compactHit.term.toLowerCase().replace(/-/g, " ") === norm;
      return {
        kind: isExactVariant ? "in_deck_exact" : "in_deck_typo",
        confidence: isExactVariant ? "exact" : "high",
        statusLabel: isExactVariant ? "Ya en tu mazo" : "Corregida y en mazo",
        statusDetail: isExactVariant
          ? `Disponible en tu biblioteca como "${compactHit.term}".`
          : `Unificada/corregida e incorporada como "${compactHit.term}".`,
        isResolvedInDeck: true,
        inDeckSlug: compactHit.slug,
        inDeckTerm: compactHit.term,
      };
    }

    // 3. Direct, conjugated, or pronoun-flexed match inside bold **targets** / terms
    const phraseVariants = [norm];
    const strippedFiller = norm
      .replace(/^(?:kind of|sort of|i|we|they|he|she|it|you)\s+/, "")
      .trim();
    if (strippedFiller && strippedFiller !== norm) {
      phraseVariants.push(strippedFiller);
    }

    for (const variant of phraseVariants) {
      const usageHit = this.usageIndex.get(variant) ?? this.exactIndex.get(variant);
      if (usageHit) {
        return {
          kind: "in_deck_usage",
          confidence: variant === norm ? "high" : "low",
          statusLabel: "Cubierta en uso",
          statusDetail: `Incluida en una oración de "${usageHit.term}".`,
          isResolvedInDeck: true,
          inDeckSlug: usageHit.slug,
          inDeckTerm: usageHit.term,
        };
      }

      const isMultiWord = variant.includes(" ");
      if (isMultiWord) {
        const verbPhraseHit = this.stemPhraseIndex.get(
          stemPhrase(normalizeVerbTokens(variant))
        );
        if (verbPhraseHit) {
          return {
            kind: "in_deck_usage",
            confidence: "low",
            statusLabel: "Cubierta en uso",
            statusDetail: `Cubierta por conjugación/variación dentro de "${verbPhraseHit.term}".`,
            isResolvedInDeck: true,
            inDeckSlug: verbPhraseHit.slug,
            inDeckTerm: verbPhraseHit.term,
          };
        }
      }

      const skeletonHit = this.skeletonIndex.get(
        normalizeSkeleton(normalizeVerbTokens(variant))
      );
      if (skeletonHit) {
        return {
          kind: "in_deck_usage",
          confidence: "low",
          statusLabel: "Cubierta en uso",
          statusDetail: `Cubierta como expresión en "${skeletonHit.term}".`,
          isResolvedInDeck: true,
          inDeckSlug: skeletonHit.slug,
          inDeckTerm: skeletonHit.term,
        };
      }
    }

    // 4. Merged multiple words like "unlike tweak" where each token >= 3 chars is already in deck
    const rawTokens = norm.split(" ").filter(Boolean);
    if (rawTokens.length >= 2 && rawTokens.length <= 3 && rawTokens.every((t) => t.length >= 3)) {
      const resolvedParts: DeckEntryLike[] = [];
      for (const tok of rawTokens) {
        const hit = this.exactIndex.get(tok) ?? this.usageIndex.get(tok);
        if (hit && !resolvedParts.some((p) => p.slug === hit.slug)) {
          resolvedParts.push(hit);
        } else if (!hit) {
          resolvedParts.length = 0;
          break;
        }
      }
      if (resolvedParts.length >= 2) {
        return {
          kind: "in_deck_split",
          confidence: "high",
          statusLabel: "Separada en mazo",
          statusDetail: `Se dividió en fichas independientes: ${resolvedParts.map((p) => `"${p.term}"`).join(" + ")}.`,
          isResolvedInDeck: true,
          inDeckSlug: resolvedParts[0].slug,
          inDeckTerm: resolvedParts.map((p) => p.term).join(" + "),
          secondaryMatches: resolvedParts.map((p) => ({ slug: p.slug, term: p.term })),
        };
      }
    }

    // 5. Fuzzy typo match (e.g. "relunctantly" -> "reluctantly", "unbaised" -> "unbiased", "beginin" -> "beginning")
    const candidatesToCheck = [norm];
    if (/^(?:let's|lets|i'm|im|you're|he's|she's)\s+/.test(norm)) {
      candidatesToCheck.push(norm.replace(/^(?:let's|lets|i'm|im|you're|he's|she's)\s+/, ""));
    }
    for (const candidate of candidatesToCheck) {
      if (candidate.length < 7) continue;
      let bestEntry: DeckEntryLike | null = null;
      let bestDist = 3;

      for (const item of this.fuzzyCandidates) {
        if (item.key.length < 5) continue;
        if (item.key.includes(" ") !== candidate.includes(" ")) continue;
        if (Math.abs(item.key.length - candidate.length) > 2) continue;

        const dist = damerauLevenshtein(candidate, item.key);
        const allowDist2 =
          dist === 2 &&
          !candidate.endsWith("s") &&
          !candidate.startsWith(item.key) &&
          !item.key.startsWith(candidate) &&
          candidate.slice(0, 5) === item.key.slice(0, 5);

        if ((dist === 1 || allowDist2) && dist < bestDist) {
          bestDist = dist;
          bestEntry = item.entry;
          if (dist === 1) break;
        }
      }

      if (bestEntry) {
        return {
          kind: "in_deck_typo",
          confidence: bestDist === 1 ? "high" : "low",
          statusLabel: "Errata corregida",
          statusDetail: `Corregida e incorporada al mazo como "${bestEntry.term}".`,
          isResolvedInDeck: true,
          inDeckSlug: bestEntry.slug,
          inDeckTerm: bestEntry.term,
        };
      }
    }

    // 6. Single-word inflection / stem lookup (e.g. "bringing" -> "bring")
    if (rawTokens.length === 1) {
      for (const stem of stemWord(norm)) {
        const stemHit = this.exactIndex.get(stem);
        if (stemHit) {
          return {
            kind: "in_deck_root",
            confidence: "low",
            statusLabel: "Raíz ya en mazo",
            statusDetail: `La ficha base "${stemHit.term}" ya existe (sin oración específica con "${rawTrimmed}").`,
            isResolvedInDeck: false,
            inDeckSlug: stemHit.slug,
            inDeckTerm: stemHit.term,
          };
        }
      }
    }

    return {
      kind: "pending",
      confidence: "low",
      statusLabel: "Pendiente",
      statusDetail: "Todavía no aparece en data/vocabulary.json; cópiala a inbox.md cuando quieras procesarla.",
      isResolvedInDeck: false,
      inDeckSlug: null,
      inDeckTerm: null,
    };
  }
}
