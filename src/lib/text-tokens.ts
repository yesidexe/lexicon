export interface SentenceWordToken {
  text: string;
  lookupWord: string | null;
}

export interface SentenceSegment {
  isBold: boolean;
  tokens: SentenceWordToken[];
}

const WORD_CLEAN_RE =
  /^[^A-Za-z0-9]*?(?:(-[A-Za-z]+)|([A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*)['’]?)[^A-Za-z0-9]*$/;

export function cleanInboxDisplayText(raw: string): string {
  return raw.normalize("NFC").replace(/\s+/g, " ").trim();
}

export function normalizeInboxKey(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .trim()
    .replace(/^[.,;:!?()[\]{}"]+|[.,;:!?()[\]{}"]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Divide una oración con marcadores **objetivo** en segmentos (normal o negrita),
 * manteniendo los espacios dentro de un mismo bloque **...** para que nunca
 * se subrayen o resalten espacios sueltos como cajas separadas.
 */
export function parseRichSegments(input: string): SentenceSegment[] {
  const segments: SentenceSegment[] = [];
  const boldParts = input.split(/(\*\*.*?\*\*)/g);

  for (const part of boldParts) {
    if (!part) continue;
    const isBold =
      part.startsWith("**") && part.endsWith("**") && part.length > 4;
    const rawContent = isBold ? part.slice(2, -2).trim() : part;
    if (!rawContent) continue;

    const pieces = rawContent.split(/(\s+)/);
    const tokens: SentenceWordToken[] = [];

    for (const piece of pieces) {
      if (!piece) continue;
      if (/^\s+$/.test(piece)) {
        tokens.push({ text: piece, lookupWord: null });
        continue;
      }
      const match = piece.match(WORD_CLEAN_RE);
      const rawMatched = match?.[1] ?? match?.[2] ?? null;
      const validLookup =
        rawMatched && /[A-Za-z]/.test(rawMatched)
          ? rawMatched.replace(/’/g, "'").toLowerCase()
          : null;
      tokens.push({
        text: piece,
        lookupWord: validLookup,
      });
    }

    segments.push({ isBold, tokens });
  }

  return segments;
}

export function tokenizeRichSentence(input: string) {
  return parseRichSegments(input).flatMap((seg) =>
    seg.tokens.map((tok) => ({
      text: tok.text,
      isBold: seg.isBold,
      lookupWord: tok.lookupWord,
    }))
  );
}

export function stripMarkdownBold(input: string): string {
  return input.replace(/\*\*(.*?)\*\*/g, "$1");
}
