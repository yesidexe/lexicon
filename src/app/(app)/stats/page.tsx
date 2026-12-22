"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  BarChart3,
  Calendar,
  CheckCircle2,
  Clock,
  Flame,
  Layers,
  RefreshCw,
  Tag,
  Target,
} from "lucide-react";
import { RichText } from "@/components/RichText";
import { StatsDashboardSkeleton } from "@/components/ui/Skeleton";
import { apiFetchJson } from "@/lib/api-client";
import { getWeekdayMondayFirst, shiftDateKey } from "@/lib/dates";

interface HeatmapDay {
  date: string;
  count: number;
  newCount: number;
  reviewCount: number;
}

interface StatsData {
  todayKey: string;
  totalEntries: number;
  totalSenses: number;
  suspendedCount?: number;
  dueNow: number;
  reviewedToday: number;
  reviewedLast7Days: number;
  totalReviews: number;
  targetRetention?: number;
  retentionRate: number | null;
  trueRetentionRate: number | null;
  learningRetentionRate: number | null;
  studyMsToday: number;
  avgDurationMsToday: number | null;
  avgDurationMsOverall: number | null;
  streakDays: number;
  longestStreakDays: number;
  mastery: {
    newCount: number;
    learningCount: number;
    youngCount: number;
    matureCount: number;
  };
  ratingBreakdown: {
    again: number;
    hard: number;
    good: number;
    easy: number;
  };
  intervalDistribution?: {
    bucket: string;
    count: number;
  }[];
  posBreakdown?: {
    pos: string;
    totalReviews: number;
    retentionRate: number;
  }[];
  heatmap: HeatmapDay[];
  dailyBreakdown14d: HeatmapDay[];
  forecast: {
    dueNext7Days: number;
    dueNext30Days: number;
    daily14d: { date: string; count: number }[];
  };
  leeches: {
    id: string;
    entrySlug: string;
    term: string;
    pronunciationEs: string;
    meaningEs: string;
    en: string;
    lapses: number;
    reps: number;
  }[];
}

const MONTH_SHORT = [
  "Ene",
  "Feb",
  "Mar",
  "Abr",
  "May",
  "Jun",
  "Jul",
  "Ago",
  "Sep",
  "Oct",
  "Nov",
  "Dic",
];

const WEEKDAY_LABELS = ["L", "M", "X", "J", "V", "S", "D"];

function heatColor(count: number): string {
  if (count === 0) return "bg-[var(--surface-muted)]";
  if (count <= 5) return "bg-emerald-500/30";
  if (count <= 15) return "bg-emerald-500/55";
  if (count <= 30) return "bg-emerald-500/80";
  return "bg-emerald-500";
}

function formatDurationShort(ms: number | null): string {
  if (!ms || ms <= 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins} min`;
}

function formatShortDay(dateKey: string): string {
  const parts = dateKey.split("-");
  const monthIdx = Number(parts[1] ?? 1) - 1;
  const day = Number(parts[2] ?? 1);
  return `${day} ${MONTH_SHORT[monthIdx] ?? ""}`;
}

export default function StatsPage() {
  const [stats, setStats] = useState<StatsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeForecast, setActiveForecast] = useState<{
    date: string;
    count: number;
  } | null>(null);
  const [activeActivity, setActiveActivity] = useState<HeatmapDay | null>(null);
  const [activeHeatDay, setActiveHeatDay] = useState<HeatmapDay | null>(null);

  const loadStats = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetchJson<StatsData>("/api/stats");
      setStats(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "No se pudieron cargar las estadísticas."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  // Calendario alineado de 13 semanas x 7 días terminando en todayKey
  const calendarWeeks = useMemo(() => {
    if (!stats) return [];
    const byDate = new Map(stats.heatmap.map((d) => [d.date, d]));
    const todayWeekday = getWeekdayMondayFirst(stats.todayKey);
    const startKey = shiftDateKey(stats.todayKey, -(12 * 7 + todayWeekday));

    const weeks: {
      monthLabel: string | null;
      days: (HeatmapDay | null)[];
    }[] = [];

    let cursor = startKey;
    let lastMonth = "";

    for (let w = 0; w < 13; w += 1) {
      let monthLabel: string | null = null;
      const days: (HeatmapDay | null)[] = [];
      for (let d = 0; d < 7; d += 1) {
        if (cursor > stats.todayKey) {
          days.push(null);
        } else {
          const monthPart = cursor.slice(5, 7);
          if (monthPart !== lastMonth) {
            monthLabel = MONTH_SHORT[Number(monthPart) - 1] ?? null;
            lastMonth = monthPart;
          }
          days.push(
            byDate.get(cursor) ?? {
              date: cursor,
              count: 0,
              newCount: 0,
              reviewCount: 0,
            }
          );
        }
        cursor = shiftDateKey(cursor, 1);
      }
      weeks.push({ monthLabel, days });
    }
    return weeks;
  }, [stats]);

  if (loading) {
    return <StatsDashboardSkeleton />;
  }

  if (error || !stats) {
    return (
      <div className="card-elevated rounded-2xl p-8 text-center space-y-3 max-w-md mx-auto my-12">
        <p className="text-sm font-semibold text-rose-600 dark:text-rose-400">
          {error ?? "No se pudieron obtener las métricas."}
        </p>
        <button
          type="button"
          onClick={loadStats}
          className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Reintentar
        </button>
      </div>
    );
  }

  const total = Math.max(1, stats.totalSenses);
  const pctNew = (stats.mastery.newCount / total) * 100;
  const pctLearn = (stats.mastery.learningCount / total) * 100;
  const pctYoung = (stats.mastery.youngCount / total) * 100;
  const pctMature = (stats.mastery.matureCount / total) * 100;

  const maxForecast = Math.max(
    1,
    ...stats.forecast.daily14d.map((d) => d.count)
  );
  const maxDailyActivity = Math.max(
    1,
    ...stats.dailyBreakdown14d.map((d) => d.count)
  );
  const targetRetention = stats.targetRetention ?? 90;
  const effectiveRetention = stats.trueRetentionRate ?? stats.retentionRate;
  const retentionStatus =
    effectiveRetention === null
      ? {
          text: `Objetivo FSRS: ${targetRetention}%`,
          cls: "text-[var(--text-muted)]",
        }
      : Math.abs(effectiveRetention - targetRetention) <= 3
        ? {
            text: `En rango del objetivo (${targetRetention}%)`,
            cls: "text-emerald-700 dark:text-emerald-300",
          }
        : effectiveRetention > targetRetention + 3
          ? {
              text: `Sobre tu objetivo (${targetRetention}%) · puedes bajarlo para menos carga`,
              cls: "text-sky-700 dark:text-sky-300",
            }
          : {
              text: `Bajo tu objetivo (${targetRetention}%) · refuerza tarjetas difíciles`,
              cls: "text-amber-700 dark:text-amber-300",
            };

  const intervalBuckets = stats.intervalDistribution ?? [];
  const totalIntervalCards = intervalBuckets.reduce((acc, b) => acc + b.count, 0);
  const maxIntervalBucket = Math.max(
    1,
    ...intervalBuckets.map((b) => b.count)
  );
  const posBreakdown = stats.posBreakdown ?? [];

  return (
    <div className="space-y-6 animate-reveal">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2.5">
            <BarChart3 className="h-6 w-6 text-amber-600 dark:text-amber-400" />
            Estadísticas
          </h1>
          <p className="text-sm text-[var(--text-muted)]">
            Progreso sobre {stats.totalEntries} palabras y {stats.totalSenses}{" "}
            oraciones activas
            {stats.suspendedCount ? ` · ${stats.suspendedCount} archivadas` : ""}
          </p>
        </div>

        <span className="inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <Clock className="h-3.5 w-3.5" />
          Ritmo medio:{" "}
          <strong className="text-[var(--text)]">
            {formatDurationShort(stats.avgDurationMsOverall)}
          </strong>
          /tarjeta
        </span>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3.5 tabular-nums">
        <div className="card-elevated rounded-2xl p-4 sm:p-5 space-y-1">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Repasos hoy</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <p className="text-2xl font-bold tracking-tight">{stats.reviewedToday}</p>
          <p className="text-[11px] text-[var(--text-muted)]">
            {stats.studyMsToday > 0
              ? `${formatDurationShort(stats.studyMsToday)} hoy (${formatDurationShort(stats.avgDurationMsToday)}/u)`
              : `${stats.reviewedLast7Days} en los últimos 7 días`}
          </p>
        </div>

        <div className="card-elevated rounded-2xl p-4 sm:p-5 space-y-1">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Racha actual</span>
            <Flame className="h-4 w-4 text-amber-500" />
          </div>
          <p className="text-2xl font-bold tracking-tight">{stats.streakDays} d</p>
          <p className="text-[11px] text-[var(--text-muted)]">
            Máx: {stats.longestStreakDays} d · {stats.totalReviews} repasos
          </p>
        </div>

        <div className="card-elevated rounded-2xl p-4 sm:p-5 space-y-1">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Retención real</span>
            <Target className="h-4 w-4 text-sky-600 dark:text-sky-400" />
          </div>
          <div className="flex items-baseline gap-2">
            <p className="text-2xl font-bold tracking-tight">
              {effectiveRetention !== null ? `${effectiveRetention}%` : "—"}
            </p>
            <span className="text-[11px] font-medium text-[var(--text-muted)]">
              meta {targetRetention}%
            </span>
          </div>
          <p className={`text-[11px] leading-snug ${retentionStatus.cls}`}>
            {retentionStatus.text}
          </p>
          {stats.trueRetentionRate !== null &&
            stats.learningRetentionRate !== null && (
              <p className="text-[10px] text-[var(--text-muted)]">
                Aprendizaje: {stats.learningRetentionRate}% · Global:{" "}
                {stats.retentionRate}%
              </p>
            )}
        </div>

        <div className="card-elevated rounded-2xl p-4 sm:p-5 space-y-1">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
            <span>Pendientes hoy</span>
            <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
          </div>
          <p className="text-2xl font-bold tracking-tight">{stats.dueNow}</p>
          <p className="text-[11px] text-[var(--text-muted)]">
            {stats.mastery.newCount} nuevas · Próx. 7d:{" "}
            {stats.forecast.dueNext7Days}
          </p>
        </div>
      </div>

      <div className="card-elevated rounded-2xl p-5 space-y-4">
        <h2 className="text-sm font-semibold">Dominio por oración</h2>
        <div className="h-3.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)] flex">
          {stats.mastery.matureCount > 0 && (
            <div
              style={{ width: `${pctMature}%` }}
              className="bg-emerald-500 min-w-[4px] transition-all duration-500"
              title={`Dominadas: ${stats.mastery.matureCount} (${Math.round(pctMature)}%)`}
            />
          )}
          {stats.mastery.youngCount > 0 && (
            <div
              style={{ width: `${pctYoung}%` }}
              className="bg-teal-400 min-w-[4px] transition-all duration-500"
              title={`Jóvenes: ${stats.mastery.youngCount} (${Math.round(pctYoung)}%)`}
            />
          )}
          {stats.mastery.learningCount > 0 && (
            <div
              style={{ width: `${pctLearn}%` }}
              className="bg-amber-400 min-w-[4px] transition-all duration-500"
              title={`Aprendiendo: ${stats.mastery.learningCount} (${Math.round(pctLearn)}%)`}
            />
          )}
          {stats.mastery.newCount > 0 && (
            <div
              style={{ width: `${pctNew}%` }}
              className="bg-sky-500/35 min-w-[4px] transition-all duration-500"
              title={`Nuevas: ${stats.mastery.newCount} (${Math.round(pctNew)}%)`}
            />
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500" />
            <span>
              Dominadas (≥21d): <strong>{stats.mastery.matureCount}</strong>{" "}
              <span className="text-[var(--text-muted)]">({Math.round(pctMature)}%)</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-teal-400" />
            <span>
              Jóvenes (&lt;21d): <strong>{stats.mastery.youngCount}</strong>{" "}
              <span className="text-[var(--text-muted)]">({Math.round(pctYoung)}%)</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-amber-400" />
            <span>
              Aprendiendo: <strong>{stats.mastery.learningCount}</strong>{" "}
              <span className="text-[var(--text-muted)]">({Math.round(pctLearn)}%)</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-sky-500/50" />
            <span>
              Nuevas: <strong>{stats.mastery.newCount}</strong>{" "}
              <span className="text-[var(--text-muted)]">({Math.round(pctNew)}%)</span>
            </span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card-elevated rounded-2xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 min-h-[20px]">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Calendar className="h-4 w-4 text-sky-600 dark:text-sky-400" />
              Pronóstico de carga (14 días)
            </h2>
            <span className="text-[11px] text-[var(--text-muted)]">
              {activeForecast ? (
                <>
                  <strong className="text-[var(--text)]">
                    {formatShortDay(activeForecast.date)}:
                  </strong>{" "}
                  {activeForecast.count} vencen
                </>
              ) : (
                <>
                  7d: <strong>{stats.forecast.dueNext7Days}</strong> · 30d:{" "}
                  <strong>{stats.forecast.dueNext30Days}</strong>
                </>
              )}
            </span>
          </div>
          <div
            className="grid grid-cols-[repeat(14,minmax(0,1fr))] gap-1.5 pt-2"
            onMouseLeave={() => setActiveForecast(null)}
          >
            {stats.forecast.daily14d.map((day, idx) => {
              const barPct =
                day.count > 0
                  ? Math.max(8, Math.round((day.count / maxForecast) * 100))
                  : 5;
              const isSelected = activeForecast?.date === day.date;
              return (
                <button
                  key={day.date}
                  type="button"
                  onMouseEnter={() => setActiveForecast(day)}
                  onFocus={() => setActiveForecast(day)}
                  onClick={() => setActiveForecast(day)}
                  title={`${formatShortDay(day.date)}: ${day.count} tarjeta(s) vencen`}
                  className="group flex flex-col items-center gap-1 focus:outline-none"
                >
                  <span className="h-3.5 text-[9px] font-mono leading-none text-[var(--text-muted)]">
                    {day.count > 0 ? day.count : ""}
                  </span>
                  <div className="w-full h-20 flex items-end rounded-t-md bg-[var(--surface-muted)]/35 overflow-hidden">
                    <div
                      className={`w-full rounded-t-md transition-all duration-300 ${
                        day.count > 0
                          ? isSelected
                            ? "bg-sky-500 dark:bg-sky-300"
                            : "bg-sky-500/75 dark:bg-sky-400/75 group-hover:bg-sky-500"
                          : "bg-[var(--surface-muted)]"
                      }`}
                      style={{ height: `${barPct}%` }}
                    />
                  </div>
                  <span className="h-3 text-[9px] leading-none text-[var(--text-muted)]">
                    {idx === 0
                      ? "Mañ"
                      : idx === 4 || idx === 9 || idx === 13
                        ? `+${idx + 1}`
                        : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="card-elevated rounded-2xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 min-h-[20px]">
            <h2 className="text-sm font-semibold">
              Nuevas vs. repasos (14 días)
            </h2>
            {activeActivity ? (
              <span className="text-[11px] text-[var(--text-muted)]">
                <strong className="text-[var(--text)]">
                  {formatShortDay(activeActivity.date)}:
                </strong>{" "}
                {activeActivity.reviewCount} rep. · {activeActivity.newCount} nuev.
              </span>
            ) : (
              <div className="flex items-center gap-3 text-[11px] text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-emerald-500" />
                  Repasos
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-amber-400" />
                  Nuevas
                </span>
              </div>
            )}
          </div>
          <div
            className="grid grid-cols-[repeat(14,minmax(0,1fr))] gap-1.5 pt-2"
            onMouseLeave={() => setActiveActivity(null)}
          >
            {stats.dailyBreakdown14d.map((day, idx) => {
              const totalHeightPct =
                day.count > 0
                  ? Math.max(8, Math.round((day.count / maxDailyActivity) * 100))
                  : 0;
              const newSharePct =
                day.count > 0 ? (day.newCount / day.count) * 100 : 0;
              const revSharePct =
                day.count > 0 ? (day.reviewCount / day.count) * 100 : 0;
              const isSelected = activeActivity?.date === day.date;
              return (
                <button
                  key={day.date}
                  type="button"
                  onMouseEnter={() => setActiveActivity(day)}
                  onFocus={() => setActiveActivity(day)}
                  onClick={() => setActiveActivity(day)}
                  title={`${formatShortDay(day.date)}: ${day.reviewCount} repaso(s), ${day.newCount} nueva(s)`}
                  className="group flex flex-col items-center gap-1 focus:outline-none"
                >
                  <span className="h-3.5 text-[9px] font-mono leading-none text-[var(--text-muted)]">
                    {day.count > 0 ? day.count : ""}
                  </span>
                  <div className="w-full h-20 flex items-end rounded-t-md overflow-hidden bg-[var(--surface-muted)]/45">
                    {day.count > 0 && (
                      <div
                        className={`w-full flex flex-col justify-end rounded-t-md overflow-hidden transition-all duration-300 ${
                          isSelected ? "brightness-110" : "group-hover:brightness-110"
                        }`}
                        style={{ height: `${totalHeightPct}%` }}
                      >
                        {day.newCount > 0 && (
                          <div
                            className="w-full bg-amber-400 min-h-[2px]"
                            style={{ height: `${newSharePct}%` }}
                          />
                        )}
                        {day.reviewCount > 0 && (
                          <div
                            className="w-full bg-emerald-500 min-h-[2px]"
                            style={{ height: `${revSharePct}%` }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                  <span className="h-3 text-[9px] leading-none text-[var(--text-muted)]">
                    {idx === 13
                      ? "Hoy"
                      : idx === 0 || idx === 4 || idx === 9
                        ? day.date.slice(8, 10)
                        : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Distribución de intervalos + Retención por categoría (POS) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 tabular-nums">
        <div className="card-elevated rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Layers className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              Distribución de intervalos
            </h2>
            <span className="text-[11px] text-[var(--text-muted)]">
              {totalIntervalCards} iniciadas
            </span>
          </div>
          {totalIntervalCards === 0 ? (
            <p className="text-xs text-[var(--text-muted)] py-3">
              Aún no hay tarjetas iniciadas con intervalo programado.
            </p>
          ) : (
            <div className="space-y-2.5 pt-1">
              {intervalBuckets.map((b) => {
                const widthPct =
                  b.count > 0
                    ? Math.max(4, Math.round((b.count / maxIntervalBucket) * 100))
                    : 0;
                const sharePct = Math.round((b.count / totalIntervalCards) * 100);
                return (
                  <div key={b.bucket} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-mono font-medium text-[var(--text)]">
                        {b.bucket}
                      </span>
                      <span className="text-[var(--text-muted)]">
                        <strong className="text-[var(--text)]">{b.count}</strong>{" "}
                        ({sharePct}%)
                      </span>
                    </div>
                    <div className="h-2 w-full rounded-full bg-[var(--surface-muted)] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-emerald-500/80 transition-all duration-500"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card-elevated rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Tag className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              Retención por categoría (POS)
            </h2>
            <span className="text-[11px] text-[var(--text-muted)]">
              Meta {targetRetention}%
            </span>
          </div>
          {posBreakdown.length === 0 ? (
            <p className="text-xs text-[var(--text-muted)] py-3">
              Cuando registres repasos verás aquí tu retención por tipo de palabra.
            </p>
          ) : (
            <div className="space-y-2.5 pt-1 max-h-56 overflow-y-auto pr-1">
              {posBreakdown.map((item) => {
                const barCls =
                  item.retentionRate >= targetRetention - 3
                    ? "bg-emerald-500"
                    : item.retentionRate >= 75
                      ? "bg-amber-400"
                      : "bg-rose-500";
                return (
                  <div key={item.pos} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <Link
                        href={`/review?pos=${encodeURIComponent(item.pos)}`}
                        className="font-medium text-[var(--text)] hover:text-amber-600 dark:hover:text-amber-400 transition-colors truncate"
                        title={`Estudiar tarjetas de categoría ${item.pos}`}
                      >
                        {item.pos}
                      </Link>
                      <span className="text-[var(--text-muted)] shrink-0">
                        <strong className="text-[var(--text)]">
                          {item.retentionRate}%
                        </strong>{" "}
                        · {item.totalReviews} rep.
                      </span>
                    </div>
                    <div className="h-2 w-full rounded-full bg-[var(--surface-muted)] overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${barCls}`}
                        style={{ width: `${Math.max(4, item.retentionRate)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="card-elevated rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            Calendario de actividad (13 semanas)
          </h2>
          <span className="text-xs text-[var(--text-muted)]">
            {stats.ratingBreakdown.good + stats.ratingBreakdown.easy} buenas ·{" "}
            {stats.ratingBreakdown.hard} difíciles ·{" "}
            {stats.ratingBreakdown.again} olvidos
          </span>
        </div>

        <div className="overflow-x-auto pb-1">
          <div className="inline-flex gap-2.5 min-w-[320px]">
            <div className="flex flex-col gap-1.5 pt-5 text-[10px] font-mono text-[var(--text-muted)]">
              {WEEKDAY_LABELS.map((lbl, idx) => (
                <span key={lbl} className="h-4 sm:h-[18px] leading-4 text-right pr-1">
                  {idx % 2 === 0 ? lbl : ""}
                </span>
              ))}
            </div>

            <div className="grid grid-cols-[repeat(13,minmax(0,1fr))] gap-1.5">
              {calendarWeeks.map((week, wIdx) => (
                <div key={wIdx} className="flex flex-col gap-1.5">
                  <div className="relative h-3.5 w-4 sm:w-[18px]">
                    {week.monthLabel && (
                      <span className="absolute left-0 top-0 whitespace-nowrap text-[10px] font-medium text-[var(--text-muted)] leading-none">
                        {week.monthLabel}
                      </span>
                    )}
                  </div>
                  {week.days.map((day, dIdx) =>
                    day ? (
                      <button
                        key={day.date}
                        type="button"
                        onMouseEnter={() => setActiveHeatDay(day)}
                        onFocus={() => setActiveHeatDay(day)}
                        onClick={() => setActiveHeatDay(day)}
                        aria-label={`${formatShortDay(day.date)}: ${day.count} repasos`}
                        title={`${formatShortDay(day.date)}: ${day.count} repaso(s) (${day.newCount} nuevas, ${day.reviewCount} repasos)`}
                        className={`h-4 w-4 sm:h-[18px] sm:w-[18px] rounded-[4px] transition-transform hover:scale-110 ${heatColor(
                          day.count
                        )} ${
                          activeHeatDay?.date === day.date
                            ? "ring-2 ring-amber-500/80 ring-offset-1 ring-offset-[var(--surface)]"
                            : ""
                        }`}
                      />
                    ) : (
                      <div
                        key={`empty-${wIdx}-${dIdx}`}
                        className="h-4 w-4 sm:h-[18px] sm:w-[18px] rounded-[4px] opacity-0"
                      />
                    )
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
          <span>
            {activeHeatDay ? (
              <>
                <strong className="text-[var(--text)]">
                  {formatShortDay(activeHeatDay.date)}:
                </strong>{" "}
                {activeHeatDay.count} {activeHeatDay.count === 1 ? "repaso" : "repasos"}
                {activeHeatDay.count > 0
                  ? ` (${activeHeatDay.newCount} nuevas · ${activeHeatDay.reviewCount} repasos)`
                  : ""}
              </>
            ) : (
              "Toca o pasa el cursor sobre un día para ver el detalle"
            )}
          </span>
          <div className="flex items-center gap-1.5 text-[10px]">
            <span>Menos</span>
            {[0, 3, 10, 22, 35].map((sample) => (
              <span
                key={sample}
                className={`h-3 w-3 rounded-[3px] ${heatColor(sample)}`}
              />
            ))}
            <span>Más</span>
          </div>
        </div>
      </div>

      <div className="card-elevated rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            Oraciones que más se te resisten
          </h2>
          {stats.leeches.length > 0 && (
            <Link
              href="/review?mastery=leeches"
              className="text-xs font-semibold text-amber-700 dark:text-amber-300 hover:underline"
            >
              Reforzar todas →
            </Link>
          )}
        </div>
        {stats.leeches.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            Todavía no hay palabras con olvidos registrados. Cuando empieces a
            repasar aparecerán aquí para reforzarlas.
          </p>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {stats.leeches.map((item) => (
              <div
                key={item.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-sm text-amber-700 dark:text-amber-300">
                      {item.term}
                    </span>
                    {item.pronunciationEs && (
                      <span className="text-[11px] font-mono text-[var(--text-muted)]">
                        /{item.pronunciationEs}/
                      </span>
                    )}
                    <span className="text-xs text-[var(--text-muted)]">
                      ({item.meaningEs})
                    </span>
                  </div>
                  <p className="text-xs text-[var(--text-muted)]">
                    <RichText text={item.en} />
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-xs font-mono text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                    {item.lapses} fallo{item.lapses > 1 ? "s" : ""}
                  </span>
                  <Link
                    href={`/review?slug=${encodeURIComponent(item.entrySlug)}`}
                    className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-medium hover:border-amber-500/50 transition-colors"
                  >
                    Reforzar
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
