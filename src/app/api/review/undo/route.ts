import { NextResponse, type NextRequest } from "next/server";
import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { undoAtomicReview } from "@/db/reviews";
import { reviewLogs, vocabSenses } from "@/db/schema";
import { getStudySettings } from "@/db/settings";
import { isDemoSession } from "@/lib/auth-edge";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { previewSenseRatings } from "@/lib/fsrs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return withApiHandler("review undo POST", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    if (isDemoSession(session)) {
      return NextResponse.json(
        { ok: true, demo: true, restoredSenseId: "", ratings: [] },
        { headers: NO_STORE_HEADERS }
      );
    }

    let body: { logId?: unknown; clientReviewId?: unknown };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "JSON inválido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const logId =
      typeof body.logId === "number" &&
      Number.isInteger(body.logId) &&
      body.logId > 0
        ? body.logId
        : null;
    const clientReviewId =
      typeof body.clientReviewId === "string" &&
      body.clientReviewId.trim().length > 0
        ? body.clientReviewId.trim().slice(0, 80)
        : null;

    if (!logId && !clientReviewId) {
      return NextResponse.json(
        { error: "logId o clientReviewId requerido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const db = await getDb();
    const matched = await db
      .select()
      .from(reviewLogs)
      .where(
        logId
          ? eq(reviewLogs.id, logId)
          : eq(reviewLogs.clientReviewId, clientReviewId!)
      )
      .limit(1);

    const logRow = matched[0];
    if (!logRow) {
      return NextResponse.json(
        { error: "Registro de repaso no encontrado o ya revertido" },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    if (!logRow.previousState) {
      return NextResponse.json(
        { error: "Este repaso no tiene snapshot previo para deshacer" },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    // Solo permitir deshacer el último log de esa tarjeta para mantener el historial íntegro
    const latestForSense = await db
      .select({ id: reviewLogs.id })
      .from(reviewLogs)
      .where(eq(reviewLogs.senseId, logRow.senseId))
      .orderBy(desc(reviewLogs.id))
      .limit(1);

    if (latestForSense[0]?.id !== logRow.id) {
      return NextResponse.json(
        { error: "Solo puedes deshacer la última calificación de esta tarjeta" },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    const currentSense = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, logRow.senseId))
      .limit(1);

    if (!currentSense[0]) {
      return NextResponse.json(
        { error: "Tarjeta no encontrada" },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const snap = logRow.previousState;
    const restoredFields = {
      fsrsState: snap.fsrsState,
      due: new Date(snap.due),
      stability: snap.stability,
      difficulty: snap.difficulty,
      elapsedDays: snap.elapsedDays,
      scheduledDays: snap.scheduledDays,
      reps: snap.reps,
      lapses: snap.lapses,
      learningSteps: snap.learningSteps,
      lastReview: snap.lastReview ? new Date(snap.lastReview) : null,
      skipCount: snap.skipCount ?? 0,
      version: currentSense[0].version + 1,
    };

    // Restauración y eliminación atómicas en un solo CTE (si falla DELETE, se revierte UPDATE)
    const undone = await undoAtomicReview(db, {
      logId: logRow.id,
      senseId: logRow.senseId,
      expectedVersion: currentSense[0].version,
      restoredFields,
    });

    if (!undone) {
      return NextResponse.json(
        { error: "Conflicto concurrente al deshacer; recarga la sesión" },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    const restoredSense = {
      ...currentSense[0],
      ...restoredFields,
    };
    const settings = await getStudySettings();
    const ratings = previewSenseRatings(restoredSense, new Date(), settings);

    return NextResponse.json(
      {
        ok: true,
        restoredSenseId: undone.restoredSenseId,
        restoredRating: logRow.rating,
        sense: {
          ...restoredSense,
          due: restoredFields.due.toISOString(),
          lastReview: restoredFields.lastReview
            ? restoredFields.lastReview.toISOString()
            : null,
        },
        ratings,
      },
      { headers: NO_STORE_HEADERS }
    );
  });
}
