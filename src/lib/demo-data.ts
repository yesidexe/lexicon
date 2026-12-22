import type { VocabEntryRow, VocabSenseRow } from "@/db/schema";
import { shiftDateKey, toBogotaDateKey } from "@/lib/dates";
import type { DeckInboxMatcher } from "@/lib/inbox-matcher";

const DAY_MS = 86_400_000;

function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function sanitizeEntryForDemo(entry: VocabEntryRow): VocabEntryRow {
  return {
    ...entry,
    deleteCandidate: false,
    deleteRequestedAt: null,
  };
}

/**
 * Replaces owner scheduling/suspension state with deterministic synthetic progress
 * so Demo visitors get a realistic tour without exposing any personal history.
 */
export function sanitizeSenseForDemo(
  sense: VocabSenseRow,
  now = new Date()
): VocabSenseRow {
  const h = stableHash(sense.id);
  const bucket = h % 100;
  const base: VocabSenseRow = {
    ...sense,
    fsrsState: 0,
    due: now,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    learningSteps: 0,
    lastReview: null,
    skipCount: 0,
    version: 0,
    suspended: false,
    suspendedReason: null,
    suspendedAt: null,
  };

  // ~65% New
  if (bucket < 65) {
    return base;
  }

  // ~10% Learning (half due now, half scheduled soon)
  if (bucket < 75) {
    const isDueNow = h % 2 === 0;
    return {
      ...base,
      fsrsState: 1,
      due: new Date(now.getTime() + (isDueNow ? -15 : 45) * 60_000),
      stability: 1.5,
      difficulty: 5.2,
      reps: 1 + (h % 2),
      lapses: bucket === 74 ? 1 : 0,
      learningSteps: 1,
      lastReview: new Date(now.getTime() - 2 * 3600_000),
    };
  }

  // ~15% Young review (<21d) — mix of due now and upcoming 1..14 days
  if (bucket < 90) {
    const dueOffsetDays = bucket < 80 ? -1 : 1 + (h % 14);
    const lapses = bucket >= 87 ? 1 + (h % 3) : 0;
    const scheduledDays = 4 + (h % 15);
    return {
      ...base,
      fsrsState: 2,
      due: new Date(now.getTime() + dueOffsetDays * DAY_MS),
      stability: scheduledDays * 1.15,
      difficulty: lapses > 0 ? 6.8 : 4.9,
      elapsedDays: Math.max(1, scheduledDays - 1),
      scheduledDays,
      reps: 3 + (h % 4),
      lapses,
      lastReview: new Date(now.getTime() - (scheduledDays - dueOffsetDays) * DAY_MS),
    };
  }

  // ~10% Mature review (>=21d)
  const scheduledDays = 25 + (h % 60);
  const dueOffsetDays = 3 + (h % 27);
  return {
    ...base,
    fsrsState: 2,
    due: new Date(now.getTime() + dueOffsetDays * DAY_MS),
    stability: scheduledDays * 1.25,
    difficulty: 4.1,
    elapsedDays: Math.max(10, scheduledDays - 5),
    scheduledDays,
    reps: 6 + (h % 6),
    lapses: 0,
    lastReview: new Date(now.getTime() - (scheduledDays - dueOffsetDays) * DAY_MS),
  };
}

interface DemoSeedInbox {
  id: number;
  word: string;
  normalizedWord: string;
  contextSentence: string | null;
  sourceSenseId: string | null;
  quickMeaning: string | null;
  daysAgo: number;
}

const DEMO_INBOX_SEEDS: DemoSeedInbox[] = [
  {
    id: 1,
    word: "serendipity",
    normalizedWord: "serendipity",
    contextSentence: "Finding that small bookshop in Lisbon was pure serendipity.",
    sourceSenseId: null,
    quickMeaning: "hallazgo afortunado e inesperado (ejemplo demo)",
    daysAgo: 0,
  },
  {
    id: 2,
    word: "steer clear of",
    normalizedWord: "steer clear of",
    contextSentence: "I'd steer clear of downtown during rush hour.",
    sourceSenseId: null,
    quickMeaning: "mantenerse alejado de algo (ejemplo demo)",
    daysAgo: 1,
  },
  {
    id: 3,
    word: "bringing",
    normalizedWord: "bringing",
    contextSentence: "Thanks for bringing snacks to the study session.",
    sourceSenseId: null,
    quickMeaning: "ejemplo demo de raíz ya existente en el mazo",
    daysAgo: 2,
  },
  {
    id: 4,
    word: "provide",
    normalizedWord: "provide",
    contextSentence: "They provide clear examples for every expression.",
    sourceSenseId: null,
    quickMeaning: "ejemplo demo de palabra ya cubierta en tu biblioteca",
    daysAgo: 3,
  },
];

export function buildDemoInboxItems(
  matcher: DeckInboxMatcher,
  now = new Date()
) {
  return DEMO_INBOX_SEEDS.map((seed) => {
    const match = matcher.match(seed.word);
    return {
      id: seed.id,
      word: seed.word,
      normalizedWord: seed.normalizedWord,
      contextSentence: seed.contextSentence,
      sourceSenseId: seed.sourceSenseId,
      quickMeaning: seed.quickMeaning,
      status: "pending",
      createdAt: new Date(now.getTime() - seed.daysAgo * DAY_MS).toISOString(),
      matchKind: match.kind,
      confidence: match.confidence,
      statusLabel: match.statusLabel,
      statusDetail: match.statusDetail,
      isResolvedInDeck: match.isResolvedInDeck,
      inDeckSlug: match.inDeckSlug,
      inDeckTerm: match.inDeckTerm,
      secondaryMatches: match.secondaryMatches ?? [],
    };
  });
}

export function buildDemoStats(
  entries: VocabEntryRow[],
  senses: VocabSenseRow[],
  now = new Date()
) {
  const todayKey = toBogotaDateKey(now);
  const entryBySlug = new Map(entries.map((e) => [e.slug, e]));
  const demoSenses = senses.map((s) => sanitizeSenseForDemo(s, now));

  let newCount = 0;
  let learningCount = 0;
  let youngCount = 0;
  let matureCount = 0;
  let dueNow = 0;
  let ivLt7 = 0;
  let iv7to21 = 0;
  let iv21to90 = 0;
  let iv90to365 = 0;
  let ivGt365 = 0;

  const forecastMap = new Map<string, number>();
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const forecast30EndKey = shiftDateKey(todayKey, 30);

  for (const s of demoSenses) {
    if (s.fsrsState === 0) {
      newCount += 1;
    } else {
      if (s.scheduledDays < 7) ivLt7 += 1;
      else if (s.scheduledDays < 21) iv7to21 += 1;
      else if (s.scheduledDays < 90) iv21to90 += 1;
      else if (s.scheduledDays < 365) iv90to365 += 1;
      else ivGt365 += 1;

      if (s.fsrsState === 1 || s.fsrsState === 3) {
        learningCount += 1;
        if (s.due.getTime() <= now.getTime()) dueNow += 1;
      } else if (s.fsrsState === 2) {
        if (s.scheduledDays >= 21) matureCount += 1;
        else youngCount += 1;
        if (s.due.getTime() <= now.getTime()) {
          dueNow += 1;
        } else {
          const dueKey = toBogotaDateKey(s.due);
          if (dueKey >= tomorrowKey && dueKey <= forecast30EndKey) {
            forecastMap.set(dueKey, (forecastMap.get(dueKey) ?? 0) + 1);
          }
        }
      }
    }
  }

  const heatmap: {
    date: string;
    count: number;
    newCount: number;
    reviewCount: number;
  }[] = [];

  for (let offset = -90; offset <= 0; offset += 1) {
    const dKey = shiftDateKey(todayKey, offset);
    const h = stableHash(`demo-day:${offset}`);
    // Ensure a realistic 6-day active streak ending today
    const active = offset >= -5 || h % 10 < 7;
    if (!active) {
      heatmap.push({ date: dKey, count: 0, newCount: 0, reviewCount: 0 });
      continue;
    }
    const newToday = offset === 0 ? 4 : 3 + (h % 8);
    const reviewToday = offset === 0 ? 10 : 8 + ((h >>> 4) % 24);
    heatmap.push({
      date: dKey,
      count: newToday + reviewToday,
      newCount: newToday,
      reviewCount: reviewToday,
    });
  }

  const dailyBreakdown14d = heatmap.slice(-14);
  const reviewedToday = heatmap[heatmap.length - 1]?.count ?? 0;
  const reviewedLast7Days = heatmap
    .slice(-7)
    .reduce((acc, d) => acc + d.count, 0);
  const totalReviews = heatmap.reduce((acc, d) => acc + d.count, 0);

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

  const leeches = demoSenses
    .filter((s) => s.lapses > 0 && entryBySlug.has(s.entrySlug))
    .sort((a, b) => b.lapses - a.lapses || b.reps - a.reps || a.id.localeCompare(b.id))
    .slice(0, 6)
    .map((s) => {
      const e = entryBySlug.get(s.entrySlug)!;
      return {
        id: s.id,
        entrySlug: s.entrySlug,
        term: e.term,
        pronunciationEs: e.pronunciationEs,
        meaningEs: s.meaningEs,
        en: s.en,
        lapses: s.lapses,
        reps: s.reps,
      };
    });

  const again = Math.round(totalReviews * 0.09);
  const hard = Math.round(totalReviews * 0.14);
  const easy = Math.round(totalReviews * 0.17);
  const good = Math.max(0, totalReviews - again - hard - easy);

  const posCounts = new Map<string, number>();
  for (const e of entries) {
    posCounts.set(e.pos, (posCounts.get(e.pos) ?? 0) + 1);
  }
  const totalEntryCount = Math.max(1, entries.length);
  const posBreakdown = Array.from(posCounts.entries())
    .map(([pos, count]) => {
      const h = stableHash(`demo-pos:${pos}`);
      const estReviews = Math.max(
        4,
        Math.round((count / totalEntryCount) * totalReviews)
      );
      const retentionRate = 83 + (h % 13);
      return {
        pos,
        totalReviews: estReviews,
        retentionRate,
      };
    })
    .sort((a, b) => b.totalReviews - a.totalReviews || a.pos.localeCompare(b.pos));

  const intervalDistribution = [
    { bucket: "<7d", count: ivLt7 },
    { bucket: "7-21d", count: iv7to21 },
    { bucket: "21-90d", count: iv21to90 },
    { bucket: "90-365d", count: iv90to365 },
    { bucket: ">1a", count: ivGt365 },
  ];

  return {
    demo: true,
    todayKey,
    totalEntries: entries.length,
    totalSenses: demoSenses.length,
    suspendedCount: 0,
    dueNow,
    reviewedToday,
    reviewedLast7Days,
    totalReviews,
    targetRetention: 90,
    retentionRate: 91,
    trueRetentionRate: 92,
    learningRetentionRate: 86,
    studyMsToday: reviewedToday * 8500,
    avgDurationMsToday: 8500,
    avgDurationMsOverall: 9200,
    streakDays: 6,
    longestStreakDays: 14,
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
  };
}
