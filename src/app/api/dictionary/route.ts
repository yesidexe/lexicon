import { NextResponse, type NextRequest } from "next/server";
import { and, asc, eq, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { vocabSenses } from "@/db/schema";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import {
  getCachedCatalogRuntime,
  getCachedExternalDict,
  type ExternalDictPayload,
} from "@/lib/catalog-cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DictApiPhonetic {
  text?: string;
  audio?: string;
}

interface DictApiEntry {
  word?: string;
  phonetic?: string;
  phonetics?: DictApiPhonetic[];
  meanings?: {
    partOfSpeech?: string;
    definitions?: { definition?: string; example?: string }[];
  }[];
}

export async function GET(request: NextRequest) {
  return withApiHandler("dictionary GET", async () => {
    const { errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    const rawWord = (request.nextUrl.searchParams.get("word") ?? "").trim();
    const normalizedWord = rawWord.replace(/’/g, "'").toLowerCase();
    const cleanWord = normalizedWord.replace(/[^a-z'-]/g, "").replace(/'$/, "");
    if (!cleanWord || cleanWord.length > 80) {
      return NextResponse.json(
        { error: "Palabra inválida" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const db = await getDb();
    const runtimeCache = await getCachedCatalogRuntime(db);
    const cleanCompact = cleanWord.replace(/-/g, " ");
    const localMatch =
      runtimeCache.aliasMap.get(cleanWord) ??
      runtimeCache.aliasMap.get(cleanCompact) ??
      null;

    let localEntry: {
      slug: string;
      term: string;
      pronunciationEs: string;
      ipa: string;
      senses: { id: string; meaningEs: string; en: string; es: string }[];
    } | null = null;

    if (localMatch) {
      const senses = await db
        .select({
          id: vocabSenses.id,
          meaningEs: vocabSenses.meaningEs,
          en: vocabSenses.en,
          es: vocabSenses.es,
        })
        .from(vocabSenses)
        .where(
          and(
            eq(vocabSenses.entrySlug, localMatch.slug),
            isNull(vocabSenses.archivedAt)
          )
        )
        .orderBy(asc(vocabSenses.orderIndex))
        .limit(3);

      localEntry = {
        slug: localMatch.slug,
        term: localMatch.term,
        pronunciationEs: localMatch.pronunciationEs,
        ipa: localMatch.ipa,
        senses,
      };
    }

    const external: ExternalDictPayload | null = await getCachedExternalDict(
      cleanWord,
      async () => {
        try {
          const res = await fetch(
            `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(cleanWord)}`,
            { signal: AbortSignal.timeout(4000) }
          );
          if (res.status === 404) {
            return { cacheable: true, data: null };
          }
          if (!res.ok) {
            return { cacheable: false, data: null };
          }

          const json = (await res.json()) as DictApiEntry[];
          const first = json[0];
          if (!first) return { cacheable: true, data: null };

          const audioRaw =
            first.phonetics?.find((p) => p.audio && p.audio.trim() !== "")
              ?.audio ?? null;
          let audioUrl = audioRaw?.startsWith("//")
            ? `https:${audioRaw}`
            : audioRaw;

          if (audioUrl) {
            try {
              const headRes = await fetch(audioUrl, {
                method: "HEAD",
                signal: AbortSignal.timeout(1800),
              });
              const contentType = headRes.headers.get("content-type") ?? "";
              if (!headRes.ok || !contentType.startsWith("audio")) {
                audioUrl = null;
              }
            } catch {
              audioUrl = null;
            }
          }

          const phonetic =
            first.phonetic ??
            first.phonetics?.find((p) => p.text)?.text ??
            null;
          const meanings = (first.meanings ?? []).slice(0, 3).map((m) => ({
            partOfSpeech: m.partOfSpeech ?? "",
            definitions: (m.definitions ?? [])
              .slice(0, 2)
              .map((d) => d.definition ?? "")
              .filter(Boolean),
          }));
          return {
            cacheable: true,
            data: { phonetic, audioUrl, meanings },
          };
        } catch {
          return { cacheable: false, data: null };
        }
      }
    );

    return NextResponse.json(
      {
        word: cleanWord,
        localEntry,
        external,
      },
      { headers: NO_STORE_HEADERS }
    );
  });
}
