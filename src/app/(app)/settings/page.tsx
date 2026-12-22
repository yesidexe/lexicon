"use client";

import { useEffect, useState } from "react";
import {
  Check,
  Database,
  Download,
  FileSpreadsheet,
  Loader2,
  MousePointerClick,
  Save,
  SlidersHorizontal,
  Volume2,
} from "lucide-react";
import { SettingsPageSkeleton } from "@/components/ui/Skeleton";
import { apiFetchJson } from "@/lib/api-client";
import { getAudioCoverageCounts } from "@/lib/speech";
import {
  DEFAULT_STUDY_SETTINGS,
  STEP_PRESETS,
  type RatingButtonsMode,
  type SessionMode,
  type StepPresetId,
  type StudySettings,
} from "@/lib/study-settings";

export default function SettingsPage() {
  const [settings, setSettings] = useState<StudySettings>(DEFAULT_STUDY_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [audioProgress, setAudioProgress] = useState<{
    termsWithAudio: number;
    totalTerms: number;
    sensesWithAudio: number;
    totalSenses: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    Promise.all([
      apiFetchJson<StudySettings>("/api/settings"),
      getAudioCoverageCounts(),
      apiFetchJson<{ totalEntries?: number; totalSenses?: number }>(
        "/api/library?countsOnly=1"
      ).catch(() => null),
    ])
      .then(([data, audioCounts, libTotals]) => {
        if (cancelled) return;
        setSettings(data);
        if (audioCounts && libTotals?.totalEntries && libTotals?.totalSenses) {
          setAudioProgress({
            termsWithAudio: audioCounts.termsWithAudio,
            totalTerms: libTotals.totalEntries,
            sensesWithAudio: audioCounts.sensesWithAudio,
            totalSenses: libTotals.totalSenses,
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "No se pudo cargar tu configuración."
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSave() {
    setSaving(true);
    setSavedBanner(false);
    setError(null);
    try {
      const saved = await apiFetchJson<StudySettings>("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
      });
      setSettings(saved);
      setSavedBanner(true);
      window.dispatchEvent(new CustomEvent("lexicon-settings-updated"));
      setTimeout(() => setSavedBanner(false), 3000);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "No se pudo guardar la configuración."
      );
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <SettingsPageSkeleton />;
  }

  const audioDone = audioProgress
    ? audioProgress.termsWithAudio + audioProgress.sensesWithAudio
    : 0;
  const audioTotal = audioProgress
    ? Math.max(1, audioProgress.totalTerms + audioProgress.totalSenses)
    : 1;
  const audioPct = audioProgress
    ? Math.min(100, Math.round((audioDone / audioTotal) * 100))
    : 0;

  return (
    <div className="mx-auto max-w-3xl space-y-6 animate-reveal">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2.5">
            <SlidersHorizontal className="h-6 w-6 text-amber-600 dark:text-amber-400" />
            Configuración
          </h1>
          <p className="text-sm text-[var(--text-muted)]">
            Ajusta tu sesión variada, algoritmo FSRS, captura experimental y respaldos.
          </p>
        </div>

        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all disabled:opacity-50"
        >
          {saving ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : savedBanner ? (
            <Check className="h-4 w-4" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          {saving
            ? "Guardando..."
            : savedBanner
              ? "Guardado"
              : "Guardar cambios"}
        </button>
      </div>

      {error && (
        <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}

      {/* 1. Sesión y repetición */}
      <section className="card-elevated rounded-2xl p-5 sm:p-6 space-y-4">
        <div>
          <h2 className="text-sm font-bold tracking-tight">
            Sesión y repetición
          </h2>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">
            Define cómo reaparecen las tarjetas difíciles durante una sesión.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {(
            [
              {
                id: "varied" as SessionMode,
                title: "Sesión variada (recomendado)",
                desc: "Solo repite «Otra vez» hoy; «Difícil» y «Bien» salen hasta la próxima sesión (4 h+).",
              },
              {
                id: "standard" as SessionMode,
                title: "Estándar Anki",
                desc: "Repite tarjetas en aprendizaje dentro de la misma sesión al cumplir sus minutos.",
              },
            ] as const
          ).map((m) => {
            const active = settings.sessionMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() =>
                  setSettings((s) => ({ ...s, sessionMode: m.id }))
                }
                className={`text-left rounded-xl border p-3.5 transition-all ${
                  active
                    ? "border-amber-500 bg-amber-500/10"
                    : "border-[var(--border)] bg-[var(--surface-muted)]/50 hover:border-amber-500/40"
                }`}
              >
                <p className="text-xs font-semibold">{m.title}</p>
                <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">
                  {m.desc}
                </p>
              </button>
            );
          })}
        </div>

        {settings.sessionMode === "varied" && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface-muted)]/40 p-3.5">
            <div className="space-y-1">
              <label className="block text-xs font-semibold">
                Máx. &ldquo;Otra vez&rdquo;
              </label>
              <select
                value={settings.maxAgainPerSession}
                onChange={(e) =>
                  setSettings((s) => ({
                    ...s,
                    maxAgainPerSession: Number(e.target.value) as 2 | 3,
                  }))
                }
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base sm:text-xs outline-none focus:border-amber-500"
              >
                <option value={2}>2 veces (recomendado)</option>
                <option value={3}>3 veces</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-semibold">
                Separación mínima
              </label>
              <select
                value={settings.againGapCards}
                onChange={(e) =>
                  setSettings((s) => ({
                    ...s,
                    againGapCards: Number(e.target.value),
                  }))
                }
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base sm:text-xs outline-none focus:border-amber-500"
              >
                <option value={3}>3 tarjetas</option>
                <option value={4}>4 tarjetas</option>
                <option value={5}>5 tarjetas</option>
                <option value={6}>6 tarjetas</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-semibold">
                Espera Difícil / Bien
              </label>
              <select
                value={settings.learningCooldownMinutes}
                onChange={(e) =>
                  setSettings((s) => ({
                    ...s,
                    learningCooldownMinutes: Number(e.target.value),
                  }))
                }
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base sm:text-xs outline-none focus:border-amber-500"
              >
                <option value={120}>2 horas</option>
                <option value={240}>4 horas</option>
                <option value={480}>8 horas</option>
                <option value={1440}>24 horas</option>
              </select>
            </div>
          </div>
        )}

        <div className="space-y-2 pt-2 border-t border-[var(--border)]">
          <div>
            <p className="text-xs font-semibold">Botones de calificación</p>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              Reduce la fatiga de decisión eligiendo el clásico FSRS de 4 niveles o el modo simplificado de 2 botones.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {(
              [
                {
                  id: 4 as RatingButtonsMode,
                  title: "4 botones (estándar FSRS)",
                  desc: "Otra vez (1) · Difícil (2) · Bien (3) · Fácil (4).",
                },
                {
                  id: 2 as RatingButtonsMode,
                  title: "2 botones simplificado",
                  desc: "Solo «Otra vez» (1 / ←) y «Bien» (2 / → / Enter). Menos fricción mental.",
                },
              ] as const
            ).map((opt) => {
              const active = settings.ratingButtons === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    setSettings((s) => ({ ...s, ratingButtons: opt.id }))
                  }
                  className={`text-left rounded-xl border p-3.5 transition-all ${
                    active
                      ? "border-amber-500 bg-amber-500/10"
                      : "border-[var(--border)] bg-[var(--surface-muted)]/50 hover:border-amber-500/40"
                  }`}
                >
                  <p className="text-xs font-semibold">{opt.title}</p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">
                    {opt.desc}
                  </p>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* 2. Algoritmo FSRS */}
      <section className="card-elevated rounded-2xl p-5 sm:p-6 space-y-4">
        <div>
          <h2 className="text-sm font-bold tracking-tight">
            Algoritmo FSRS e intervalos
          </h2>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">
            El fuzz aleatorio está desactivado para que los botones muestren fechas exactas.
          </p>
        </div>

        <div className="space-y-2">
          <label className="block text-xs font-semibold">
            Pasos de aprendizaje inicial
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {(Object.keys(STEP_PRESETS) as StepPresetId[]).map((id) => {
              const preset = STEP_PRESETS[id];
              const active = settings.stepPreset === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() =>
                    setSettings((s) => ({ ...s, stepPreset: id }))
                  }
                  className={`text-left rounded-xl border p-3.5 transition-all ${
                    active
                      ? "border-amber-500 bg-amber-500/10"
                      : "border-[var(--border)] bg-[var(--surface-muted)]/50 hover:border-amber-500/40"
                  }`}
                >
                  <p className="text-xs font-semibold">{preset.label}</p>
                  <p className="text-[11px] text-[var(--text-muted)] mt-1 leading-relaxed">
                    {preset.description}
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold">
              Retención objetivo (FSRS)
            </label>
            <select
              value={settings.requestRetention}
              onChange={(e) =>
                setSettings((s) => ({
                  ...s,
                  requestRetention: Number(e.target.value),
                }))
              }
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2.5 text-base sm:text-sm outline-none focus:border-amber-500"
            >
              <option value={0.8}>80% · Ligero</option>
              <option value={0.85}>85% · Más relajado</option>
              <option value={0.9}>90% · Estándar Anki</option>
              <option value={0.93}>93% · Intensivo</option>
              <option value={0.95}>95% · Muy exigente</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold">
              Tarjetas nuevas por día
            </label>
            <select
              value={settings.dailyNewLimit}
              onChange={(e) =>
                setSettings((s) => ({
                  ...s,
                  dailyNewLimit: Number(e.target.value),
                }))
              }
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2.5 text-base sm:text-sm outline-none focus:border-amber-500"
            >
              <option value={5}>5 por día</option>
              <option value={10}>10 por día</option>
              <option value={15}>15 por día</option>
              <option value={20}>20 por día (recomendado)</option>
              <option value={30}>30 por día</option>
              <option value={50}>50 por día</option>
            </select>
          </div>
        </div>
      </section>

      {/* 3. Captura e interfaz */}
      <section className="card-elevated rounded-2xl p-5 sm:p-6 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-sm font-bold tracking-tight flex items-center gap-2">
              <MousePointerClick className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              Captura de frases con mouse (beta)
            </h2>
            <p className="text-xs text-[var(--text-muted)] leading-relaxed">
              Activa la sugerencia flotante <strong>«Guardar frase»</strong> al arrastrar texto con el mouse en escritorio (en móvil táctil permanece desactivada; el toque en palabras sueltas sigue funcionando igual).
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={settings.enablePhraseSelection}
            onClick={() =>
              setSettings((s) => ({
                ...s,
                enablePhraseSelection: !s.enablePhraseSelection,
              }))
            }
            className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
              settings.enablePhraseSelection
                ? "border-amber-500 bg-amber-500"
                : "border-[var(--border)] bg-[var(--surface-muted)]"
            }`}
          >
            <span
              className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                settings.enablePhraseSelection ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>
      </section>

      {/* 4. Audios y respaldo */}
      <section className="card-elevated rounded-2xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold tracking-tight flex items-center gap-2">
            <Database className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            Audios MP3 y respaldo de progreso
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href="/api/backup"
              download
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-xs font-semibold hover:border-amber-500/50 transition-colors"
            >
              <Download className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              Descargar Backup JSON
            </a>
            <a
              href="/api/stats/export"
              download
              title="Exportar historial de repasos en formato FSRS Optimizer"
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-xs font-semibold hover:border-emerald-500/50 transition-colors"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              Exportar CSV FSRS
            </a>
          </div>
        </div>

        {audioProgress && (
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/60 p-4 space-y-2 tabular-nums">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold flex items-center gap-1.5">
                <Volume2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                Cobertura de audios MP3 generados
              </span>
              <span className="font-mono text-xs font-semibold">
                {audioDone} / {audioTotal} ({audioPct}%)
              </span>
            </div>
            <div className="h-2.5 w-full rounded-full bg-[var(--border)] overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-sky-500 to-emerald-500 transition-all duration-500"
                style={{ width: `${audioPct}%` }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
              <span>
                Palabras: {audioProgress.termsWithAudio} / {audioProgress.totalTerms}
              </span>
              <span>
                Oraciones: {audioProgress.sensesWithAudio} / {audioProgress.totalSenses}
              </span>
            </div>
          </div>
        )}
      </section>

      <div className="flex items-center justify-end gap-3 pt-1">
        {savedBanner && (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
            <Check className="h-4 w-4" />
            Cambios guardados
          </span>
        )}
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all disabled:opacity-50"
        >
          <Save className="h-4 w-4" />
          {saving ? "Guardando..." : "Guardar cambios"}
        </button>
      </div>
    </div>
  );
}
