import { NextResponse, type NextRequest } from "next/server";
import { and, asc, desc, eq, gte, isNull } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import {
  commitAtomicReview,
  countSessionAgainReviews,
} from "@/db/reviews";
import {
  reviewLogs,
  vocabEntries,
  vocabSenses,
  type PreviousSenseSnapshot,
  type ReviewLogRow,
} from "@/db/schema";
import { getStudySettings } from "@/db/settings";
import { DEFAULT_STUDY_SETTINGS, type StudySettings } from "@/lib/study-settings";
import { isDemoSession } from "@/lib/auth-edge";
import {
  sanitizeEntryForDemo,
  sanitizeSenseForDemo,
} from "@/lib/demo-data";
import {
  clampIntParam,
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  sanitizeUuid,
  withApiHandler,
} from "@/lib/api-guard";
import { getBogotaDayStart } from "@/lib/dates";
import {
  getSenseRetrievability,
  previewSenseRatings,
  scheduleSenseReview,
  type RatingValue,
} from "@/lib/fsrs";
import {
  selectReviewQueue,
  type ReviewMasteryFilter,
} from "@/lib/review-queue";

const VALID_REVIEW_MASTERY = new Set<ReviewMasteryFilter>([
  "new",
  "learning",
  "mature",
  "leeches",
]);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withApiHandler("review GET", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;
    const isDemo = isDemoSession(session);

    const db = await getDb();
    const { searchParams } = request.nextUrl;
    const filterSlug = searchParams.get("slug")?.trim().slice(0, 120) || null;
    const filterSenseId = searchParams.get("senseId")?.trim().slice(0, 120) || null;
    const rawTagParam = (searchParams.get("tag") ?? "").trim().toLowerCase();
    const filterTags = rawTagParam
      ? rawTagParam
          .split(",")
          .map((t) => t.trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 10)
      : [];
    const filterPos =
      searchParams.get("pos")?.trim().toLowerCase().slice(0, 60) || null;
    const rawMastery = (searchParams.get("mastery") ?? "").trim().toLowerCase();
    const filterMastery: ReviewMasteryFilter | null = VALID_REVIEW_MASTERY.has(
      rawMastery as ReviewMasteryFilter
    )
      ? (rawMastery as ReviewMasteryFilter)
      : null;
    const hasScopedFilter = Boolean(
      filterSlug ||
        filterSenseId ||
        filterTags.length > 0 ||
        filterPos ||
        filterMastery
    );
    const cramMode = searchParams.get("cram") === "1";
    const practiceMode = searchParams.get("mode") === "practice";
    const swapRandom = searchParams.get("swap") === "1";
    const rawSession = searchParams.get("session")?.trim() ?? "";
    const sessionId =
      sanitizeUuid(rawSession) ??
      (/^[A-Za-z0-9_-]{8,80}$/.test(rawSession) ? rawSession : null);
    const excludeParam = searchParams.get("exclude") ?? "";
    const excludeSenseIds = new Set(
      excludeParam
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 500)
    );
    const queuedParam = searchParams.get("queued") ?? "";
    const queuedSenseIds = new Set(
      queuedParam
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 500)
    );
    for (const id of queuedSenseIds) {
      excludeSenseIds.add(id);
    }
    const queueLimit = clampIntParam(searchParams.get("limit"), 40, 1, 40);
    const extraNew = clampIntParam(searchParams.get("extraNew"), 0, 0, 100);
  const now = new Date();
  const dayStart = getBogotaDayStart(now);
  const settings = isDemo ? DEFAULT_STUDY_SETTINGS : await getStudySettings();
  const cooldownCutoff = new Date(
    now.getTime() - settings.learningCooldownMinutes * 60_000
  );

  const [rawAllRows, todayLogs, sessionLogs, cooldownLogs] = await Promise.all([
    db
      .select({
        sense: vocabSenses,
        entry: vocabEntries,
      })
      .from(vocabSenses)
      .innerJoin(vocabEntries, eq(vocabSenses.entrySlug, vocabEntries.slug))
      .where(and(isNull(vocabSenses.archivedAt), isNull(vocabEntries.archivedAt)))
      .orderBy(asc(vocabSenses.due), asc(vocabSenses.orderIndex)),
    isDemo
      ? Promise.resolve([])
      : db
          .select({
            stateBefore: reviewLogs.stateBefore,
          })
          .from(reviewLogs)
          .where(gte(reviewLogs.reviewedAt, dayStart)),
    isDemo || !sessionId
      ? Promise.resolve([])
      : db
          .select({
            senseId: reviewLogs.senseId,
            rating: reviewLogs.rating,
          })
          .from(reviewLogs)
          .where(eq(reviewLogs.sessionId, sessionId)),
    isDemo
      ? Promise.resolve([])
      : db
          .select({
            senseId: reviewLogs.senseId,
            rating: reviewLogs.rating,
          })
          .from(reviewLogs)
          .where(gte(reviewLogs.reviewedAt, cooldownCutoff))
          .orderBy(desc(reviewLogs.reviewedAt), desc(reviewLogs.id)),
  ]);

  const allRows = isDemo
    ? rawAllRows.map(({ sense, entry }) => ({
        sense: sanitizeSenseForDemo(sense, now),
        entry: sanitizeEntryForDemo(entry),
      }))
    : rawAllRows;

  const reviewedToday = todayLogs.length;
  const newStartedToday = todayLogs.filter((l) => l.stateBefore === 0).length;
  const queuedNewCount =
    queuedSenseIds.size > 0
      ? allRows.filter(
          (row) =>
            queuedSenseIds.has(row.sense.id) &&
            !row.sense.suspended &&
            row.sense.fsrsState === 0
        ).length
      : 0;
  const newAllowance = Math.max(
    0,
    settings.dailyNewLimit + extraNew - newStartedToday - queuedNewCount
  );

  const againCountsInSession = new Map<string, number>();
  const closedInSessionIds = new Set<string>();
  for (const log of sessionLogs) {
    if (log.rating >= 2) {
      closedInSessionIds.add(log.senseId);
    } else if (log.rating === 1) {
      const nextCount = (againCountsInSession.get(log.senseId) ?? 0) + 1;
      againCountsInSession.set(log.senseId, nextCount);
      if (nextCount >= settings.maxAgainPerSession) {
        closedInSessionIds.add(log.senseId);
      }
    }
  }

  // Solo bloquea tarjetas cuyo ÚLTIMO repaso dentro del cooldown fue Difícil/Bien/Fácil
  const latestCooldownRating = new Map<string, number>();
  for (const log of cooldownLogs) {
    if (!latestCooldownRating.has(log.senseId)) {
      latestCooldownRating.set(log.senseId, log.rating);
    }
  }
  const cooldownBlockedIds = new Set<string>();
  for (const [sid, lastRating] of latestCooldownRating.entries()) {
    if (lastRating >= 2) {
      cooldownBlockedIds.add(sid);
    }
  }

  const bySlug = new Map<string, (typeof allRows)[number]["sense"][]>();
  for (const row of allRows) {
    const list = bySlug.get(row.entry.slug) ?? [];
    list.push(row.sense);
    bySlug.set(row.entry.slug, list);
  }
  for (const list of bySlug.values()) {
    list.sort((a, b) => a.orderIndex - b.orderIndex);
  }

  const {
    orderedQueue,
    dueLearningCount,
    dueReviewCount,
    newInSessionCount,
    totalNewLeft,
  } = selectReviewQueue(allRows, {
    now,
    filterSlug,
    filterSenseId,
    filterTags,
    filterPos,
    filterMastery,
    cramMode,
    practiceMode,
    newAllowance,
    sessionMode: settings.sessionMode,
    closedInSessionIds,
    cooldownBlockedIds,
    excludeSenseIds,
    swapRandom,
    getRetrievability: (row) => getSenseRetrievability(row.sense, now, settings),
  });

  const queueItems = orderedQueue.slice(0, queueLimit).map(({ sense, entry }) => ({
    sense: {
      ...sense,
      due: new Date(sense.due).toISOString(),
      lastReview: sense.lastReview
        ? new Date(sense.lastReview).toISOString()
        : null,
      againUsedInSession: againCountsInSession.get(sense.id) ?? 0,
    },
    entry: {
      slug: entry.slug,
      term: entry.term,
      pos: entry.pos,
      pronunciationEs: entry.pronunciationEs,
      ipa: entry.ipa,
      tags: entry.tags,
      deleteCandidate: entry.deleteCandidate,
    },
    ratings: previewSenseRatings(sense, now, settings),
  }));

  const siblingsBySlug: Record<
    string,
    {
      id: string;
      meaningEs: string;
      pattern: string | null;
      en: string;
      es: string;
      note: string | null;
      fsrsState: number;
    }[]
  > = {};
  for (const item of queueItems) {
    const slug = item.entry.slug;
    if (siblingsBySlug[slug]) continue;
    siblingsBySlug[slug] = (bySlug.get(slug) ?? [])
      .filter((sib) => practiceMode || !sib.suspended)
      .map((sib) => ({
        id: sib.id,
        meaningEs: sib.meaningEs,
        pattern: sib.pattern,
        en: sib.en,
        es: sib.es,
        note: sib.note,
        fsrsState: sib.fsrsState,
      }));
  }

  return NextResponse.json(
    {
      queue: queueItems,
      siblingsBySlug,
      summary: {
        dueLearningCount,
        dueReviewCount,
        newInSessionCount,
        totalNewLeft,
        reviewedToday,
        totalQueueRemaining: orderedQueue.length,
        filterSlug,
        filterSenseId,
        filterTags,
        filterPos,
        filterMastery,
        sessionMode: settings.sessionMode,
        maxAgainPerSession: settings.maxAgainPerSession,
        againGapCards: settings.againGapCards,
        learningCooldownMinutes: settings.learningCooldownMinutes,
        enablePhraseSelection: settings.enablePhraseSelection,
        ratingButtons: settings.ratingButtons,
        mode: practiceMode
          ? "practice"
          : cramMode
            ? "cram"
            : hasScopedFilter
              ? "directed"
              : settings.sessionMode,
      },
    },
    { headers: NO_STORE_HEADERS }
  );
  });
}

async function buildDeduplicatedResponse(
  db: AppDatabase,
  winner: ReviewLogRow,
  requestedSessionId: string | null,
  settings: StudySettings,
  now: Date
) {
  const currentSense = await db
    .select()
    .from(vocabSenses)
    .where(eq(vocabSenses.id, winner.senseId))
    .limit(1);

  const effectiveSessionId = requestedSessionId ?? winner.sessionId ?? null;
  const againCountInSession =
    effectiveSessionId && winner.rating === 1
      ? await countSessionAgainReviews(db, effectiveSessionId, winner.senseId)
      : 0;

  const s = currentSense[0];
  return NextResponse.json(
    {
      ok: true,
      deduplicated: true,
      appliedRating: winner.rating,
      logId: winner.id,
      nextDue: s ? new Date(s.due).toISOString() : now.toISOString(),
      nextState: s?.fsrsState ?? 0,
      scheduledDays: s?.scheduledDays ?? 0,
      ratings: s ? previewSenseRatings(s, now, settings) : [],
      againCountInSession,
    },
    { headers: NO_STORE_HEADERS }
  );
}

function getPgErrorCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  if ("code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  if ("cause" in err) {
    return getPgErrorCode((err as { cause?: unknown }).cause);
  }
  return null;
}

export async function POST(request: NextRequest) {
  return withApiHandler("review POST", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

  let body: {
    senseId?: unknown;
    rating?: unknown;
    durationMs?: unknown;
    sessionId?: unknown;
    clientReviewId?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "JSON inválido" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const senseId =
    typeof body.senseId === "string" ? body.senseId.trim().slice(0, 120) : "";
  const rating = Number(body.rating);
  const rawPostSession =
    typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  const sessionId =
    sanitizeUuid(rawPostSession) ??
    (/^[A-Za-z0-9_-]{8,80}$/.test(rawPostSession) ? rawPostSession : null);
  const rawClientId =
    typeof body.clientReviewId === "string" ? body.clientReviewId.trim() : "";
  const clientReviewId =
    sanitizeUuid(rawClientId) ??
    (/^[A-Za-z0-9_-]{8,80}$/.test(rawClientId) ? rawClientId : null);

  if (!senseId || !Number.isInteger(rating) || ![1, 2, 3, 4].includes(rating)) {
    return NextResponse.json(
      { error: "senseId y rating (1-4) son obligatorios" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const db = await getDb();
  const isDemo = isDemoSession(session);
  const settings = isDemo ? DEFAULT_STUDY_SETTINGS : await getStudySettings();

  // Idempotencia ante reintentos o doble clic con mismo clientReviewId
  if (clientReviewId && !isDemo) {
    const existingLog = await db
      .select()
      .from(reviewLogs)
      .where(eq(reviewLogs.clientReviewId, clientReviewId))
      .limit(1);

    if (existingLog[0]) {
      return buildDeduplicatedResponse(
        db,
        existingLog[0],
        sessionId,
        settings,
        new Date()
      );
    }
  }

  const existing = await db
    .select()
    .from(vocabSenses)
    .where(eq(vocabSenses.id, senseId))
    .limit(1);

  if (!existing[0]) {
    return NextResponse.json(
      { error: "Tarjeta no encontrada" },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  const now = new Date();
  const rawRow = existing[0];
  if (rawRow.archivedAt || (!isDemo && rawRow.suspended)) {
    return NextResponse.json(
      {
        error:
          "Esta tarjeta está archivada u oculta; restáurala desde Biblioteca para volver a calificarla.",
      },
      { status: 409, headers: NO_STORE_HEADERS }
    );
  }

  const row = isDemo ? sanitizeSenseForDemo(rawRow, now) : rawRow;
  const previousState: PreviousSenseSnapshot = {
    fsrsState: row.fsrsState,
    due: new Date(row.due).toISOString(),
    stability: row.stability,
    difficulty: row.difficulty,
    elapsedDays: row.elapsedDays,
    scheduledDays: row.scheduledDays,
    reps: row.reps,
    lapses: row.lapses,
    learningSteps: row.learningSteps,
    lastReview: row.lastReview ? new Date(row.lastReview).toISOString() : null,
    skipCount: row.skipCount,
  };

  const scheduled = scheduleSenseReview(
    row,
    rating as RatingValue,
    now,
    settings
  );

  // En modo demo simulamos el cálculo FSRS real en memoria sin escribir en PostgreSQL
  if (isDemoSession(session)) {
    const simulatedRow = {
      ...row,
      ...scheduled.nextFields,
      skipCount: 0,
      version: row.version + 1,
    };
    return NextResponse.json(
      {
        ok: true,
        demo: true,
        deduplicated: false,
        appliedRating: rating,
        logId: 0,
        nextDue: scheduled.nextFields.due.toISOString(),
        nextState: scheduled.nextFields.fsrsState,
        scheduledDays: scheduled.nextFields.scheduledDays,
        ratings: previewSenseRatings(simulatedRow, now, settings),
        againCountInSession: rating === 1 ? 1 : 0,
      },
      { headers: NO_STORE_HEADERS }
    );
  }
  const durationMs =
    typeof body.durationMs === "number" && body.durationMs > 0
      ? Math.min(300_000, Math.round(body.durationMs))
      : null;

  let committed: { logId: number } | null;
  try {
    // Escritura atómica en un solo CTE (UPDATE con guarda de versión + INSERT review_logs)
    committed = await commitAtomicReview(db, {
      senseId,
      expectedVersion: row.version,
      rating: rating as RatingValue,
      stateBefore: scheduled.stateBefore,
      now,
      durationMs,
      sessionId,
      clientReviewId,
      previousState,
      nextFields: scheduled.nextFields,
    });
  } catch (err) {
    // Si una carrera concurrente insertó el mismo client_review_id, la sentencia CTE
    // revirtió automáticamente el UPDATE en PostgreSQL y devolvemos la respuesta idempotente.
    if (clientReviewId && getPgErrorCode(err) === "23505") {
      const winner = await db
        .select()
        .from(reviewLogs)
        .where(eq(reviewLogs.clientReviewId, clientReviewId))
        .limit(1);
      if (winner[0]) {
        return buildDeduplicatedResponse(db, winner[0], sessionId, settings, now);
      }
    }
    throw err;
  }

  if (!committed) {
    // Si otro intento idéntico ganó el lock de vocab_senses justo antes, devolver idempotencia.
    if (clientReviewId) {
      const winner = await db
        .select()
        .from(reviewLogs)
        .where(eq(reviewLogs.clientReviewId, clientReviewId))
        .limit(1);
      if (winner[0]) {
        return buildDeduplicatedResponse(db, winner[0], sessionId, settings, now);
      }
    }
    return NextResponse.json(
      { error: "Conflicto al guardar: la tarjeta cambió en otra pestaña." },
      { status: 409, headers: NO_STORE_HEADERS }
    );
  }

  const againCountInSession =
    sessionId && rating === 1
      ? await countSessionAgainReviews(db, sessionId, senseId)
      : 0;

  const updatedRow = {
    ...row,
    ...scheduled.nextFields,
    skipCount: 0,
    version: row.version + 1,
  };
  const nextRatings = previewSenseRatings(updatedRow, now, settings);

  return NextResponse.json(
    {
      ok: true,
      deduplicated: false,
      appliedRating: rating,
      logId: committed.logId,
      nextDue: scheduled.nextFields.due.toISOString(),
      nextState: scheduled.nextFields.fsrsState,
      scheduledDays: scheduled.nextFields.scheduledDays,
      ratings: nextRatings,
      againCountInSession,
    },
    { headers: NO_STORE_HEADERS }
  );
  });
}
