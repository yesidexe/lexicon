import { NextResponse, type NextRequest } from "next/server";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { vocabEntries, vocabSenses } from "@/db/schema";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BATCH_SENSES = 50;

export async function PATCH(request: NextRequest) {
  return withApiHandler("library senses PATCH", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    let body: {
      action?: unknown;
      senseIds?: unknown;
      suspended?: unknown;
      reason?: unknown;
      entrySlug?: unknown;
      deleteCandidate?: unknown;
    };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "JSON inválido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const db = await getDb();

    if (body.action === "delete_candidate") {
      const entrySlug =
        typeof body.entrySlug === "string"
          ? body.entrySlug.trim().slice(0, 120)
          : "";
      if (!entrySlug || typeof body.deleteCandidate !== "boolean") {
        return NextResponse.json(
          { error: "entrySlug y deleteCandidate boolean son obligatorios" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const updated = await db
        .update(vocabEntries)
        .set({
          deleteCandidate: body.deleteCandidate,
          deleteRequestedAt: body.deleteCandidate ? new Date() : null,
        })
        .where(
          and(eq(vocabEntries.slug, entrySlug), isNull(vocabEntries.archivedAt))
        )
        .returning({
          slug: vocabEntries.slug,
          deleteCandidate: vocabEntries.deleteCandidate,
        });

      if (updated.length === 0) {
        return NextResponse.json(
          { error: "Ficha no encontrada o archivada" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      return NextResponse.json(
        { ok: true, entry: updated[0] },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (
      !Array.isArray(body.senseIds) ||
      typeof body.suspended !== "boolean"
    ) {
      return NextResponse.json(
        { error: "senseIds (array) y suspended (boolean) son obligatorios" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const cleanIds = Array.from(
      new Set(
        body.senseIds
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim().slice(0, 120))
          .filter(Boolean)
      )
    ).slice(0, MAX_BATCH_SENSES);

    if (cleanIds.length === 0) {
      return NextResponse.json(
        { error: "Debes indicar al menos un senseId válido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const reason =
      typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 60)
        : "too_easy";

    const updated = await db
      .update(vocabSenses)
      .set({
        suspended: body.suspended,
        suspendedReason: body.suspended ? reason : null,
        suspendedAt: body.suspended ? new Date() : null,
        version: sql`${vocabSenses.version} + 1`,
      })
      .where(and(inArray(vocabSenses.id, cleanIds), isNull(vocabSenses.archivedAt)))
      .returning({
        id: vocabSenses.id,
        entrySlug: vocabSenses.entrySlug,
        suspended: vocabSenses.suspended,
        suspendedReason: vocabSenses.suspendedReason,
      });

    return NextResponse.json(
      {
        ok: true,
        updatedIds: updated.map((u) => u.id),
        senses: updated,
      },
      { headers: NO_STORE_HEADERS }
    );
  });
}
