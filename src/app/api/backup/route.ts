import { NextResponse } from "next/server";
import { asc, desc } from "drizzle-orm";
import { getDb } from "@/db";
import { reviewLogs, syncMeta, vocabEntries, vocabSenses, webInbox } from "@/db/schema";
import { getStudySettings } from "@/db/settings";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { toBogotaDateKey } from "@/lib/dates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withApiHandler("backup GET", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    const db = await getDb();
    const [settings, entries, senses, logs, inbox, meta] = await Promise.all([
      getStudySettings(),
      db.select().from(vocabEntries).orderBy(asc(vocabEntries.orderIndex)),
      db.select().from(vocabSenses).orderBy(asc(vocabSenses.id)),
      db.select().from(reviewLogs).orderBy(desc(reviewLogs.id)),
      db.select().from(webInbox).orderBy(desc(webInbox.id)),
      db.select().from(syncMeta),
    ]);

    const now = new Date();
    const dateStamp = toBogotaDateKey(now);

    const payload = {
      exportedAt: now.toISOString(),
      schemaVersion: 3,
      settings,
      syncMeta: meta.map((m) => ({
        ...m,
        updatedAt: new Date(m.updatedAt).toISOString(),
      })),
      entriesMeta: entries.map((e) => ({
        slug: e.slug,
        orderIndex: e.orderIndex,
        deleteCandidate: e.deleteCandidate,
        deleteRequestedAt: e.deleteRequestedAt
          ? new Date(e.deleteRequestedAt).toISOString()
          : null,
        archivedAt: e.archivedAt ? new Date(e.archivedAt).toISOString() : null,
      })),
      sensesProgress: senses.map((s) => ({
        id: s.id,
        entrySlug: s.entrySlug,
        fsrsState: s.fsrsState,
        due: new Date(s.due).toISOString(),
        stability: s.stability,
        difficulty: s.difficulty,
        elapsedDays: s.elapsedDays,
        scheduledDays: s.scheduledDays,
        reps: s.reps,
        lapses: s.lapses,
        learningSteps: s.learningSteps,
        lastReview: s.lastReview ? new Date(s.lastReview).toISOString() : null,
        skipCount: s.skipCount,
        version: s.version,
        suspended: s.suspended,
        suspendedReason: s.suspendedReason,
        suspendedAt: s.suspendedAt
          ? new Date(s.suspendedAt).toISOString()
          : null,
        archivedAt: s.archivedAt ? new Date(s.archivedAt).toISOString() : null,
      })),
      reviewLogs: logs.map((l) => ({
        ...l,
        reviewedAt: new Date(l.reviewedAt).toISOString(),
      })),
      webInbox: inbox.map((w) => ({
        ...w,
        createdAt: new Date(w.createdAt).toISOString(),
      })),
    };

    return new NextResponse(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="lexicon-backup-${dateStamp}.json"`,
      },
    });
  });
}
