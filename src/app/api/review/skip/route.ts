import { NextResponse, type NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { vocabSenses } from "@/db/schema";
import { isDemoSession } from "@/lib/auth-edge";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_CONSECUTIVE_SKIPS = 3;

export async function POST(request: NextRequest) {
  return withApiHandler("review skip POST", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    let body: { senseId?: unknown };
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
    if (!senseId) {
      return NextResponse.json(
        { error: "senseId obligatorio" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (isDemoSession(session)) {
      return NextResponse.json(
        {
          ok: true,
          demo: true,
          senseId,
          skipCount: 1,
          remainingSkips: MAX_CONSECUTIVE_SKIPS - 1,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    const db = await getDb();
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

    if (existing[0].archivedAt || existing[0].suspended) {
      return NextResponse.json(
        {
          error:
            "Esta tarjeta está archivada u oculta; restáurala desde Biblioteca para volver a estudiarla.",
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    if (existing[0].skipCount >= MAX_CONSECUTIVE_SKIPS) {
      return NextResponse.json(
        {
          error: `Ya saltaste esta tarjeta ${MAX_CONSECUTIVE_SKIPS} veces seguidas. Califícala o usa Cambiar.`,
          skipCount: existing[0].skipCount,
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    const nextSkipCount = existing[0].skipCount + 1;
    const updated = await db
      .update(vocabSenses)
      .set({
        skipCount: nextSkipCount,
        version: existing[0].version + 1,
      })
      .where(
        and(
          eq(vocabSenses.id, senseId),
          eq(vocabSenses.version, existing[0].version)
        )
      )
      .returning();

    if (updated.length === 0) {
      return NextResponse.json(
        { error: "Conflicto al saltar tarjeta; reintenta" },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        senseId,
        skipCount: nextSkipCount,
        remainingSkips: Math.max(0, MAX_CONSECUTIVE_SKIPS - nextSkipCount),
      },
      { headers: NO_STORE_HEADERS }
    );
  });
}
