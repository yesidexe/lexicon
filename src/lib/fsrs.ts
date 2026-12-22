import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Grades,
  Rating,
  State,
  type Card,
  type FSRS,
  type Grade,
} from "ts-fsrs";
import type { VocabSenseRow } from "@/db/schema";
import {
  DEFAULT_STUDY_SETTINGS,
  STEP_PRESETS,
  type StepPresetId,
  type StudySettings,
} from "@/lib/study-settings";

const schedulerCache = new Map<string, FSRS>();

export function getFsrsScheduler(
  settings: StudySettings = DEFAULT_STUDY_SETTINGS
): FSRS {
  const presetKey: StepPresetId =
    settings.stepPreset in STEP_PRESETS ? settings.stepPreset : "anki_default";
  const cacheKey = `${settings.requestRetention}|${presetKey}`;
  const cached = schedulerCache.get(cacheKey);
  if (cached) return cached;

  const preset = STEP_PRESETS[presetKey];
  const instance = fsrs(
    generatorParameters({
      enable_fuzz: false,
      enable_short_term: true,
      maximum_interval: 3650,
      request_retention: settings.requestRetention,
      learning_steps: preset.learningSteps,
      relearning_steps: preset.relearningSteps,
    })
  );
  schedulerCache.set(cacheKey, instance);
  return instance;
}

export function getSenseRetrievability(
  row: VocabSenseRow,
  now = new Date(),
  settings: StudySettings = DEFAULT_STUDY_SETTINGS
): number {
  const scheduler = getFsrsScheduler(settings);
  const card = rowToFsrsCard(row);
  if (!card.last_review || !Number.isFinite(card.stability) || card.stability <= 0) {
    return 0;
  }
  return scheduler.get_retrievability(card, now, false);
}

export type RatingValue = 1 | 2 | 3 | 4;

export interface IntervalPreview {
  rating: RatingValue;
  label: string;
  intervalText: string;
  due: string;
}

const RATING_LABELS: Record<RatingValue, string> = {
  1: "Otra vez",
  2: "Difícil",
  3: "Bien",
  4: "Fácil",
};

export function rowToFsrsCard(row: VocabSenseRow): Card {
  if (row.reps === 0 && row.fsrsState === State.New && !row.lastReview) {
    return createEmptyCard(new Date(row.due));
  }
  return {
    due: new Date(row.due),
    stability: row.stability,
    difficulty: row.difficulty,
    elapsed_days: row.elapsedDays,
    scheduled_days: row.scheduledDays,
    reps: row.reps,
    lapses: row.lapses,
    learning_steps: row.learningSteps,
    state: row.fsrsState as State,
    last_review: row.lastReview ? new Date(row.lastReview) : undefined,
  };
}

export function formatIntervalEs(now: Date, nextDue: Date): string {
  const diffMs = Math.max(0, nextDue.getTime() - now.getTime());
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 1) return "< 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(diffMs / 86_400_000);
  if (days < 30) return `${days} día${days > 1 ? "s" : ""}`;
  if (days >= 360) {
    const years = (days / 365).toFixed(1).replace(/\.0$/, "");
    return `${years} año${years === "1" ? "" : "s"}`;
  }
  const months = Math.max(1, Math.round(days / 30));
  if (months >= 12) return "1 año";
  return `${months} mes${months > 1 ? "es" : ""}`;
}

export function previewSenseRatings(
  row: VocabSenseRow,
  now = new Date(),
  settings: StudySettings = DEFAULT_STUDY_SETTINGS
): IntervalPreview[] {
  const scheduler = getFsrsScheduler(settings);
  const card = rowToFsrsCard(row);
  const outcomes = scheduler.repeat(card, now);

  return Grades.map((grade: Grade) => {
    const next = outcomes[grade].card;
    const ratingVal = grade as RatingValue;
    return {
      rating: ratingVal,
      label: RATING_LABELS[ratingVal],
      intervalText: formatIntervalEs(now, next.due),
      due: next.due.toISOString(),
    };
  });
}

export function scheduleSenseReview(
  row: VocabSenseRow,
  ratingValue: RatingValue,
  now = new Date(),
  settings: StudySettings = DEFAULT_STUDY_SETTINGS
) {
  const scheduler = getFsrsScheduler(settings);
  const card = rowToFsrsCard(row);
  const outcomes = scheduler.repeat(card, now);
  const grade = ratingValue as Grade;
  const result = outcomes[grade];
  const updated = result.card;

  return {
    stateBefore: card.state as number,
    nextFields: {
      fsrsState: updated.state as number,
      due: updated.due,
      stability: updated.stability,
      difficulty: updated.difficulty,
      elapsedDays: updated.elapsed_days,
      scheduledDays: updated.scheduled_days,
      reps: updated.reps,
      lapses: updated.lapses,
      learningSteps: updated.learning_steps,
      lastReview: updated.last_review ?? now,
    },
    ratingUsed: grade === Rating.Again ? 1 : ratingValue,
  };
}
