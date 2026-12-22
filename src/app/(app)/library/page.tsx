"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Tag,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { RichText } from "@/components/RichText";
import { ModalPortal } from "@/components/ModalPortal";
import { LibraryGridSkeleton } from "@/components/ui/Skeleton";
import { WordLookupModal } from "@/components/WordLookupModal";
import { apiFetchJson } from "@/lib/api-client";
import { applySenseSuspensionPatch } from "@/lib/library-utils";
import { useDialogFocus } from "@/lib/use-dialog-focus";
import {
  buildYouGlishUrl,
  checkSentenceAudioExists,
  playHeadwordAudio,
  playSentenceAudio,
  stopActiveAudio,
} from "@/lib/speech";

interface SenseItem {
  id: string;
  meaningEs: string;
  pattern: string | null;
  en: string;
  es: string;
  note: string | null;
  fsrsState: number;
  due: string;
  reps: number;
  lapses: number;
  scheduledDays: number;
  suspended: boolean;
  suspendedReason: string | null;
}

interface EntryItem {
  slug: string;
  term: string;
  pos: string;
  pronunciationEs: string;
  ipa: string;
  tags: string[];
  deleteCandidate: boolean;
  masteryStatus: "new" | "learning" | "mature" | "suspended";
  activeSensesCount: number;
  suspendedSensesCount: number;
  matureSensesCount: number;
  senses: SenseItem[];
}

const MASTERY_BADGE: Record<
  EntryItem["masteryStatus"],
  { label: string; cls: string }
> = {
  new: {
    label: "Nueva",
    cls: "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/25",
  },
  learning: {
    label: "En progreso",
    cls: "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/25",
  },
  mature: {
    label: "Dominada",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/25",
  },
  suspended: {
    label: "Archivada",
    cls: "bg-zinc-100 text-zinc-700 border-zinc-300 dark:bg-white/10 dark:text-zinc-300 dark:border-white/20",
  },
};

function formatSenseStateLabel(sense: SenseItem): { label: string; cls: string } {
  if (sense.suspended) {
    return {
      label: "Archivada",
      cls: "bg-zinc-100 text-zinc-700 dark:bg-white/10 dark:text-zinc-300",
    };
  }
  if (sense.fsrsState === 0) {
    return {
      label: "Nueva",
      cls: "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
    };
  }
  if (sense.fsrsState === 1 || sense.fsrsState === 3) {
    return {
      label: sense.fsrsState === 3 ? "Reaprendiendo" : "Aprendiendo",
      cls: "bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300",
    };
  }
  return {
    label: `Repaso (${sense.scheduledDays} d)`,
    cls: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  };
}

function formatDueShort(iso: string): string {
  const diffDays = Math.round((new Date(iso).getTime() - Date.now()) / 86_400_000);
  if (diffDays <= 0) return "Vence hoy";
  if (diffDays === 1) return "Mañana";
  return `En ${diffDays} d`;
}

const PAGE_SIZE = 24;

function LibraryContent() {
  const searchParams = useSearchParams();
  const initialSlugParam = searchParams.get("slug")?.trim() ?? "";

  const [entries, setEntries] = useState<EntryItem[]>([]);
  const [tags, setTags] = useState<{ name: string; count: number }[]>([]);
  const [posList, setPosList] = useState<{ name: string; count: number }[]>([]);
  const [totals, setTotals] = useState({
    entries: 0,
    senses: 0,
    filtered: 0,
    suspendedEntries: 0,
    deleteCandidates: 0,
  });
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);

  const [search, setSearch] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [selectedPos, setSelectedPos] = useState("");
  const [mastery, setMastery] = useState("all");
  const [sortMode, setSortMode] = useState("deck");
  const [showTags, setShowTags] = useState(false);
  const [showAllTags, setShowAllTags] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeEntry, setActiveEntry] = useState<EntryItem | null>(null);
  const [lookupCapture, setLookupCapture] = useState<{
    word: string;
    isPhrase: boolean;
    contextSentence?: string;
    sourceSenseId?: string;
  } | null>(null);
  const [availableSenseAudio, setAvailableSenseAudio] = useState<Record<string, boolean>>({});
  const [mutatingIds, setMutatingIds] = useState<Record<string, boolean>>({});
  const [confirmSuspendTarget, setConfirmSuspendTarget] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [copiedDeleteList, setCopiedDeleteList] = useState(false);
  const [fallbackDeleteMarkdown, setFallbackDeleteMarkdown] = useState<string | null>(null);
  const [enablePhraseSelection, setEnablePhraseSelection] = useState(false);
  const detailDialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocus(detailDialogRef, Boolean(activeEntry && !lookupCapture));

  useEffect(() => {
    if (!initialSlugParam) return;
    let cancelled = false;
    apiFetchJson<{ entries?: EntryItem[] }>(
      `/api/library?slug=${encodeURIComponent(initialSlugParam)}&limit=1`
    )
      .then((json) => {
        if (!cancelled && json.entries?.[0]) {
          setActiveEntry(json.entries[0]);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialSlugParam]);

  useEffect(() => {
    if (!activeEntry) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !lookupCapture) {
        stopActiveAudio();
        setConfirmSuspendTarget(null);
        setActiveEntry(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeEntry, lookupCapture]);

  useEffect(() => {
    if (!activeEntry) return;
    let cancelled = false;
    Promise.all(
      activeEntry.senses.map(async (s) => [s.id, await checkSentenceAudioExists(s.id)] as const)
    ).then((pairs) => {
      if (!cancelled) {
        setAvailableSenseAudio(Object.fromEntries(pairs));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeEntry]);

  const buildLibraryParams = useCallback(
    (targetPage: number) => {
      const params = new URLSearchParams();
      params.set("page", String(targetPage));
      params.set("limit", String(PAGE_SIZE));
      params.set("sort", sortMode);
      if (search.trim()) params.set("q", search.trim());
      if (selectedTags.length > 0) params.set("tag", selectedTags.join(","));
      if (selectedPos) params.set("pos", selectedPos);
      if (mastery !== "all") params.set("mastery", mastery);
      return params;
    },
    [mastery, search, selectedPos, selectedTags, sortMode]
  );

  const fetchPage = useCallback(
    async (targetPage: number, append: boolean, signal?: AbortSignal) => {
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      const params = buildLibraryParams(targetPage);

      try {
        const json = await apiFetchJson<{
          entries?: EntryItem[];
          tags?: { name: string; count: number }[];
          posList?: { name: string; count: number }[];
          totalEntries?: number;
          totalSenses?: number;
          totalFiltered?: number;
          suspendedEntriesCount?: number;
          deleteCandidatesCount?: number;
          enablePhraseSelection?: boolean;
          hasMore?: boolean;
        }>(`/api/library?${params.toString()}`, { signal });
        const incoming = json.entries ?? [];
        setEntries((prev) => (append ? [...prev, ...incoming] : incoming));
        setTags(json.tags ?? []);
        setPosList(json.posList ?? []);
        setEnablePhraseSelection(Boolean(json.enablePhraseSelection));
        setTotals({
          entries: json.totalEntries ?? 0,
          senses: json.totalSenses ?? 0,
          filtered: json.totalFiltered ?? 0,
          suspendedEntries: json.suspendedEntriesCount ?? 0,
          deleteCandidates: json.deleteCandidatesCount ?? 0,
        });
        setHasMore(Boolean(json.hasMore));
        setPage(targetPage);
        setActiveEntry((prev) => {
          if (!prev) return null;
          const updated = incoming.find((e) => e.slug === prev.slug);
          return updated ?? prev;
        });
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setError(
            err instanceof Error
              ? err.message
              : "No se pudo cargar la biblioteca."
          );
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [buildLibraryParams]
  );

  const refreshLoadedPages = useCallback(async () => {
    const pagesToFetch = Array.from({ length: Math.max(1, page) }, (_, i) => i + 1);
    const responses = await Promise.all(
      pagesToFetch.map((p) =>
        apiFetchJson<{
          entries?: EntryItem[];
          tags?: { name: string; count: number }[];
          posList?: { name: string; count: number }[];
          totalEntries?: number;
          totalSenses?: number;
          totalFiltered?: number;
          suspendedEntriesCount?: number;
          deleteCandidatesCount?: number;
          enablePhraseSelection?: boolean;
          hasMore?: boolean;
        }>(`/api/library?${buildLibraryParams(p).toString()}`)
      )
    );

    const seen = new Set<string>();
    const combined: EntryItem[] = [];
    for (const res of responses) {
      for (const entry of res.entries ?? []) {
        if (!seen.has(entry.slug)) {
          seen.add(entry.slug);
          combined.push(entry);
        }
      }
    }

    const last = responses[responses.length - 1];
    const effectivePage = Math.max(1, Math.ceil(combined.length / PAGE_SIZE));
    setEntries(combined);
    setTags(last?.tags ?? []);
    setPosList(last?.posList ?? []);
    setEnablePhraseSelection(Boolean(last?.enablePhraseSelection));
    setTotals({
      entries: last?.totalEntries ?? 0,
      senses: last?.totalSenses ?? 0,
      filtered: last?.totalFiltered ?? 0,
      suspendedEntries: last?.suspendedEntriesCount ?? 0,
      deleteCandidates: last?.deleteCandidatesCount ?? 0,
    });
    setHasMore(Boolean(last?.hasMore));
    setPage(effectivePage);
    setActiveEntry((prev) => {
      if (!prev) return null;
      const updated = combined.find((e) => e.slug === prev.slug);
      return updated ?? prev;
    });
  }, [buildLibraryParams, page]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchPage(1, false, controller.signal);
    }, 150);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [fetchPage]);

  const activeFiltersCount =
    selectedTags.length +
    (selectedPos ? 1 : 0) +
    (mastery !== "all" ? 1 : 0) +
    (search.trim() ? 1 : 0);

  const studyableMastery =
    mastery === "new" || mastery === "learning" || mastery === "mature"
      ? mastery
      : null;
  const canStudyFiltered =
    selectedTags.length > 0 || Boolean(selectedPos) || Boolean(studyableMastery);
  const studyFilterHref = (() => {
    const params = new URLSearchParams();
    if (selectedTags.length > 0) params.set("tag", selectedTags.join(","));
    if (selectedPos) params.set("pos", selectedPos);
    if (studyableMastery) params.set("mastery", studyableMastery);
    return `/review?${params.toString()}`;
  })();

  function resetFilters() {
    setSearch("");
    setSelectedTags([]);
    setSelectedPos("");
    setMastery("all");
    setSortMode("deck");
  }

  async function toggleSuspendSenses(
    senseIds: string[],
    suspended: boolean,
    reason: "too_easy" | "manual" = "too_easy"
  ) {
    const key = senseIds.join(",");
    setMutatingIds((prev) => ({ ...prev, [key]: true }));
    setActionFeedback(null);
    try {
      await apiFetchJson("/api/library/senses", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "suspend",
          senseIds,
          suspended,
          reason,
        }),
      });
      setConfirmSuspendTarget(null);
      setActiveEntry((prev) =>
        prev ? applySenseSuspensionPatch(prev, senseIds, suspended, reason) : null
      );
      setActionFeedback(
        suspended
          ? "Ocultada de tus repasos diarios (puedes restaurarla cuando quieras)."
          : "Restaurada a tus repasos diarios."
      );
      await refreshLoadedPages();
    } catch (err) {
      setActionFeedback(
        err instanceof Error ? err.message : "No se pudo actualizar el estado."
      );
    } finally {
      setMutatingIds((prev) => ({ ...prev, [key]: false }));
    }
  }

  async function toggleDeleteCandidate(entry: EntryItem) {
    setMutatingIds((prev) => ({ ...prev, [entry.slug]: true }));
    setActionFeedback(null);
    try {
      await apiFetchJson("/api/library/senses", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_candidate",
          entrySlug: entry.slug,
          deleteCandidate: !entry.deleteCandidate,
        }),
      });
      const nextDeleteCandidate = !entry.deleteCandidate;
      setActiveEntry((prev) =>
        prev && prev.slug === entry.slug
          ? { ...prev, deleteCandidate: nextDeleteCandidate }
          : prev
      );
      setActionFeedback(
        nextDeleteCandidate
          ? "Marcada como candidata a borrado definitivo (para limpiar luego en Git/MP3)."
          : "Quitada de candidatas a borrado."
      );
      await refreshLoadedPages();
    } catch (err) {
      setActionFeedback(
        err instanceof Error ? err.message : "No se pudo actualizar la marca."
      );
    } finally {
      setMutatingIds((prev) => ({ ...prev, [entry.slug]: false }));
    }
  }

  async function copyDeleteCandidatesMarkdown() {
    setFallbackDeleteMarkdown(null);
    try {
      const json = await apiFetchJson<{ entries?: EntryItem[] }>(
        "/api/library?mastery=delete_candidate&limit=100"
      );
      const list = json.entries ?? [];
      if (list.length === 0) return;
      const md = list
        .map((e) => `- ${e.slug} | ${e.term} (${e.senses.length} usos)`)
        .join("\n");
      try {
        await navigator.clipboard.writeText(md);
        setCopiedDeleteList(true);
        setTimeout(() => setCopiedDeleteList(false), 2200);
      } catch {
        setFallbackDeleteMarkdown(md);
      }
    } catch {
      // ignore
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2.5">
            <BookOpen className="h-6 w-6 text-amber-600 dark:text-amber-400" />
            Biblioteca
          </h1>
          <p className="text-sm text-[var(--text-muted)] tabular-nums">
            {totals.entries} palabras · {totals.senses} oraciones reales
          </p>
        </div>

        <span className="text-xs font-medium text-[var(--text-muted)] tabular-nums">
          Mostrando <strong>{entries.length}</strong> de{" "}
          <strong>{totals.filtered}</strong> resultados
        </span>
      </div>

      {/* Filter Bar */}
      <div className="card-elevated rounded-2xl p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <div className="relative sm:col-span-5">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar palabra, oración o significado..."
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] pl-9 pr-8 py-2 text-base sm:text-sm outline-none focus:border-amber-500 transition-colors"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text)]"
                title="Limpiar búsqueda"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <select
            value={selectedPos}
            onChange={(e) => setSelectedPos(e.target.value)}
            className="sm:col-span-3 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-base sm:text-sm outline-none focus:border-amber-500"
          >
            <option value="">Todas las categorías</option>
            {posList.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} ({p.count})
              </option>
            ))}
          </select>

          <select
            value={mastery}
            onChange={(e) => setMastery(e.target.value)}
            className="sm:col-span-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-base sm:text-sm outline-none focus:border-amber-500"
          >
            <option value="all">Estado: Todos</option>
            <option value="new">Nuevas</option>
            <option value="learning">En progreso</option>
            <option value="mature">Dominadas</option>
            <option value="suspended">
              Archivadas ({totals.suspendedEntries})
            </option>
            <option value="delete_candidate">
              Para borrar ({totals.deleteCandidates})
            </option>
          </select>

          <select
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value)}
            className="sm:col-span-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-base sm:text-sm outline-none focus:border-amber-500"
          >
            <option value="deck">Orden mazo</option>
            <option value="alpha">A – Z</option>
            <option value="senses">Más usos</option>
            <option value="lapses">Más fallos</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => setShowTags((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
          >
            <Tag className="h-3.5 w-3.5" />
            {selectedTags.length > 0
              ? `Etiquetas: ${selectedTags.map((t) => `#${t}`).join(", ")}`
              : "Filtrar por etiquetas"}
            {showTags ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>

          <div className="flex flex-wrap items-center gap-2.5">
            {canStudyFiltered && totals.filtered > 0 && (
              <Link
                href={studyFilterHref}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all"
              >
                <Play className="h-3 w-3" />
                Estudiar este filtro
              </Link>
            )}
            {activeFiltersCount > 0 && (
              <button
                type="button"
                onClick={resetFilters}
                className="text-xs font-medium text-amber-700 dark:text-amber-300 hover:underline"
              >
                Limpiar filtros ({activeFiltersCount})
              </button>
            )}
          </div>
        </div>

        {showTags && (
          <div className="animate-reveal space-y-2 pt-2 border-t border-[var(--border)]">
            <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-1">
              <button
                type="button"
                onClick={() => setSelectedTags([])}
                className={`rounded-full px-2.5 py-1 text-xs font-medium border transition-colors ${
                  selectedTags.length === 0
                    ? "bg-amber-500 text-slate-950 border-amber-500"
                    : "border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)]"
                }`}
              >
                Todas
              </button>
              {(showAllTags ? tags : tags.slice(0, 16)).map((t) => {
                const active = selectedTags.includes(t.name);
                return (
                  <button
                    key={t.name}
                    type="button"
                    onClick={() =>
                      setSelectedTags((prev) =>
                        prev.includes(t.name)
                          ? prev.filter((x) => x !== t.name)
                          : [...prev, t.name]
                      )
                    }
                    className={`rounded-full px-2.5 py-1 text-xs font-medium border transition-colors ${
                      active
                        ? "bg-amber-500 text-slate-950 border-amber-500"
                        : "border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text)]"
                    }`}
                  >
                    #{t.name} ({t.count})
                  </button>
                );
              })}
            </div>
            {tags.length > 16 && (
              <button
                type="button"
                onClick={() => setShowAllTags((v) => !v)}
                className="text-[11px] font-medium text-amber-700 dark:text-amber-300 hover:underline"
              >
                {showAllTags
                  ? "Ver menos etiquetas"
                  : `Ver todas las etiquetas (${tags.length})`}
              </button>
            )}
          </div>
        )}

        {totals.deleteCandidates > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border)] text-xs">
            <span className="text-[var(--text-muted)]">
              Tienes{" "}
              <strong className="text-[var(--text)]">
                {totals.deleteCandidates}
              </strong>{" "}
              {totals.deleteCandidates === 1
                ? "ficha marcada"
                : "fichas marcadas"}{" "}
              para borrar de Git/XML y MP3.
            </span>
            <div className="flex items-center gap-2">
              {mastery !== "delete_candidate" && (
                <button
                  type="button"
                  onClick={() => setMastery("delete_candidate")}
                  className="text-xs font-medium text-amber-700 dark:text-amber-300 hover:underline"
                >
                  Ver candidatas
                </button>
              )}
              <button
                type="button"
                onClick={copyDeleteCandidatesMarkdown}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 transition-colors"
              >
                {copiedDeleteList ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    Lista copiada
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copiar lista para borrar
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {fallbackDeleteMarkdown && (
          <div className="space-y-1.5 pt-2 border-t border-[var(--border)]">
            <p className="text-[11px] text-[var(--text-muted)]">
              Tu navegador bloqueó el portapapeles; copia la lista manualmente:
            </p>
            <textarea
              readOnly
              rows={Math.min(6, fallbackDeleteMarkdown.split("\n").length)}
              value={fallbackDeleteMarkdown}
              onClick={(e) => e.currentTarget.select()}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] p-2.5 font-mono text-xs"
            />
          </div>
        )}
      </div>

      {/* Results Grid */}
      {loading ? (
        <LibraryGridSkeleton />
      ) : error ? (
        <div className="card-elevated rounded-2xl p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-rose-600 dark:text-rose-400">
            {error}
          </p>
          <button
            type="button"
            onClick={() => fetchPage(1, false)}
            className="rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400"
          >
            Reintentar
          </button>
        </div>
      ) : entries.length === 0 ? (
        <div className="card-elevated rounded-2xl p-10 text-center space-y-2">
          <p className="text-sm font-medium">No hay coincidencias con estos filtros</p>
          <button
            type="button"
            onClick={resetFilters}
            className="text-xs font-semibold text-amber-700 dark:text-amber-300 hover:underline"
          >
            Restablecer filtros
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {entries.map((entry) => {
              const badge = MASTERY_BADGE[entry.masteryStatus];
              return (
                <button
                  key={entry.slug}
                  type="button"
                  onClick={() => {
                    setConfirmSuspendTarget(null);
                    setActionFeedback(null);
                    setActiveEntry(entry);
                  }}
                  className={`card-elevated text-left rounded-2xl p-5 hover:border-amber-500/50 active:scale-[0.995] transition-all space-y-3 ${
                    entry.masteryStatus === "suspended" ? "opacity-75" : ""
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="font-bold text-base tracking-tight">
                          {entry.term}
                        </h2>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {entry.pos}
                        </span>
                        {entry.deleteCandidate && (
                          <span className="rounded-md border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                            Para borrar
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-mono text-[var(--text-muted)]">
                        <span className="text-amber-700 dark:text-amber-300 font-semibold mr-2">
                          {entry.pronunciationEs}
                        </span>
                        {entry.ipa}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                      <span className="rounded-md bg-[var(--surface-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                        {entry.activeSensesCount > 1
                          ? `${entry.matureSensesCount}/${entry.activeSensesCount} maduras`
                          : `${entry.senses.length} uso${entry.senses.length > 1 ? "s" : ""}`}
                      </span>
                      <span
                        className={`text-[11px] font-medium border rounded-full px-2 py-0.5 ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                  </div>

                  <p className="text-xs text-[var(--text-muted)] line-clamp-2 leading-relaxed">
                    {entry.senses.map((s) => s.meaningEs).join(" · ")}
                  </p>
                </button>
              );
            })}
          </div>

          {hasMore && (
            <div className="flex flex-col items-center gap-2 pt-2">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => fetchPage(page + 1, true)}
                className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-2.5 text-sm font-semibold hover:border-amber-500/50 active:scale-[0.98] transition-all disabled:opacity-50"
              >
                {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
                Ver {Math.min(PAGE_SIZE, totals.filtered - entries.length)} más
                <span className="text-xs font-normal text-[var(--text-muted)]">
                  ({totals.filtered - entries.length} restantes)
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Detail Modal */}
      {activeEntry && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-2.5 sm:p-4"
            onClick={() => {
              stopActiveAudio();
              setConfirmSuspendTarget(null);
              setActiveEntry(null);
            }}
          >
            <div
              ref={detailDialogRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label={`Detalle de ${activeEntry.term}`}
              className="card-elevated animate-reveal w-full max-w-2xl max-h-[88dvh] overflow-y-auto rounded-3xl p-5 sm:p-7 space-y-5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <h2 className="text-xl sm:text-2xl font-bold tracking-tight break-words">
                        {activeEntry.term}
                      </h2>
                      <span className="rounded-md bg-[var(--surface-muted)] px-2 py-0.5 text-xs font-medium text-[var(--text-muted)]">
                        {activeEntry.pos}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs sm:text-sm font-mono break-words">
                      <span className="text-amber-700 dark:text-amber-300 font-semibold mr-2">
                        {activeEntry.pronunciationEs}
                      </span>
                      <span className="text-[var(--text-muted)]">
                        {activeEntry.ipa}
                      </span>
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      stopActiveAudio();
                      setConfirmSuspendTarget(null);
                      setActiveEntry(null);
                    }}
                    aria-label="Cerrar ficha"
                    title="Cerrar (Esc)"
                    className="shrink-0 rounded-xl p-2 text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] transition-colors"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      playHeadwordAudio(activeEntry.term, activeEntry.slug)
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--surface-muted)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:text-amber-600 dark:hover:text-amber-300 transition-colors"
                    title="Escuchar palabra"
                  >
                    <Volume2 className="h-3.5 w-3.5" />
                    Escuchar
                  </button>
                  <a
                    href={buildYouGlishUrl(activeEntry.term)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--surface-muted)] px-3 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
                  >
                    YouGlish
                    <ExternalLink className="h-3 w-3" />
                  </a>
                  <Link
                    href={`/review?slug=${encodeURIComponent(activeEntry.slug)}&mode=practice`}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 transition-colors"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Practicar
                  </Link>

                  {activeEntry.activeSensesCount > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setConfirmSuspendTarget(
                          confirmSuspendTarget === "__ENTRY__"
                            ? null
                            : "__ENTRY__"
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] hover:border-amber-500/40 transition-colors"
                      title="Ocultar esta ficha de los repasos diarios sin borrar su historial"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      Ya la domino / Ocultar
                    </button>
                  )}

                  {activeEntry.suspendedSensesCount > 0 && (
                    <button
                      type="button"
                      disabled={Boolean(
                        mutatingIds[
                          activeEntry.senses.map((s) => s.id).join(",")
                        ]
                      )}
                      onClick={() =>
                        toggleSuspendSenses(
                          activeEntry.senses.map((s) => s.id),
                          false
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 transition-colors"
                    >
                      <ArchiveRestore className="h-3.5 w-3.5" />
                      Restaurar ficha
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={Boolean(mutatingIds[activeEntry.slug])}
                    onClick={() => toggleDeleteCandidate(activeEntry)}
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-colors ${
                      activeEntry.deleteCandidate
                        ? "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                        : "border-[var(--border)] text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-300"
                    }`}
                    title="Marcar para borrarla luego de vocabulary.json, XML y audios MP3"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {activeEntry.deleteCandidate
                      ? "Quitar de borrar"
                      : "Candidata a borrar"}
                  </button>
                </div>

                {confirmSuspendTarget === "__ENTRY__" && (
                  <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3.5 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                    <span className="text-[var(--text)]">
                      ¿Ocultar todos sus usos de tus repasos diarios? Conservas tu historial FSRS y puedes restaurarla desde <strong>Archivadas</strong>.
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setConfirmSuspendTarget(null)}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text)]"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          toggleSuspendSenses(
                            activeEntry.senses.map((s) => s.id),
                            true,
                            "too_easy"
                          )
                        }
                        className="rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400"
                      >
                        Sí, ocultar
                      </button>
                    </div>
                  </div>
                )}

                {actionFeedback && (
                  <p className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    {actionFeedback}
                  </p>
                )}
              </div>

              <div className="divide-y divide-[var(--border)]">
                {activeEntry.senses.map((s, idx) => {
                  const stateChip = formatSenseStateLabel(s);
                  const isMutatingSense = Boolean(mutatingIds[s.id]);
                  return (
                    <div
                      key={s.id}
                      className={`py-4 first:pt-1 last:pb-1 space-y-2.5 ${
                        s.suspended ? "opacity-65" : ""
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-emerald-700 dark:text-emerald-300">
                            {idx + 1}. {s.meaningEs}
                          </span>
                          {s.pattern && (
                            <span className="rounded-md bg-[var(--surface-muted)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                              {s.pattern}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${stateChip.cls}`}
                          >
                            {stateChip.label}
                          </span>
                          {availableSenseAudio[s.id] && (
                            <button
                              type="button"
                              onClick={() => playSentenceAudio(s.id, 1.0)}
                              className="rounded-lg p-1.5 text-sky-700 dark:text-sky-300 hover:bg-sky-500/15 transition-colors"
                              title="Escuchar oración"
                            >
                              <Volume2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </div>

                      <p lang="en" className="text-base font-medium leading-relaxed">
                        <RichText
                          text={s.en}
                          interactive
                          enablePhraseSelection={enablePhraseSelection}
                          onWordClick={(w) =>
                            setLookupCapture({
                              word: w,
                              isPhrase: false,
                              contextSentence: s.en,
                              sourceSenseId: s.id,
                            })
                          }
                          onPhraseSelect={(phrase) =>
                            setLookupCapture({
                              word: phrase,
                              isPhrase: true,
                              contextSentence: s.en,
                              sourceSenseId: s.id,
                            })
                          }
                        />
                      </p>
                      <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                        <RichText text={s.es} />
                      </p>

                      {s.note && (
                        <p className="rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-200">
                          <strong>Nota:</strong> {s.note}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-[var(--text-muted)]">
                        <span>
                          {s.reps} repaso{s.reps === 1 ? "" : "s"} ·{" "}
                          {s.lapses} fallo{s.lapses === 1 ? "" : "s"} ·{" "}
                          {s.fsrsState === 0
                            ? "Sin estrenar"
                            : formatDueShort(s.due)}
                        </span>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link
                            href={`/review?senseId=${encodeURIComponent(s.id)}&mode=practice`}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] px-2 py-1 font-medium hover:text-[var(--text)] transition-colors"
                          >
                            <Play className="h-3 w-3" />
                            Practicar uso
                          </Link>
                          {!s.suspended && (
                            <Link
                              href={`/review?senseId=${encodeURIComponent(s.id)}`}
                              title="Abre este uso para calificarlo manualmente en FSRS"
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] px-2 py-1 font-medium hover:text-amber-700 dark:hover:text-amber-300 transition-colors"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Repasar dirigido
                            </Link>
                          )}
                          {s.suspended ? (
                            <button
                              type="button"
                              disabled={isMutatingSense}
                              onClick={() => toggleSuspendSenses([s.id], false)}
                              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
                            >
                              Restaurar uso
                            </button>
                          ) : confirmSuspendTarget === s.id ? (
                            <span className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => setConfirmSuspendTarget(null)}
                                className="rounded-lg border border-[var(--border)] px-2 py-1"
                              >
                                Cancelar
                              </button>
                              <button
                                type="button"
                                disabled={isMutatingSense}
                                onClick={() =>
                                  toggleSuspendSenses([s.id], true, "too_easy")
                                }
                                className="rounded-lg bg-amber-500 px-2 py-1 font-semibold text-slate-950"
                              >
                                Confirmar ocultar
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmSuspendTarget(s.id)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] px-2 py-1 hover:text-[var(--text)]"
                            >
                              Ocultar uso
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      <WordLookupModal
        word={lookupCapture?.word ?? null}
        isPhrase={lookupCapture?.isPhrase}
        contextSentence={lookupCapture?.contextSentence}
        sourceSenseId={lookupCapture?.sourceSenseId}
        onClose={() => setLookupCapture(null)}
      />
    </div>
  );
}

export default function LibraryPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-24 text-sm text-[var(--text-muted)]">
          Cargando biblioteca...
        </div>
      }
    >
      <LibraryContent />
    </Suspense>
  );
}
