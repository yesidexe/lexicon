"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  AlertCircle,
  BookmarkPlus,
  Check,
  Clock,
  Copy,
  Inbox,
  Info,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  InboxMatchConfidence,
  InboxMatchKind,
} from "@/lib/inbox-matcher";
import { apiFetchJson } from "@/lib/api-client";

interface InboxItem {
  id: number;
  word: string;
  normalizedWord: string;
  contextSentence: string | null;
  quickMeaning: string | null;
  createdAt: string;
  matchKind: InboxMatchKind;
  confidence?: InboxMatchConfidence;
  statusLabel: string;
  statusDetail: string;
  isResolvedInDeck: boolean;
  inDeckSlug: string | null;
  inDeckTerm: string | null;
  secondaryMatches?: { slug: string; term: string }[];
}

type FilterMode = "all" | "pending" | "root" | "resolved";

const PAGE_SIZE = 25;

function escapeMarkdownInline(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").trim();
}

function statusBadgeClasses(kind: InboxMatchKind): string {
  if (kind === "in_deck_exact" || kind === "in_deck_usage") {
    return "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300";
  }
  if (kind === "in_deck_typo" || kind === "in_deck_split") {
    return "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300";
  }
  if (kind === "in_deck_root") {
    return "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300";
  }
  return "border-zinc-200 bg-zinc-100 text-zinc-700 dark:border-white/15 dark:bg-white/5 dark:text-zinc-300";
}

function StatusIcon({ kind }: { kind: InboxMatchKind }) {
  if (kind === "in_deck_typo" || kind === "in_deck_split") {
    return <Sparkles className="h-3 w-3" />;
  }
  if (kind === "in_deck_root") {
    return <AlertCircle className="h-3 w-3" />;
  }
  if (kind === "pending") {
    return <Clock className="h-3 w-3" />;
  }
  return <Check className="h-3 w-3" />;
}

export default function InboxPage() {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [word, setWord] = useState("");
  const [context, setContext] = useState("");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClearMode, setConfirmClearMode] = useState<
    "resolved" | "root" | null
  >(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [duplicateConflict, setDuplicateConflict] = useState<{
    word: string;
    context: string;
    existingTerm: string | null;
    existingSlug: string | null;
    detail: string;
  } | null>(null);
  const [includeDubiousInCopy, setIncludeDubiousInCopy] = useState(true);
  const [copiedCount, setCopiedCount] = useState<number | null>(null);
  const [fallbackMarkdown, setFallbackMarkdown] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  const wordInputRef = useRef<HTMLInputElement | null>(null);

  async function loadItems() {
    setLoading(true);
    try {
      const json = await apiFetchJson<{ items?: InboxItem[] }>("/api/inbox");
      setItems(json.items ?? []);
    } catch (err) {
      setFeedback(
        err instanceof Error ? err.message : "No se pudo cargar el Inbox."
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadItems();
  }, []);

  async function submitWord(
    rawWord: string,
    rawContext: string,
    force = false
  ) {
    const trimmedWord = rawWord.trim();
    if (!trimmedWord) return;
    setSubmitting(true);
    setFeedback(null);

    try {
      const res = await fetch("/api/inbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          word: trimmedWord,
          contextSentence: rawContext.trim() || undefined,
          force,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setFeedback(json.error ?? "No se pudo guardar en el Inbox.");
        return;
      }

      if (json.status === "already_in_deck") {
        setDuplicateConflict({
          word: trimmedWord,
          context: rawContext.trim(),
          existingTerm: json.existingTerm ?? null,
          existingSlug: json.existingSlug ?? null,
          detail:
            json.statusDetail ??
            `"${trimmedWord}" ya existe en tu biblioteca.`,
        });
      } else {
        setDuplicateConflict(null);
        setWord("");
        setContext("");
        setFeedback(
          json.status === "already_in_inbox"
            ? "Ya estaba en tu libreta (contexto conservado o actualizado)."
            : force
              ? "Guardada igual como nuevo uso por procesar."
              : "Guardada en tu libreta."
        );
        await loadItems();
        window.requestAnimationFrame(() => wordInputRef.current?.focus());
      }
    } catch {
      setFeedback("Error de red al guardar en la libreta.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    await submitWord(word, context, false);
  }

  async function removeItem(id: number) {
    await fetch(`/api/inbox?id=${id}`, { method: "DELETE" });
    setItems((prev) => prev.filter((i) => i.id !== id));
  }

  async function clearByFilter(mode: "resolved" | "root") {
    const ids = items
      .filter((i) =>
        mode === "resolved" ? i.isResolvedInDeck : i.matchKind === "in_deck_root"
      )
      .map((i) => i.id);
    if (ids.length === 0) return;
    setClearing(true);
    setConfirmClearMode(null);
    setFeedback(null);
    try {
      const res = await fetch(`/api/inbox?ids=${ids.join(",")}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setFeedback(
          mode === "resolved"
            ? `Se eliminaron ${ids.length} entradas que ya estaban en tu mazo.`
            : `Se eliminaron ${ids.length} entradas cuya palabra base ya existía.`
        );
        await loadItems();
      }
    } finally {
      setClearing(false);
    }
  }

  const copyCandidates = useMemo(
    () =>
      items.filter((i) => {
        if (!i.isResolvedInDeck) return true;
        return includeDubiousInCopy && i.confidence === "low";
      }),
    [includeDubiousInCopy, items]
  );

  async function copyAsMarkdown() {
    setFallbackMarkdown(null);
    if (copyCandidates.length === 0) {
      setFeedback("No hay entradas pendientes para copiar.");
      return;
    }

    const lines = copyCandidates.map((i) => {
      const safeWord = escapeMarkdownInline(i.word);
      const parts: string[] = [];
      if (i.contextSentence) {
        parts.push(escapeMarkdownInline(i.contextSentence));
      }
      if (i.quickMeaning) {
        parts.push(`Nota: ${escapeMarkdownInline(i.quickMeaning)}`);
      }
      return parts.length > 0
        ? `- ${safeWord} | ${parts.join(" · ")}`
        : `- ${safeWord}`;
    });
    const text = lines.join("\n");

    try {
      await navigator.clipboard.writeText(text);
      setCopiedCount(copyCandidates.length);
      setTimeout(() => setCopiedCount(null), 2200);
    } catch {
      setFallbackMarkdown(text);
      setFeedback(
        "El navegador bloqueó el portapapeles; puedes copiar el bloque manualmente abajo."
      );
    }
  }

  async function syncCatalog() {
    setSyncing(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/sync", { method: "POST" });
      const json = await res.json();
      setFeedback(
        `Catálogo sincronizado: ${json.entriesCount} palabras y ${json.sensesCount} oraciones.`
      );
      await loadItems();
    } finally {
      setSyncing(false);
    }
  }

  const resolvedCount = useMemo(
    () => items.filter((i) => i.isResolvedInDeck).length,
    [items]
  );
  const rootCount = useMemo(
    () => items.filter((i) => i.matchKind === "in_deck_root").length,
    [items]
  );
  const dubiousCount = useMemo(
    () =>
      items.filter((i) => i.isResolvedInDeck && i.confidence === "low").length,
    [items]
  );
  const purePendingCount = items.length - resolvedCount - rootCount;

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (filterMode === "resolved" && !item.isResolvedInDeck) return false;
      if (filterMode === "root" && item.matchKind !== "in_deck_root") return false;
      if (
        filterMode === "pending" &&
        (item.isResolvedInDeck || item.matchKind === "in_deck_root")
      ) {
        return false;
      }
      if (!q) return true;
      return (
        item.word.toLowerCase().includes(q) ||
        (item.contextSentence ?? "").toLowerCase().includes(q) ||
        (item.quickMeaning ?? "").toLowerCase().includes(q) ||
        item.statusDetail.toLowerCase().includes(q)
      );
    });
  }, [filterMode, items, searchQuery]);

  const visibleItems = filteredItems.slice(0, visibleLimit);
  const hasMore = visibleItems.length < filteredItems.length;

  return (
    <div className="space-y-6 animate-reveal">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2.5">
            <Inbox className="h-6 w-6 text-amber-600 dark:text-amber-400" />
            Inbox de Captura Rápida
          </h1>
          <p className="text-sm text-[var(--text-muted)]">
            Libreta en la nube para anotar palabras desde el celular o al repasar.
          </p>
        </div>

        <button
          type="button"
          onClick={syncCatalog}
          disabled={syncing}
          title="Recarga en Postgres/Neon el catálogo empaquetado en el último build (en Vercel no lee archivos locales de tu PC)"
          className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs font-medium hover:border-amber-500/50 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
          Recargar catálogo del build
        </button>
      </div>

      <div className="flex items-start gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface-muted)]/70 p-4 text-xs text-[var(--text-muted)] leading-relaxed">
        <Info className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
        <p>
          Usa <strong className="text-[var(--text)]">Copiar pendientes</strong>{" "}
          para exportar tus notas en Markdown e incorporarlas después al catálogo{" "}
          <code className="font-mono text-[var(--text)]">data/vocabulary.json</code>.
          El estado de cada entrada se cruza automáticamente contra tu mazo.
        </p>
      </div>

      {/* Add form */}
      <form
        onSubmit={handleAdd}
        className="card-elevated rounded-2xl p-4 sm:p-5 space-y-3"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <input
            ref={wordInputRef}
            autoFocus
            type="text"
            maxLength={120}
            value={word}
            onChange={(e) => {
              setWord(e.target.value);
              if (duplicateConflict) setDuplicateConflict(null);
            }}
            placeholder="Palabra o frase (ej. steer clear of)"
            required
            className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3.5 py-2.5 text-base sm:text-sm outline-none focus:border-amber-500"
          />
          <input
            type="text"
            maxLength={600}
            value={context}
            onChange={(e) => setContext(e.target.value)}
            placeholder="Contexto / serie / frase donde salió (opcional)"
            className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3.5 py-2.5 text-base sm:text-sm outline-none focus:border-amber-500"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            Guardar en Inbox
          </button>

          {feedback && (
            <p className="text-xs font-medium text-amber-700 dark:text-amber-300">
              {feedback}
            </p>
          )}
        </div>

        {duplicateConflict && (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="space-y-0.5 min-w-0">
              <p className="font-semibold text-[var(--text)]">
                {duplicateConflict.detail}
              </p>
              {duplicateConflict.existingSlug && duplicateConflict.existingTerm && (
                <Link
                  href={`/review?slug=${encodeURIComponent(duplicateConflict.existingSlug)}`}
                  className="inline-block text-[11px] font-medium text-amber-700 dark:text-amber-300 hover:underline"
                >
                  Ver ficha &ldquo;{duplicateConflict.existingTerm}&rdquo; →
                </Link>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setDuplicateConflict(null);
                  setWord("");
                  setContext("");
                }}
                className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text)]"
              >
                Descartar
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  submitWord(
                    duplicateConflict.word,
                    duplicateConflict.context,
                    true
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400"
              >
                <BookmarkPlus className="h-3.5 w-3.5" />
                Guardar igual (uso nuevo)
              </button>
            </div>
          </div>
        )}
      </form>

      {/* Saved list with filter tabs, search & internal scroll */}
      <div className="card-elevated rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">
              Anotadas ({items.length})
            </h2>
            {items.length > 0 && (
              <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                {resolvedCount} ya en tu mazo · {rootCount} con raíz existente ·{" "}
                {purePendingCount} pendientes reales
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {resolvedCount > 0 &&
              (confirmClearMode === "resolved" ? (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-xs">
                  <span>¿Quitar {resolvedCount}?</span>
                  <button
                    type="button"
                    onClick={() => clearByFilter("resolved")}
                    className="font-semibold text-emerald-700 dark:text-emerald-300 hover:underline"
                  >
                    Sí
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearMode(null)}
                    className="text-[var(--text-muted)] hover:text-[var(--text)]"
                  >
                    No
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => setConfirmClearMode("resolved")}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 transition-colors disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  {clearing
                    ? "Limpiando..."
                    : `Limpiar ya agregadas (${resolvedCount})`}
                </button>
              ))}

            {rootCount > 0 &&
              (confirmClearMode === "root" ? (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-xs">
                  <span>¿Quitar {rootCount}?</span>
                  <button
                    type="button"
                    onClick={() => clearByFilter("root")}
                    className="font-semibold text-amber-800 dark:text-amber-300 hover:underline"
                  >
                    Sí
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearMode(null)}
                    className="text-[var(--text-muted)] hover:text-[var(--text)]"
                  >
                    No
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => setConfirmClearMode("root")}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-500/20 transition-colors disabled:opacity-50"
                >
                  Limpiar raíces ({rootCount})
                </button>
              ))}

            {items.length > 0 && (
              <button
                type="button"
                disabled={copyCandidates.length === 0}
                onClick={copyAsMarkdown}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-1.5 text-xs font-medium hover:border-amber-500/50 transition-colors disabled:opacity-45"
              >
                {copiedCount !== null ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    Copiadas ({copiedCount})
                  </>
                ) : copyCandidates.length === 0 ? (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Sin pendientes
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copiar pendientes ({copyCandidates.length})
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {dubiousCount > 0 && (
          <label className="inline-flex items-center gap-2 text-[11px] text-[var(--text-muted)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeDubiousInCopy}
              onChange={(e) => setIncludeDubiousInCopy(e.target.checked)}
              className="rounded border-[var(--border)] accent-amber-500"
            />
            Incluir al copiar {dubiousCount}{" "}
            {dubiousCount === 1
              ? "coincidencia aproximada (baja confianza)"
              : "coincidencias aproximadas (baja confianza)"}{" "}
            para no perder ningún uso nuevo
          </label>
        )}

        {fallbackMarkdown && (
          <div className="space-y-1.5">
            <textarea
              readOnly
              rows={Math.min(6, fallbackMarkdown.split("\n").length)}
              value={fallbackMarkdown}
              onClick={(e) => e.currentTarget.select()}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] p-3 font-mono text-xs"
            />
          </div>
        )}

        {/* Filter pills & search bar */}
        {items.length > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "all", label: `Todas (${items.length})` },
                  { id: "pending", label: `Pendientes (${purePendingCount})` },
                  { id: "root", label: `Raíz en mazo (${rootCount})` },
                  { id: "resolved", label: `Ya en mazo (${resolvedCount})` },
                ] as const
              ).map((tab) => {
                const active = filterMode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setFilterMode(tab.id);
                      setVisibleLimit(PAGE_SIZE);
                    }}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35"
                        : "bg-[var(--surface-muted)] text-[var(--text-muted)] border border-transparent hover:text-[var(--text)]"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="relative w-full sm:w-56">
              <Search className="h-3.5 w-3.5 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setVisibleLimit(PAGE_SIZE);
                }}
                placeholder="Filtrar libreta..."
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] pl-8 pr-3 py-1.5 text-base sm:text-xs outline-none focus:border-amber-500"
              />
            </div>
          </div>
        )}

        {loading ? (
          <p className="text-xs text-[var(--text-muted)]">Cargando...</p>
        ) : items.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            No tienes palabras anotadas en el Inbox web.
          </p>
        ) : filteredItems.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            Ninguna entrada coincide con el filtro actual.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="max-h-[480px] overflow-y-auto pr-1 divide-y divide-[var(--border)]">
              {visibleItems.map((item) => (
                <div
                  key={item.id}
                  className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-sm">{item.word}</span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusBadgeClasses(
                          item.matchKind
                        )}`}
                      >
                        <StatusIcon kind={item.matchKind} />
                        {item.statusLabel}
                      </span>

                      {item.secondaryMatches && item.secondaryMatches.length > 0 ? (
                        item.secondaryMatches.map((m) => (
                          <Link
                            key={m.slug}
                            href={`/review?slug=${encodeURIComponent(m.slug)}`}
                            className="text-[11px] font-medium text-sky-700 dark:text-sky-300 underline-offset-2 hover:underline"
                          >
                            Ver &ldquo;{m.term}&rdquo;
                          </Link>
                        ))
                      ) : (
                        item.inDeckSlug &&
                        item.inDeckTerm && (
                          <Link
                            href={`/review?slug=${encodeURIComponent(item.inDeckSlug)}`}
                            className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300 underline-offset-2 hover:underline"
                          >
                            Ver &ldquo;{item.inDeckTerm}&rdquo;
                          </Link>
                        )
                      )}
                    </div>

                    <p className="text-[11px] text-[var(--text-muted)]">
                      {item.statusDetail}
                    </p>

                    {item.contextSentence && (
                      <p className="text-xs text-[var(--text)]/80">
                        {item.contextSentence}
                      </p>
                    )}
                    {item.quickMeaning && (
                      <p className="text-xs text-sky-700 dark:text-sky-300">
                        {item.quickMeaning}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    <button
                      type="button"
                      onClick={() => removeItem(item.id)}
                      className="rounded-lg p-1.5 text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
                      title="Eliminar de la libreta"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {hasMore && (
              <div className="pt-2 flex justify-center">
                <button
                  type="button"
                  onClick={() => setVisibleLimit((n) => n + PAGE_SIZE)}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-4 py-2 text-xs font-medium hover:border-amber-500/50 transition-colors"
                >
                  Mostrar más ({filteredItems.length - visibleItems.length}{" "}
                  restantes)
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
