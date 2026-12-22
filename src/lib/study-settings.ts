import type { StepUnit } from "ts-fsrs";

export type StepPresetId = "anki_default" | "spaced_5m" | "calm_10m" | "slow_15m";
export type SessionMode = "varied" | "standard";
export type RatingButtonsMode = 4 | 2;

export interface StudySettings {
  dailyNewLimit: number;
  requestRetention: number;
  stepPreset: StepPresetId;
  sessionMode: SessionMode;
  maxAgainPerSession: 2 | 3;
  againGapCards: number;
  learningCooldownMinutes: number;
  enablePhraseSelection: boolean;
  ratingButtons: RatingButtonsMode;
}

export const DEFAULT_STUDY_SETTINGS: StudySettings = {
  dailyNewLimit: 20,
  requestRetention: 0.9,
  stepPreset: "anki_default",
  sessionMode: "varied",
  maxAgainPerSession: 2,
  againGapCards: 4,
  learningCooldownMinutes: 240,
  enablePhraseSelection: false,
  ratingButtons: 4,
};

export const STEP_PRESETS: Record<
  StepPresetId,
  {
    label: string;
    description: string;
    learningSteps: StepUnit[];
    relearningSteps: StepUnit[];
  }
> = {
  anki_default: {
    label: "Anki estándar (1 min / 10 min)",
    description: "Si fallas vuelve en 1 min; si aciertas pasa a 10 min y luego a días.",
    learningSteps: ["1m", "10m"],
    relearningSteps: ["10m"],
  },
  spaced_5m: {
    label: "Espaciado (5 min / 15 min)",
    description: "Si fallas vuelve en 5 min para no repetirla en el turno siguiente.",
    learningSteps: ["5m", "15m"],
    relearningSteps: ["10m"],
  },
  calm_10m: {
    label: "Pausado (10 min)",
    description: "Si fallas vuelve en 10 min; ideal para sesiones largas sin repetición inmediata.",
    learningSteps: ["10m"],
    relearningSteps: ["10m"],
  },
  slow_15m: {
    label: "Muy pausado (15 min)",
    description: "Si fallas vuelve en 15 min; útil cuando estudias muchas tarjetas nuevas.",
    learningSteps: ["15m"],
    relearningSteps: ["15m"],
  },
};

export function sanitizeStudySettings(
  input: Partial<StudySettings> | null | undefined
): StudySettings {
  const dailyRaw = Number(input?.dailyNewLimit);
  const dailyNewLimit =
    Number.isFinite(dailyRaw) && dailyRaw >= 5 && dailyRaw <= 100
      ? Math.round(dailyRaw)
      : DEFAULT_STUDY_SETTINGS.dailyNewLimit;

  const retRaw = Number(input?.requestRetention);
  const requestRetention =
    Number.isFinite(retRaw) && retRaw >= 0.75 && retRaw <= 0.97
      ? Number(retRaw.toFixed(2))
      : DEFAULT_STUDY_SETTINGS.requestRetention;

  const presetRaw = input?.stepPreset;
  const stepPreset: StepPresetId =
    presetRaw && presetRaw in STEP_PRESETS
      ? (presetRaw as StepPresetId)
      : DEFAULT_STUDY_SETTINGS.stepPreset;

  const sessionMode: SessionMode =
    input?.sessionMode === "standard" || input?.sessionMode === "varied"
      ? input.sessionMode
      : DEFAULT_STUDY_SETTINGS.sessionMode;

  const maxAgainRaw = Number(input?.maxAgainPerSession);
  const maxAgainPerSession: 2 | 3 = maxAgainRaw === 3 ? 3 : maxAgainRaw === 2 ? 2 : DEFAULT_STUDY_SETTINGS.maxAgainPerSession;

  const gapRaw = Number(input?.againGapCards);
  const againGapCards =
    Number.isFinite(gapRaw) && gapRaw >= 2 && gapRaw <= 8
      ? Math.round(gapRaw)
      : DEFAULT_STUDY_SETTINGS.againGapCards;

  const cooldownRaw = Number(input?.learningCooldownMinutes);
  const learningCooldownMinutes =
    Number.isFinite(cooldownRaw) && cooldownRaw >= 60 && cooldownRaw <= 1440
      ? Math.round(cooldownRaw)
      : DEFAULT_STUDY_SETTINGS.learningCooldownMinutes;

  const enablePhraseSelection =
    typeof input?.enablePhraseSelection === "boolean"
      ? input.enablePhraseSelection
      : DEFAULT_STUDY_SETTINGS.enablePhraseSelection;

  const ratingButtonsRaw = Number(input?.ratingButtons);
  const ratingButtons: RatingButtonsMode =
    ratingButtonsRaw === 2
      ? 2
      : ratingButtonsRaw === 4
        ? 4
        : DEFAULT_STUDY_SETTINGS.ratingButtons;

  return {
    dailyNewLimit,
    requestRetention,
    stepPreset,
    sessionMode,
    maxAgainPerSession,
    againGapCards,
    learningCooldownMinutes,
    enablePhraseSelection,
    ratingButtons,
  };
}
