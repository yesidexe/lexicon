import { NextResponse, type NextRequest } from "next/server";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { vocabEntries, vocabSenses } from "@/db/schema";
import { getStudySettings } from "@/db/settings";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { isDemoSession } from "@/lib/auth-edge";
import {
  sanitizeEntryForDemo,
  sanitizeSenseForDemo,
} from "@/lib/demo-data";
import { computeEntryMastery } from "@/lib/library-utils";
import { DEFAULT_STUDY_SETTINGS } from "@/lib/study-settings";
import { stripMarkdownBold } from "@/lib/text-tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function normalizeSearchText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export async function GET(request: NextRequest) {
  return withApiHandler("library GET", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;
    const isDemo = isDemoSession(session);

    const db = await getDb();
    const { searchParams } = request.nextUrl;

    if (searchParams.get("countsOnly") === "1") {
      const [entryCountRows, senseCountRows] = await Promise.all([
        db
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(vocabEntries)
          .where(isNull(vocabEntries.archivedAt)),
        db
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(vocabSenses)
          .innerJoin(vocabEntries, eq(vocabSenses.entrySlug, vocabEntries.slug))
          .where(
            and(isNull(vocabSenses.archivedAt), isNull(vocabEntries.archivedAt))
          ),
      ]);
      return NextResponse.json(
        {
          totalEntries: Number(entryCountRows[0]?.count ?? 0),
          totalSenses: Number(senseCountRows[0]?.count ?? 0),
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    const slugFilter = (searchParams.get("slug") ?? "").trim().toLowerCase();
    const query = normalizeSearchText((searchParams.get("q") ?? "").trim());
    const rawTagParam = (searchParams.get("tag") ?? "").trim().toLowerCase();
    const selectedTags = rawTagParam
      ? rawTagParam.split(",").map((t) => t.trim()).filter(Boolean)
      : [];
    const posFilter = (searchParams.get("pos") ?? "").trim().toLowerCase();
    const masteryFilter = (searchParams.get("mastery") ?? "all").trim();
    const sortMode = (searchParams.get("sort") ?? "deck").trim();
    const page = Math.max(1, Number(searchParams.get("page") ?? "1") || 1);
    const limit = Math.min(
      100,
      Math.max(1, Number(searchParams.get("limit") ?? "24") || 24)
    );

    const [rawEntries, rawSenses, settings] = await Promise.all([
      db
        .select()
        .from(vocabEntries)
        .where(isNull(vocabEntries.archivedAt))
        .orderBy(asc(vocabEntries.orderIndex), asc(vocabEntries.term)),
      db
        .select()
        .from(vocabSenses)
        .where(isNull(vocabSenses.archivedAt))
        .orderBy(asc(vocabSenses.orderIndex)),
      isDemo ? Promise.resolve(DEFAULT_STUDY_SETTINGS) : getStudySettings(),
    ]);

    const demoNow = new Date();
    const entries = isDemo
      ? rawEntries.map((e) => sanitizeEntryForDemo(e))
      : rawEntries;
    const senses = isDemo
      ? rawSenses.map((s) => sanitizeSenseForDemo(s, demoNow))
      : rawSenses;

  const sensesBySlug = new Map<string, (typeof senses)[number][]>();
  const tagCounts = new Map<string, number>();
  const posCounts = new Map<string, number>();

  for (const s of senses) {
    const arr = sensesBySlug.get(s.entrySlug) ?? [];
    arr.push(s);
    sensesBySlug.set(s.entrySlug, arr);
  }

  for (const e of entries) {
    posCounts.set(e.pos, (posCounts.get(e.pos) ?? 0) + 1);
    for (const tag of e.tags ?? []) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const enriched = entries
    .map((entry) => {
      const entrySenses = sensesBySlug.get(entry.slug) ?? [];
      const activeSenses = entrySenses.filter((s) => !s.suspended);
      const {
        masteryStatus,
        activeSensesCount,
        suspendedSensesCount,
        matureSensesCount,
      } = computeEntryMastery(entrySenses);
      const totalLapses = activeSenses.reduce((acc, s) => acc + s.lapses, 0);
      const minSourceId =
        entry.sourceIds && entry.sourceIds.length > 0
          ? Math.min(...entry.sourceIds)
          : 999999;

      return {
        ...entry,
        deleteRequestedAt: entry.deleteRequestedAt
          ? new Date(entry.deleteRequestedAt).toISOString()
          : null,
        masteryStatus,
        activeSensesCount,
        suspendedSensesCount,
        matureSensesCount,
        totalLapses,
        minSourceId,
        senses: entrySenses.map((s) => ({
          ...s,
          due: new Date(s.due).toISOString(),
          lastReview: s.lastReview ? new Date(s.lastReview).toISOString() : null,
          suspendedAt: s.suspendedAt
            ? new Date(s.suspendedAt).toISOString()
            : null,
        })),
      };
    });

  const suspendedEntriesCount = enriched.filter(
    (e) => e.suspendedSensesCount > 0
  ).length;
  const deleteCandidatesCount = enriched.filter(
    (e) => e.deleteCandidate
  ).length;

  const filtered = enriched
    .filter((item) => {
      if (slugFilter && item.slug.toLowerCase() !== slugFilter) return false;
      if (
        selectedTags.length > 0 &&
        !selectedTags.every((t) =>
          (item.tags ?? []).some((tag) => tag.toLowerCase() === t)
        )
      ) {
        return false;
      }
      if (posFilter && item.pos.toLowerCase() !== posFilter) return false;
      if (masteryFilter === "suspended") {
        if (item.suspendedSensesCount === 0) return false;
      } else if (masteryFilter === "delete_candidate") {
        if (!item.deleteCandidate) return false;
      } else if (masteryFilter !== "all" && item.masteryStatus !== masteryFilter) {
        return false;
      }
      if (!query) return true;

      if (
        normalizeSearchText(item.term).includes(query) ||
        normalizeSearchText(item.pronunciationEs).includes(query) ||
        normalizeSearchText(item.pos).includes(query) ||
        (item.tags ?? []).some((t) => normalizeSearchText(t).includes(query))
      ) {
        return true;
      }
      return item.senses.some(
        (s) =>
          normalizeSearchText(s.meaningEs).includes(query) ||
          normalizeSearchText(stripMarkdownBold(s.en)).includes(query) ||
          normalizeSearchText(stripMarkdownBold(s.es)).includes(query) ||
          normalizeSearchText(s.pattern ?? "").includes(query)
      );
    });

  filtered.sort((a, b) => {
    if (sortMode === "alpha") return a.term.localeCompare(b.term);
    if (sortMode === "senses") return b.senses.length - a.senses.length;
    if (sortMode === "lapses") return b.totalLapses - a.totalLapses;
    return (
      a.orderIndex - b.orderIndex ||
      a.minSourceId - b.minSourceId ||
      a.term.localeCompare(b.term)
    );
  });

  const totalFiltered = filtered.length;
  const start = (page - 1) * limit;
  const pagedEntries = filtered.slice(start, start + limit);
  const hasMore = start + pagedEntries.length < totalFiltered;

  const tags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }));

  const posList = Array.from(posCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }));

  return NextResponse.json(
    {
      entries: pagedEntries,
      page,
      limit,
      totalFiltered,
      hasMore,
      totalEntries: entries.length,
      totalSenses: senses.length,
      suspendedEntriesCount,
      deleteCandidatesCount,
      enablePhraseSelection: settings.enablePhraseSelection,
      tags,
      posList,
    },
    { headers: NO_STORE_HEADERS }
  );
  });
}
