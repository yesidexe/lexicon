import { NextResponse, type NextRequest } from "next/server";
import { asc, eq, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { vocabEntries, vocabSenses, webInbox } from "@/db/schema";
import { getStudySettings } from "@/db/settings";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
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
    const { errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    const db = await getDb();
    const { searchParams } = request.nextUrl;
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

    const [entries, senses, pendingInbox, settings] = await Promise.all([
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
      db
        .select({ id: webInbox.id })
        .from(webInbox)
        .where(eq(webInbox.status, "pending")),
      getStudySettings(),
    ]);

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
      const suspendedSensesCount = entrySenses.length - activeSenses.length;
      const matureCount = activeSenses.filter(
        (s) => s.fsrsState === 2 && s.scheduledDays >= 21
      ).length;
      const learningCount = activeSenses.filter(
        (s) =>
          s.fsrsState === 1 ||
          s.fsrsState === 3 ||
          (s.fsrsState === 2 && s.scheduledDays < 21)
      ).length;
      const totalLapses = activeSenses.reduce((acc, s) => acc + s.lapses, 0);
      const minSourceId =
        entry.sourceIds && entry.sourceIds.length > 0
          ? Math.min(...entry.sourceIds)
          : 999999;

      let masteryStatus: "new" | "learning" | "mature" | "suspended" = "new";
      if (entrySenses.length > 0 && activeSenses.length === 0) {
        masteryStatus = "suspended";
      } else if (activeSenses.length > 0 && matureCount === activeSenses.length) {
        masteryStatus = "mature";
      } else if (learningCount > 0 || matureCount > 0) {
        masteryStatus = "learning";
      }

      return {
        ...entry,
        deleteRequestedAt: entry.deleteRequestedAt
          ? new Date(entry.deleteRequestedAt).toISOString()
          : null,
        masteryStatus,
        activeSensesCount: activeSenses.length,
        suspendedSensesCount,
        matureSensesCount: matureCount,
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
      pendingInboxCount: pendingInbox.length,
      enablePhraseSelection: settings.enablePhraseSelection,
      tags,
      posList,
    },
    { headers: NO_STORE_HEADERS }
  );
  });
}
