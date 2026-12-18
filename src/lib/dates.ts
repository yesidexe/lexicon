export function toBogotaDateKey(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

export function getBogotaDayStart(now = new Date()): Date {
  // America/Bogota observa UTC-5 permanente (sin DST)
  return new Date(`${toBogotaDateKey(now)}T00:00:00-05:00`);
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const dt = new Date(`${dateKey}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export function getWeekdayMondayFirst(dateKey: string): number {
  const dt = new Date(`${dateKey}T12:00:00Z`);
  return (dt.getUTCDay() + 6) % 7; // 0=Lun .. 6=Dom
}

export function computeStreaksFromDayKeys(
  activeDayKeys: string[],
  todayKey: string
): { streakDays: number; longestStreakDays: number } {
  const uniqueSorted = Array.from(new Set(activeDayKeys)).sort();
  if (uniqueSorted.length === 0) {
    return { streakDays: 0, longestStreakDays: 0 };
  }

  let longest = 1;
  let run = 1;
  for (let i = 1; i < uniqueSorted.length; i += 1) {
    if (shiftDateKey(uniqueSorted[i - 1], 1) === uniqueSorted[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const activeSet = new Set(uniqueSorted);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  let cursor: string | null = activeSet.has(todayKey)
    ? todayKey
    : activeSet.has(yesterdayKey)
      ? yesterdayKey
      : null;

  let current = 0;
  while (cursor && activeSet.has(cursor)) {
    current += 1;
    cursor = shiftDateKey(cursor, -1);
  }

  return { streakDays: current, longestStreakDays: longest };
}
