export type MasteryStatus = "new" | "learning" | "mature" | "suspended";

export interface LibrarySenseStateLike {
  id: string;
  fsrsState: number;
  scheduledDays: number;
  suspended: boolean;
  suspendedReason: string | null;
}

export function computeEntryMastery<
  T extends Pick<
    LibrarySenseStateLike,
    "fsrsState" | "scheduledDays" | "suspended"
  >,
>(
  senses: T[]
): {
  masteryStatus: MasteryStatus;
  activeSensesCount: number;
  suspendedSensesCount: number;
  matureSensesCount: number;
} {
  const activeSenses = senses.filter((s) => !s.suspended);
  const suspendedSensesCount = senses.length - activeSenses.length;
  const matureSensesCount = activeSenses.filter(
    (s) => s.fsrsState === 2 && s.scheduledDays >= 21
  ).length;
  const learningCount = activeSenses.filter(
    (s) =>
      s.fsrsState === 1 ||
      s.fsrsState === 3 ||
      (s.fsrsState === 2 && s.scheduledDays < 21)
  ).length;

  let masteryStatus: MasteryStatus = "new";
  if (senses.length > 0 && activeSenses.length === 0) {
    masteryStatus = "suspended";
  } else if (
    activeSenses.length > 0 &&
    matureSensesCount === activeSenses.length
  ) {
    masteryStatus = "mature";
  } else if (learningCount > 0 || matureSensesCount > 0) {
    masteryStatus = "learning";
  }

  return {
    masteryStatus,
    activeSensesCount: activeSenses.length,
    suspendedSensesCount,
    matureSensesCount,
  };
}

export function applySenseSuspensionPatch<
  TSense extends LibrarySenseStateLike,
  TEntry extends {
    masteryStatus: MasteryStatus;
    activeSensesCount: number;
    suspendedSensesCount: number;
    matureSensesCount: number;
    senses: TSense[];
  },
>(
  entry: TEntry,
  senseIds: string[],
  suspended: boolean,
  reason: string | null
): TEntry {
  const targetSet = new Set(senseIds);
  const nextSenses = entry.senses.map((s) =>
    targetSet.has(s.id)
      ? {
          ...s,
          suspended,
          suspendedReason: suspended ? reason : null,
        }
      : s
  );
  const mastery = computeEntryMastery(nextSenses);
  return {
    ...entry,
    ...mastery,
    senses: nextSenses,
  };
}
