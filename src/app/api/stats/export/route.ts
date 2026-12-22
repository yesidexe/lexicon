import { NextResponse } from "next/server";
import { asc } from "drizzle-orm";
import { getDb } from "@/db";
import { reviewLogs } from "@/db/schema";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { toBogotaDateKey } from "@/lib/dates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export async function GET() {
  return withApiHandler("stats export GET", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    const db = await getDb();
    const rows = await db
      .select({
        senseId: reviewLogs.senseId,
        reviewedAt: reviewLogs.reviewedAt,
        rating: reviewLogs.rating,
        stateBefore: reviewLogs.stateBefore,
        durationMs: reviewLogs.durationMs,
      })
      .from(reviewLogs)
      .orderBy(asc(reviewLogs.id));

    const lines = [
      "card_id,review_time,review_rating,review_state,review_duration",
    ];
    for (const row of rows) {
      const reviewTime = row.reviewedAt.getTime();
      const duration =
        row.durationMs !== null && row.durationMs > 0
          ? Math.min(row.durationMs, 300_000)
          : 0;
      lines.push(
        `${escapeCsvCell(row.senseId)},${reviewTime},${row.rating},${row.stateBefore},${duration}`
      );
    }

    const csv = `${lines.join("\n")}\n`;
    const todayKey = toBogotaDateKey();

    return new NextResponse(csv, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="lexicon-fsrs-revlog-${todayKey}.csv"`,
      },
    });
  });
}
