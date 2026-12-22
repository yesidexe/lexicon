export const LEARN_AHEAD_MS = 20 * 60 * 1000;
const DAY_MS = 86_400_000;

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Intercala tarjetas nuevas por palabra para no repetir 3 o 4 oraciones seguidas
 * de la misma palabra (ej. provide-1, provide-2, provide-3) y variar registro/etiquetas.
 */
export function interleaveNewByEntry<
  T extends {
    entry: { slug: string; tags?: string[] };
    sense: { orderIndex: number };
  },
>(rows: T[]): T[] {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const arr = buckets.get(row.entry.slug) ?? [];
    arr.push(row);
    buckets.set(row.entry.slug, arr);
  }
  for (const arr of buckets.values()) {
    arr.sort((a, b) => a.sense.orderIndex - b.sense.orderIndex);
  }

  // Mezcla separando entradas formal/academic de daily para no acumular bloques densos
  const academicKeys: string[] = [];
  const dailyKeys: string[] = [];
  for (const [slug, arr] of buckets.entries()) {
    const tags = arr[0]?.entry.tags ?? [];
    if (tags.includes("academic") || tags.includes("formal")) {
      academicKeys.push(slug);
    } else {
      dailyKeys.push(slug);
    }
  }

  const mixedDaily = shuffleArray(dailyKeys);
  const mixedAcademic = shuffleArray(academicKeys);
  let keys: string[] = [];
  while (mixedDaily.length > 0 || mixedAcademic.length > 0) {
    if (mixedDaily.length > 0) keys.push(mixedDaily.shift()!);
    if (mixedDaily.length > 0) keys.push(mixedDaily.shift()!);
    if (mixedAcademic.length > 0) keys.push(mixedAcademic.shift()!);
  }

  const result: T[] = [];
  while (keys.length > 0) {
    const nextKeys: string[] = [];
    for (const k of keys) {
      const bucket = buckets.get(k);
      if (bucket && bucket.length > 0) {
        result.push(bucket.shift()!);
        if (bucket.length > 0) nextKeys.push(k);
      }
    }
    keys = shuffleArray(nextKeys);
  }
  return result;
}

/**
 * Reordena lo mínimo posible para evitar dos sentidos seguidos de la misma palabra
 * cuando existen tarjetas de otras palabras en la cola.
 */
export function spreadConsecutiveEntries<
  T extends { entry: { slug: string } },
>(rows: T[]): T[] {
  if (rows.length <= 2) return [...rows];
  const remaining = [...rows];
  const result: T[] = [];

  while (remaining.length > 0) {
    const prevSlug = result.at(-1)?.entry.slug;
    const altIdx = prevSlug
      ? remaining.findIndex((r) => r.entry.slug !== prevSlug)
      : 0;
    const chosenIdx = altIdx !== -1 ? altIdx : 0;
    result.push(remaining.splice(chosenIdx, 1)[0]);
  }
  return result;
}

export type ReviewMasteryFilter = "new" | "learning" | "mature" | "leeches";

export interface QueueSenseShape {
  id: string;
  orderIndex: number;
  fsrsState: number;
  due: Date | string;
  scheduledDays?: number;
  lapses?: number;
  suspended?: boolean;
}

export interface SelectQueueOptions<T> {
  now: Date;
  filterSlug: string | null;
  filterSenseId?: string | null;
  filterTags?: string[];
  filterPos?: string | null;
  filterMastery?: ReviewMasteryFilter | null;
  cramMode: boolean;
  practiceMode: boolean;
  newAllowance: number;
  sessionMode?: "varied" | "standard";
  closedInSessionIds?: Set<string>;
  cooldownBlockedIds?: Set<string>;
  excludeSenseIds?: Set<string>;
  getRetrievability?: (row: T) => number;
  swapRandom?: boolean;
}

export interface SelectQueueResult<T> {
  orderedQueue: T[];
  dueLearningCount: number;
  dueReviewCount: number;
  newInSessionCount: number;
  totalNewLeft: number;
}

/**
 * Construye la cola de estudio para modos 'varied' y 'standard':
 * - Respeta cooldown de aprendizaje (4 h) y cierres de sesión en modo 'varied'
 * - Prioriza repasos vencidos por vencimiento, recuperabilidad baja y fallos (lapses)
 * - Nunca adelanta learningAhead si quedan repasos o nuevas (B-01)
 * - Evita tarjetas seguidas de la misma entrada
 */
export function selectReviewQueue<
  T extends {
    entry: { slug: string; pos?: string; tags?: string[] };
    sense: QueueSenseShape;
  },
>(rows: T[], opts: SelectQueueOptions<T>): SelectQueueResult<T> {
  const nowMs = opts.now.getTime();
  const mode = opts.sessionMode ?? "varied";
  const isVaried =
    mode === "varied" && !opts.filterSlug && !opts.filterSenseId && !opts.cramMode;
  const normalizedTags = (opts.filterTags ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const normalizedPos = opts.filterPos?.trim().toLowerCase() || null;
  const masteryFilter = opts.filterMastery ?? null;
  const bypassDueForFilter =
    Boolean(opts.filterSlug) ||
    Boolean(opts.filterSenseId) ||
    masteryFilter === "leeches";

  const learningDueNow: T[] = [];
  const learningAhead: T[] = [];
  const reviewQueue: T[] = [];
  const newQueue: T[] = [];
  const practiceAll: T[] = [];
  let dueLearningCount = 0;
  let dueReviewCount = 0;
  let totalNewLeft = 0;

  for (const row of rows) {
    if (opts.filterSlug && row.entry.slug !== opts.filterSlug) continue;
    if (normalizedPos && (row.entry.pos ?? "").toLowerCase() !== normalizedPos) {
      continue;
    }
    if (normalizedTags.length > 0) {
      const entryTags = (row.entry.tags ?? []).map((t) => t.toLowerCase());
      if (!normalizedTags.every((t) => entryTags.includes(t))) continue;
    }
    const s = row.sense;
    if (opts.filterSenseId && s.id !== opts.filterSenseId) continue;
    if (masteryFilter) {
      const scheduledDays = s.scheduledDays ?? 0;
      const lapses = s.lapses ?? 0;
      if (masteryFilter === "new" && s.fsrsState !== 0) continue;
      if (
        masteryFilter === "learning" &&
        !(
          s.fsrsState === 1 ||
          s.fsrsState === 3 ||
          (s.fsrsState === 2 && scheduledDays < 21)
        )
      ) {
        continue;
      }
      if (
        masteryFilter === "mature" &&
        !(s.fsrsState === 2 && scheduledDays >= 21)
      ) {
        continue;
      }
      if (masteryFilter === "leeches" && lapses <= 0) continue;
    }

    if (opts.excludeSenseIds?.has(s.id)) continue;

    const allowSuspendedPractice =
      opts.practiceMode && Boolean(opts.filterSlug || opts.filterSenseId);
    if (s.suspended && !allowSuspendedPractice) continue;

    if (opts.practiceMode) {
      practiceAll.push(row);
      continue;
    }

    if (isVaried && opts.closedInSessionIds?.has(s.id)) {
      continue;
    }

    const dueTime = new Date(s.due).getTime();
    const isDue = dueTime <= nowMs;
    const isLearnAhead = dueTime <= nowMs + LEARN_AHEAD_MS;

    if (s.fsrsState === 0) {
      totalNewLeft += 1;
      newQueue.push(row);
    } else if (s.fsrsState === 1 || s.fsrsState === 3) {
      if (isVaried && opts.cooldownBlockedIds?.has(s.id)) {
        continue;
      }
      if (isDue || opts.cramMode || bypassDueForFilter) {
        dueLearningCount += 1;
        learningDueNow.push(row);
      } else if (isLearnAhead) {
        learningAhead.push(row);
      }
    } else if (s.fsrsState === 2) {
      if (isDue || opts.cramMode || bypassDueForFilter) {
        dueReviewCount += 1;
        reviewQueue.push(row);
      }
    }
  }

  if (opts.practiceMode) {
    const ordered =
      opts.filterSlug && !opts.swapRandom
        ? [...practiceAll].sort((a, b) => a.sense.orderIndex - b.sense.orderIndex)
        : interleaveNewByEntry(practiceAll);
    return {
      orderedQueue: ordered,
      dueLearningCount: 0,
      dueReviewCount: 0,
      newInSessionCount: 0,
      totalNewLeft,
    };
  }

  // Prioridad inteligente en modo variado para repasos vencidos
  const prioritizedReviews = isVaried
    ? [...reviewQueue]
        .map((row) => {
          const dueMs = new Date(row.sense.due).getTime();
          const overdue = Math.min(1, Math.max(0, (nowMs - dueMs) / (14 * DAY_MS)));
          const retrievability = opts.getRetrievability
            ? opts.getRetrievability(row)
            : 0.9;
          const lapses = row.sense.lapses ?? 0;
          const score =
            0.55 * overdue +
            0.25 * (1 - retrievability) +
            0.15 * Math.min(1, lapses / 5) +
            0.05 * Math.random();
          return { row, score };
        })
        .sort((a, b) => b.score - a.score)
        .map((x) => x.row)
    : reviewQueue;

  const variedNew =
    opts.filterSlug && !opts.swapRandom ? newQueue : interleaveNewByEntry(newQueue);
  const allowedNew =
    opts.filterSlug || opts.cramMode
      ? variedNew
      : variedNew.slice(0, opts.newAllowance);

  let orderedQueue = [...learningDueNow, ...prioritizedReviews, ...allowedNew];

  if (opts.swapRandom) {
    orderedQueue = shuffleArray(orderedQueue);
  } else if (isVaried) {
    orderedQueue = spreadConsecutiveEntries(orderedQueue);
  }

  // Solo adelantar tarjetas en aprendizaje (<= 20m) cuando NO hay nada más pendiente
  if (
    orderedQueue.length === 0 &&
    learningAhead.length > 0 &&
    !opts.filterSlug &&
    !opts.filterSenseId &&
    !opts.cramMode
  ) {
    orderedQueue.push(...learningAhead);
  }

  return {
    orderedQueue,
    dueLearningCount,
    dueReviewCount,
    newInSessionCount: allowedNew.length,
    totalNewLeft,
  };
}
