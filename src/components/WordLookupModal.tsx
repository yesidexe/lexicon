"use client";

import { useEffect, useRef, useState } from "react";
import {
  BookmarkPlus,
  Check,
  ExternalLink,
  Loader2,
  Volume2,
  X,
} from "lucide-react";
import { apiFetchJson } from "@/lib/api-client";
import {
  buildYouGlishUrl,
  playAudioUrlOnly,
  playHeadwordAudio,
  resolveTermAudioUrl,
  stopActiveAudio,
} from "@/lib/speech";
import { stripMarkdownBold } from "@/lib/text-tokens";
import { useDialogFocus } from "@/lib/use-dialog-focus";
import { ModalPortal } from "./ModalPortal";
import { RichText } from "./RichText";

interface DictionaryResult {
  word: string;
  localEntry: {
    slug: string;
    term: string;
    pronunciationEs: string;
    ipa: string;
    senses: { id: string; meaningEs: string; en: string; es: string }[];
  } | null;
  external: {
    phonetic: string | null;
    audioUrl: string | null;
    meanings: { partOfSpeech: string; definitions: string[] }[];
  } | null;
}

interface WordLookupModalProps {
  word: string | null;
  isPhrase?: boolean;
  contextSentence?: string;
  sourceSenseId?: string;
  onClose: () => void;
}

export function WordLookupModal({
  word,
  isPhrase = false,
  contextSentence,
  sourceSenseId,
  onClose,
}: WordLookupModalProps) {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<DictionaryResult | null>(null);
  const [editableContext, setEditableContext] = useState("");
  const [quickMeaning, setQuickMeaning] = useState("");
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "exists" | "error"
  >("idle");
  const [existingTerm, setExistingTerm] = useState<string | null>(null);
  const [saveStatusDetail, setSaveStatusDetail] = useState<string | null>(null);
  const [localAudioUrl, setLocalAudioUrl] = useState<string | null>(null);
  const [audioFailed, setAudioFailed] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocus(dialogRef, Boolean(word));

  const phraseMode = Boolean(isPhrase || (word && /\s/.test(word.trim())));

  useEffect(() => {
    if (!word) return;
    let cancelled = false;
    setEditableContext(contextSentence ? stripMarkdownBold(contextSentence) : "");
    setQuickMeaning("");
    setData(null);
    setSaveState("idle");
    setExistingTerm(null);
    setSaveStatusDetail(null);
    setLocalAudioUrl(null);
    setAudioFailed(false);

    if (phraseMode) {
      setLoading(false);
      return;
    }

    setLoading(true);
    apiFetchJson<DictionaryResult>(
      `/api/dictionary?word=${encodeURIComponent(word)}`
    )
      .then(async (json) => {
        if (cancelled) return;
        setData(json);
        if (json.localEntry?.slug) {
          const resolvedUrl = await resolveTermAudioUrl(json.localEntry.slug);
          if (!cancelled) setLocalAudioUrl(resolvedUrl);
        }
      })
      .catch(() => {
        if (!cancelled) setData({ word, localEntry: null, external: null });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [contextSentence, phraseMode, word]);

  useEffect(() => {
    if (!word) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        stopActiveAudio();
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [word, onClose]);

  if (!word) return null;

  const playableAudioUrl = localAudioUrl ?? data?.external?.audioUrl;

  async function handlePlayWord() {
    if (!word) return;
    if (localAudioUrl) {
      const res = await playAudioUrlOnly(localAudioUrl);
      if (res.source !== "none") return;
    }
    if (data?.external?.audioUrl) {
      const extRes = await playAudioUrlOnly(data.external.audioUrl);
      if (extRes.source !== "none") return;
    }
    const fallbackRes = await playHeadwordAudio(
      data?.localEntry?.term ?? word,
      data?.localEntry?.slug
    );
    if (fallbackRes.source !== "none") return;
    setAudioFailed(true);
  }

  async function handleSaveToInbox(force = false) {
    if (!word) return;
    setSaveState("saving");
    const firstDef = data?.external?.meanings?.[0]?.definitions?.[0] ?? "";
    const effectiveMeaning = quickMeaning.trim() || firstDef;
    try {
      const res = await fetch("/api/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          word,
          contextSentence: editableContext.trim() || undefined,
          sourceSenseId,
          quickMeaning: effectiveMeaning || undefined,
          force,
        }),
      });
      const json = await res.json();
      if (json.status === "already_in_deck") {
        setExistingTerm(json.existingTerm ?? null);
        setSaveStatusDetail(json.statusDetail ?? null);
        setSaveState("exists");
      } else if (res.ok) {
        setSaveState("saved");
      } else {
        setSaveState("error");
      }
    } catch {
      setSaveState("error");
    }
  }

  const alreadyCoveredLocally = Boolean(data?.localEntry) || saveState === "exists";
  const matchedName = data?.localEntry?.term ?? existingTerm;

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4"
        onClick={() => {
          stopActiveAudio();
          onClose();
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={phraseMode ? `Guardar frase ${word}` : `Consultar palabra ${word}`}
          className="card-elevated animate-reveal w-full max-w-lg max-h-[88dvh] overflow-y-auto rounded-2xl p-5 sm:p-6 space-y-4"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1.5 min-w-0">
              {phraseMode && (
                <span className="inline-block rounded-md bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                  Captura de frase / expresión
                </span>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xl font-bold tracking-tight break-words">
                  {word}
                </h3>
                {!phraseMode && (playableAudioUrl || data?.localEntry) && !audioFailed && (
                  <button
                    type="button"
                    onClick={handlePlayWord}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-sky-50 text-sky-700 hover:bg-sky-100 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25 transition-colors"
                    title="Escuchar pronunciación real"
                  >
                    <Volume2 className="h-4 w-4" />
                  </button>
                )}
                <a
                  href={buildYouGlishUrl(word)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--surface-muted)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
                  title="Escuchar en videos reales (YouGlish)"
                >
                  YouGlish
                  <ExternalLink className="h-3 w-3" />
                </a>
              </div>
              {(data?.localEntry?.pronunciationEs ||
                data?.external?.phonetic ||
                data?.localEntry?.ipa) && (
                <p className="text-xs font-mono text-[var(--text-muted)]">
                  {data?.localEntry?.pronunciationEs && (
                    <span className="text-amber-700 dark:text-amber-300 font-semibold mr-2">
                      {data.localEntry.pronunciationEs}
                    </span>
                  )}
                  {data?.localEntry?.ipa ?? data?.external?.phonetic}
                </p>
              )}
              {!phraseMode && !loading && (!playableAudioUrl || audioFailed) && (
                <p className="text-[11px] text-[var(--text-muted)]">
                  Sin audio directo para esta palabra; puedes escucharla en YouGlish.
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                stopActiveAudio();
                onClose();
              }}
              aria-label="Cerrar modal"
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-muted)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {loading && (
            <div className="flex items-center gap-2 py-4 text-sm text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-amber-500" />
              Consultando tu biblioteca y diccionario...
            </div>
          )}

          {!loading && data?.localEntry && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-500/25 bg-amber-50/70 dark:bg-amber-500/10 p-3.5 space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
                Ya está en tu biblioteca ({data.localEntry.term})
              </p>
              {data.localEntry.senses.map((s) => (
                <div key={s.id} className="text-sm space-y-0.5">
                  <p className="font-medium">{s.meaningEs}</p>
                  <p className="text-xs text-[var(--text-muted)]">
                    <RichText text={s.en} />
                  </p>
                </div>
              ))}
            </div>
          )}

          {!loading && data?.external && data.external.meanings.length > 0 && (
            <div className="space-y-3 max-h-48 overflow-y-auto pr-1">
              {data.external.meanings.map((m, idx) => (
                <div key={idx} className="text-sm">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-sky-700 dark:text-sky-300">
                    {m.partOfSpeech}
                  </span>
                  <ul className="mt-1 list-disc list-inside space-y-1 text-[var(--text-muted)] text-xs sm:text-sm">
                    {m.definitions.map((def, i) => (
                      <li key={i}>{def}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}

          {!phraseMode && !loading && !data?.localEntry && !data?.external && (
            <p className="text-sm text-[var(--text-muted)]">
              No se encontró definición externa ahora mismo. Puedes consultarla en
              YouGlish o guardarla en tu Inbox para procesarla luego.
            </p>
          )}

          {/* Editable context & optional quick note before sending to Inbox */}
          <div className="space-y-2.5 pt-1">
            <div className="space-y-1">
              <label className="block text-[11px] font-semibold text-[var(--text-muted)]">
                Contexto / oración (editable)
              </label>
              <input
                type="text"
                value={editableContext}
                onChange={(e) => setEditableContext(e.target.value)}
                placeholder="Oración o serie donde la viste..."
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-base sm:text-xs outline-none focus:border-amber-500"
              />
            </div>

            {phraseMode && (
              <div className="space-y-1">
                <label className="block text-[11px] font-semibold text-[var(--text-muted)]">
                  Significado rápido o nota (opcional)
                </label>
                <input
                  type="text"
                  value={quickMeaning}
                  onChange={(e) => setQuickMeaning(e.target.value)}
                  placeholder="Ej. justo después, mantener bajo control..."
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-base sm:text-xs outline-none focus:border-amber-500"
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-3 border-t border-[var(--border)]">
            {saveState === "saved" ? (
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-emerald-700 dark:text-emerald-300">
                <Check className="h-4 w-4" />
                Guardada en tu Inbox
              </span>
            ) : alreadyCoveredLocally ? (
              <div className="flex flex-wrap items-center justify-between gap-2 w-full">
                <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
                  {saveStatusDetail ??
                    `Ya cubierta en «${matchedName ?? word}»`}
                </span>
                <button
                  type="button"
                  onClick={() => handleSaveToInbox(true)}
                  disabled={saveState === "saving"}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 transition-colors disabled:opacity-50"
                >
                  <BookmarkPlus className="h-3.5 w-3.5" />
                  Guardar igual (uso nuevo)
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => handleSaveToInbox(false)}
                  disabled={saveState === "saving"}
                  className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-3.5 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all disabled:opacity-45"
                >
                  <BookmarkPlus className="h-4 w-4" />
                  {saveState === "saving"
                    ? "Guardando..."
                    : phraseMode
                      ? "Guardar frase al Inbox"
                      : "Mandar al Inbox"}
                </button>
                {saveState === "error" && (
                  <span className="text-xs font-medium text-rose-600 dark:text-rose-400">
                    No se pudo guardar; reintenta.
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
