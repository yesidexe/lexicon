export function computeRemainingAfterRate(
  prevTotal: number,
  nextQueueLength: number,
  reInserted: boolean
): number {
  const delta = reInserted ? 0 : 1;
  return Math.max(nextQueueLength, prevTotal - delta);
}

export function computeRemainingAfterSkip(
  prevTotal: number,
  nextQueueLength: number
): number {
  return Math.max(nextQueueLength, prevTotal - 1);
}

export function computeRemainingAfterUndo(
  prevTotal: number,
  nextQueueLength: number,
  wasAlreadyInQueue: boolean
): number {
  const delta = wasAlreadyInQueue ? 0 : 1;
  return Math.max(nextQueueLength, prevTotal + delta);
}

export function computeRemainingAfterAppend(params: {
  currentQueueIds: string[];
  excludedAtRequest: ReadonlySet<string>;
  mergedQueueLength: number;
  serverRemaining: number;
}): number {
  let keptExcludedCount = 0;
  for (const id of params.currentQueueIds) {
    if (params.excludedAtRequest.has(id)) {
      keptExcludedCount += 1;
    }
  }
  return Math.max(
    params.mergedQueueLength,
    keptExcludedCount + Math.max(0, params.serverRemaining)
  );
}

export function shouldTriggerQueueTopUp(params: {
  loading: boolean;
  practiceMode: boolean;
  hasTargetedFilter: boolean;
  topUpInFlight: boolean;
  localQueueLength: number;
  totalQueueRemaining: number;
  threshold?: number;
}): boolean {
  const threshold = params.threshold ?? 10;
  if (
    params.loading ||
    params.practiceMode ||
    params.hasTargetedFilter ||
    params.topUpInFlight ||
    params.localQueueLength === 0 ||
    params.localQueueLength >= threshold
  ) {
    return false;
  }
  return params.totalQueueRemaining > params.localQueueLength;
}

export function buildPracticeReviewHref(
  slug: string | null,
  senseId: string | null,
  extra?: {
    tag?: string | null;
    pos?: string | null;
    mastery?: string | null;
  }
): string {
  const params = new URLSearchParams();
  if (slug) params.set("slug", slug);
  if (senseId) params.set("senseId", senseId);
  if (extra?.tag) params.set("tag", extra.tag);
  if (extra?.pos) params.set("pos", extra.pos);
  if (extra?.mastery) params.set("mastery", extra.mastery);
  params.set("mode", "practice");
  return `/review?${params.toString()}`;
}

export function resolveStoredExtraNew(
  stored: { dateKey?: string; extraNew?: number } | null | undefined,
  todayKey: string
): number {
  if (!stored || stored.dateKey !== todayKey) return 0;
  const val = Number(stored.extraNew);
  if (!Number.isFinite(val) || val < 0) return 0;
  return Math.min(100, Math.round(val));
}
