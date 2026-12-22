import { NextResponse } from "next/server";
import { and, desc, eq, gt, gte, isNull, lte, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { reviewLogs, vocabEntries, vocabSenses } from "@/db/schema";
import { getStudySettings } from "@/db/settings";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { isDemoSession } from "@/lib/auth-edge";
import { buildDemoStats } from "@/lib/demo-data";
import {
  computeStreaksFromDayKeys,
  getBogotaDayStart,
  shiftDateKey,
  toBogotaDateKey,
} from "@/lib/dates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withApiHandler("stats GET", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    const db = await getDb();
    const now = new Date();

    if (isDemoSession(session)) {
      const [entries, senses] = await Promise.all([
        db
          .select()
          .from(vocabEntries)
          .where(isNull(vocabEntries.archivedAt)),
        db
          .select()
          .from(vocabSenses)
          .where(isNull(vocabSenses.archivedAt)),
      ]);
      return NextResponse.json(buildDemoStats(entries, senses, now), {
        headers: NO_STORE_HEADERS,
      });
    }
    const todayKey = toBogotaDateKey(now);
    const tomorrowStart = new Date(
      getBogotaDayStart(now).getTime() + 86_400_000
    );
    const forecast30End = new Date(tomorrowStart.getTime() + 30 * 86_400_000);
    const dayKeySql = sql<string>`TO_CHAR(${reviewLogs.reviewedAt} AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD')`;
    const dueKeySql = sql<string>`TO_CHAR(${vocabSenses.due} AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD')`;

    const [
      settings,
      entryAggRows,
      senseAggRows,
      dailyRows,
      overallRows,
      forecastRows,
      leeches,
      posRows,
    ] = await Promise.all([
      getStudySettings(),
      db
        .select({
          totalEntries: sql<number>`COUNT(*)::int`,
        })
        .from(vocabEntries)
        .where(isNull(vocabEntries.archivedAt)),
      db
        .select({
          suspendedCount: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = true)::int`,
          newCount: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} = 0)::int`,
          learningCount: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} IN (1, 3))::int`,
          youngCount: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} = 2 AND ${vocabSenses.scheduledDays} < 21)::int`,
          matureCount: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} = 2 AND ${vocabSenses.scheduledDays} >= 21)::int`,
          dueNow: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} <> 0 AND ${vocabSenses.due} <= ${now})::int`,
          ivLt7: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} > 0 AND ${vocabSenses.scheduledDays} < 7)::int`,
          iv7to21: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} > 0 AND ${vocabSenses.scheduledDays} >= 7 AND ${vocabSenses.scheduledDays} < 21)::int`,
          iv21to90: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} > 0 AND ${vocabSenses.scheduledDays} >= 21 AND ${vocabSenses.scheduledDays} < 90)::int`,
          iv90to365: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} > 0 AND ${vocabSenses.scheduledDays} >= 90 AND ${vocabSenses.scheduledDays} < 365)::int`,
          ivGt365: sql<number>`COUNT(*) FILTER (WHERE ${vocabSenses.suspended} = false AND ${vocabSenses.fsrsState} > 0 AND ${vocabSenses.scheduledDays} >= 365)::int`,
        })
        .from(vocabSenses)
        .innerJoin(vocabEntries, eq(vocabSenses.entrySlug, vocabEntries.slug))
        .where(
          and(isNull(vocabSenses.archivedAt), isNull(vocabEntries.archivedAt))
        ),
      db
        .select({
          dayKey: dayKeySql,
          total: sql<number>`COUNT(*)::int`,
          newStarted: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.stateBefore} = 0)::int`,
          reviewsDone: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.stateBefore} <> 0)::int`,
          durationSumMs: sql<number>`COALESCE(SUM(CASE WHEN ${reviewLogs.durationMs} IS NOT NULL AND ${reviewLogs.durationMs} > 0 THEN LEAST(${reviewLogs.durationMs}, 300000) ELSE 0 END), 0)::int`,
          durationCount: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.durationMs} IS NOT NULL AND ${reviewLogs.durationMs} > 0)::int`,
        })
        .from(reviewLogs)
        .groupBy(dayKeySql)
        .orderBy(dayKeySql),
      db
        .select({
          totalReviews: sql<number>`COUNT(*)::int`,
          again: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.rating} = 1)::int`,
          hard: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.rating} = 2)::int`,
          good: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.rating} = 3)::int`,
          easy: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.rating} = 4)::int`,
          reviewStateTotal: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.stateBefore} = 2)::int`,
          reviewStatePassed: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.stateBefore} = 2 AND ${reviewLogs.rating} >= 2)::int`,
          learningStateTotal: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.stateBefore} IN (0, 1, 3))::int`,
          learningStatePassed: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.stateBefore} IN (0, 1, 3) AND ${reviewLogs.rating} >= 2)::int`,
          durationSumMs: sql<number>`COALESCE(SUM(CASE WHEN ${reviewLogs.durationMs} IS NOT NULL AND ${reviewLogs.durationMs} > 0 THEN LEAST(${reviewLogs.durationMs}, 300000) ELSE 0 END), 0)::int`,
          durationCount: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.durationMs} IS NOT NULL AND ${reviewLogs.durationMs} > 0)::int`,
        })
        .from(reviewLogs),
      db
        .select({
          dayKey: dueKeySql,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(vocabSenses)
        .innerJoin(vocabEntries, eq(vocabSenses.entrySlug, vocabEntries.slug))
        .where(
          and(
            isNull(vocabSenses.archivedAt),
            isNull(vocabEntries.archivedAt),
            eq(vocabSenses.suspended, false),
            gt(vocabSenses.fsrsState, 0),
            gte(vocabSenses.due, tomorrowStart),
            lte(vocabSenses.due, forecast30End)
          )
        )
        .groupBy(dueKeySql),
      db
        .select({
          id: vocabSenses.id,
          entrySlug: vocabSenses.entrySlug,
          term: vocabEntries.term,
          pronunciationEs: vocabEntries.pronunciationEs,
          meaningEs: vocabSenses.meaningEs,
          en: vocabSenses.en,
          lapses: vocabSenses.lapses,
          reps: vocabSenses.reps,
        })
        .from(vocabSenses)
        .innerJoin(vocabEntries, eq(vocabSenses.entrySlug, vocabEntries.slug))
        .where(
          and(
            isNull(vocabSenses.archivedAt),
            isNull(vocabEntries.archivedAt),
            eq(vocabSenses.suspended, false),
            gt(vocabSenses.lapses, 0)
          )
        )
        .orderBy(desc(vocabSenses.lapses), desc(vocabSenses.reps))
        .limit(10),
      db
        .select({
          pos: vocabEntries.pos,
          totalReviews: sql<number>`COUNT(*)::int`,
          passedReviews: sql<number>`COUNT(*) FILTER (WHERE ${reviewLogs.rating} >= 2)::int`,
        })
        .from(reviewLogs)
        .innerJoin(vocabSenses, eq(reviewLogs.senseId, vocabSenses.id))
        .innerJoin(vocabEntries, eq(vocabSenses.entrySlug, vocabEntries.slug))
        .groupBy(vocabEntries.pos)
        .orderBy(desc(sql`COUNT(*)`)),
    ]);

    const entryAgg = entryAggRows[0];
    const senseAgg = senseAggRows[0];
    const overall = overallRows[0];

    const newCount = senseAgg?.newCount ?? 0;
    const learningCount = senseAgg?.learningCount ?? 0;
    const youngCount = senseAgg?.youngCount ?? 0;
    const matureCount = senseAgg?.matureCount ?? 0;
    const suspendedCount = senseAgg?.suspendedCount ?? 0;
    const activeTotalSenses =
      newCount + learningCount + youngCount + matureCount;

    const dailyMap = new Map(dailyRows.map((r) => [r.dayKey, r]));
    const sevenDaysCutoff = shiftDateKey(todayKey, -6);

    const todayRow = dailyMap.get(todayKey);
    const reviewedToday = todayRow?.total ?? 0;
    const studyMsToday = todayRow?.durationSumMs ?? 0;
    const avgDurationMsToday =
      todayRow && todayRow.durationCount > 0
        ? Math.round(todayRow.durationSumMs / todayRow.durationCount)
        : null;

    let reviewedLast7Days = 0;
    const activeDayKeys: string[] = [];
    for (const row of dailyRows) {
      if (row.total > 0) activeDayKeys.push(row.dayKey);
      if (row.dayKey >= sevenDaysCutoff) {
        reviewedLast7Days += row.total;
      }
    }

    const { streakDays, longestStreakDays } = computeStreaksFromDayKeys(
      activeDayKeys,
      todayKey
    );

    const heatmap: { date: string; count: number; newCount: number; reviewCount: number }[] = [];
    for (let offset = -90; offset <= 0; offset += 1) {
      const dKey = shiftDateKey(todayKey, offset);
      const row = dailyMap.get(dKey);
      heatmap.push({
        date: dKey,
        count: row?.total ?? 0,
        newCount: row?.newStarted ?? 0,
        reviewCount: row?.reviewsDone ?? 0,
      });
    }

    const dailyBreakdown14d = heatmap.slice(-14);

    const forecastMap = new Map(forecastRows.map((f) => [f.dayKey, f.count]));
    const forecast14d: { date: string; count: number }[] = [];
    let dueNext7Days = 0;
    for (let offset = 1; offset <= 14; offset += 1) {
      const dKey = shiftDateKey(todayKey, offset);
      const count = forecastMap.get(dKey) ?? 0;
      if (offset <= 7) dueNext7Days += count;
      forecast14d.push({ date: dKey, count });
    }
    let dueNext30Days = 0;
    for (const count of forecastMap.values()) {
      dueNext30Days += count;
    }

    const totalReviews = overall?.totalReviews ?? 0;
    const again = overall?.again ?? 0;
    const hard = overall?.hard ?? 0;
    const good = overall?.good ?? 0;
    const easy = overall?.easy ?? 0;
    const passedReviews = hard + good + easy;

    const retentionRate =
      totalReviews > 0 ? Math.round((passedReviews / totalReviews) * 100) : null;
    const trueRetentionRate =
      overall && overall.reviewStateTotal > 0
        ? Math.round(
            (overall.reviewStatePassed / overall.reviewStateTotal) * 100
          )
        : null;
    const learningRetentionRate =
      overall && overall.learningStateTotal > 0
        ? Math.round(
            (overall.learningStatePassed / overall.learningStateTotal) * 100
          )
        : null;
    const avgDurationMsOverall =
      overall && overall.durationCount > 0
        ? Math.round(overall.durationSumMs / overall.durationCount)
        : null;

    const targetRetention = Math.round(settings.requestRetention * 100);
    const intervalDistribution = [
      { bucket: "<7d", count: senseAgg?.ivLt7 ?? 0 },
      { bucket: "7-21d", count: senseAgg?.iv7to21 ?? 0 },
      { bucket: "21-90d", count: senseAgg?.iv21to90 ?? 0 },
      { bucket: "90-365d", count: senseAgg?.iv90to365 ?? 0 },
      { bucket: ">1a", count: senseAgg?.ivGt365 ?? 0 },
    ];
    const posBreakdown = posRows.map((row) => ({
      pos: row.pos,
      totalReviews: row.totalReviews,
      retentionRate:
        row.totalReviews > 0
          ? Math.round((row.passedReviews / row.totalReviews) * 100)
          : 0,
    }));

    return NextResponse.json(
      {
        todayKey,
        totalEntries: entryAgg?.totalEntries ?? 0,
        totalSenses: activeTotalSenses,
        suspendedCount,
        dueNow: senseAgg?.dueNow ?? 0,
        reviewedToday,
        reviewedLast7Days,
        totalReviews,
        targetRetention,
        retentionRate,
        trueRetentionRate,
        learningRetentionRate,
        studyMsToday,
        avgDurationMsToday,
        avgDurationMsOverall,
        streakDays,
        longestStreakDays,
        mastery: {
          newCount,
          learningCount,
          youngCount,
          matureCount,
        },
        ratingBreakdown: { again, hard, good, easy },
        intervalDistribution,
        posBreakdown,
        heatmap,
        dailyBreakdown14d,
        forecast: {
          dueNext7Days,
          dueNext30Days,
          daily14d: forecast14d,
        },
        leeches,
      },
      { headers: NO_STORE_HEADERS }
    );
  });
}
