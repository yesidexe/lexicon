import { NextResponse, type NextRequest } from "next/server";
import { desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { webInbox } from "@/db/schema";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { isDemoSession } from "@/lib/auth-edge";
import { getCachedCatalogRuntime } from "@/lib/catalog-cache";
import { buildDemoInboxItems } from "@/lib/demo-data";
import { cleanInboxDisplayText, normalizeInboxKey } from "@/lib/text-tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_WORD_LEN = 120;
const MAX_CONTEXT_LEN = 600;
const MAX_MEANING_LEN = 300;
const MAX_SOURCE_LEN = 120;

export async function GET() {
  return withApiHandler("inbox GET", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    const db = await getDb();
    if (isDemoSession(session)) {
      const runtimeCache = await getCachedCatalogRuntime(db);
      return NextResponse.json(
        {
          demo: true,
          items: buildDemoInboxItems(runtimeCache.matcher),
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    const [items, runtimeCache] = await Promise.all([
      db.select().from(webInbox).orderBy(desc(webInbox.createdAt)),
      getCachedCatalogRuntime(db),
    ]);

    return NextResponse.json(
      {
        items: items.map((item) => {
          const match = runtimeCache.matcher.match(item.word);
          return {
            ...item,
            createdAt: new Date(item.createdAt).toISOString(),
            matchKind: match.kind,
            confidence: match.confidence,
            statusLabel: match.statusLabel,
            statusDetail: match.statusDetail,
            isResolvedInDeck: match.isResolvedInDeck,
            inDeckSlug: match.inDeckSlug,
            inDeckTerm: match.inDeckTerm,
            secondaryMatches: match.secondaryMatches ?? [],
          };
        }),
      },
      { headers: NO_STORE_HEADERS }
    );
  });
}

export async function POST(request: NextRequest) {
  return withApiHandler("inbox POST", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    let body: {
      word?: unknown;
      contextSentence?: unknown;
      sourceSenseId?: unknown;
      quickMeaning?: unknown;
      force?: unknown;
    };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "JSON inválido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (typeof body.word !== "string") {
      return NextResponse.json(
        { error: "La palabra o frase es obligatoria" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawWord = cleanInboxDisplayText(body.word);
    if (!rawWord || rawWord.length > MAX_WORD_LEN) {
      return NextResponse.json(
        {
          error: !rawWord
            ? "La palabra o frase es obligatoria"
            : `Máximo ${MAX_WORD_LEN} caracteres para la palabra o frase.`,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const normalized = normalizeInboxKey(rawWord);
    if (!normalized) {
      return NextResponse.json(
        { error: "Ingresa una palabra o frase válida." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const contextSentence =
      typeof body.contextSentence === "string"
        ? cleanInboxDisplayText(body.contextSentence).slice(0, MAX_CONTEXT_LEN) ||
          null
        : null;
    const sourceSenseId =
      typeof body.sourceSenseId === "string"
        ? body.sourceSenseId.trim().slice(0, MAX_SOURCE_LEN) || null
        : null;
    const quickMeaning =
      typeof body.quickMeaning === "string"
        ? cleanInboxDisplayText(body.quickMeaning).slice(0, MAX_MEANING_LEN) ||
          null
        : null;
    const force = body.force === true;

    const db = await getDb();
    const runtimeCache = await getCachedCatalogRuntime(db);
    const match = runtimeCache.matcher.match(rawWord);
    if (match.isResolvedInDeck && !force) {
      return NextResponse.json(
        {
          status: "already_in_deck",
          existingSlug: match.inDeckSlug,
          existingTerm: match.inDeckTerm,
          statusDetail: match.statusDetail,
          confidence: match.confidence,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

  const existingRows = await db
    .select()
    .from(webInbox)
    .where(eq(webInbox.normalizedWord, normalized))
    .limit(1);
  const existingRow = existingRows[0] ?? null;

  const mergedContext = contextSentence ?? existingRow?.contextSentence ?? null;
  const mergedSource = sourceSenseId ?? existingRow?.sourceSenseId ?? null;
  const mergedMeaning = quickMeaning ?? existingRow?.quickMeaning ?? null;

  const inserted = await db
    .insert(webInbox)
    .values({
      word: rawWord,
      normalizedWord: normalized,
      contextSentence: mergedContext,
      sourceSenseId: mergedSource,
      quickMeaning: mergedMeaning,
      status: "pending",
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: webInbox.normalizedWord,
      set: {
        contextSentence: mergedContext,
        sourceSenseId: mergedSource,
        quickMeaning: mergedMeaning,
      },
    })
    .returning();

  return NextResponse.json(
    {
      status: existingRow ? "already_in_inbox" : "saved",
      forced: force,
      item: inserted[0],
    },
    { headers: NO_STORE_HEADERS }
  );
  });
}

export async function DELETE(request: NextRequest) {
  return withApiHandler("inbox DELETE", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    const idsParam = request.nextUrl.searchParams.get("ids");
    const db = await getDb();

    if (idsParam) {
      const ids = idsParam
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0) {
        return NextResponse.json(
          { error: "ids inválidos" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      await db.delete(webInbox).where(inArray(webInbox.id, ids));
      return NextResponse.json(
        { ok: true, deletedCount: ids.length },
        { headers: NO_STORE_HEADERS }
      );
    }

    const id = Number(request.nextUrl.searchParams.get("id"));
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json(
        { error: "id inválido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    await db.delete(webInbox).where(eq(webInbox.id, id));
    return NextResponse.json(
      { ok: true, deletedCount: 1 },
      { headers: NO_STORE_HEADERS }
    );
  });
}
