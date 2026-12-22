"use client";

import {
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Archive,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  Flame,
  Gauge,
  Headphones,
  HelpCircle,
  Lightbulb,
  Loader2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  Shuffle,
  SkipForward,
  Sparkles,
  TextCursorInput,
  Trash2,
  Undo2,
  Volume2,
  X,
} from "lucide-react";
import { ModalPortal } from "@/components/ModalPortal";
import { RichText } from "@/components/RichText";
import { ReviewCardSkeleton } from "@/components/ui/Skeleton";
import { WordLookupModal } from "@/components/WordLookupModal";
import { apiFetchJson } from "@/lib/api-client";
import {
  buildClozeBlankWidthCh,
  buildClozeHint,
  compareClozeAnswer,
  extractClozeTargets,
  type ClozeCheckResult,
  type StudyDisplayMode,
} from "@/lib/cloze";
import { toBogotaDateKey } from "@/lib/dates";
import {
  classifyReviewPostError,
  resolvePendingReviewAttempt,
  type PendingReviewAttempt,
  type ReviewFailureInfo,
} from "@/lib/review-retry";
import {
  buildPracticeReviewHref,
  computeRemainingAfterAppend,
  computeRemainingAfterRate,
  computeRemainingAfterSkip,
  computeRemainingAfterUndo,
  resolveStoredExtraNew,
  shouldTriggerQueueTopUp,
} from "@/lib/review-session";
import {
  buildYouGlishUrl,
  checkSentenceAudioExists,
  getAudioPlaybackSnapshot,
  playHeadwordAudio,
  playSentenceAudio,
  playShadowingSequence,
  preloadCardAudio,
  stopActiveAudio,
  subscribeAudioPlayback,
  type AudioPlaybackSnapshot,
} from "@/lib/speech";
import type { RatingButtonsMode, SessionMode } from "@/lib/study-settings";
import { parseRichSegments, stripMarkdownBold } from "@/lib/text-tokens";
import { useDialogFocus } from "@/lib/use-dialog-focus";

interface RatingOption {
  rating: 1 | 2 | 3 | 4;
  label: string;
  intervalText: string;
  due: string;
}

interface SiblingSense {
  id: string;
  meaningEs: string;
  pattern: string | null;
  en: string;
  es: string;
  note: string | null;
  fsrsState: number;
}

interface QueueItem {
  sense: {
    id: string;
    entrySlug: string;
    meaningEs: string;
    pattern: string | null;
    en: string;
    es: string;
    note: string | null;
    fsrsState: number;
    reps: number;
    lapses: number;
    skipCount?: number;
    againUsedInSession?: number;
  };
  entry: {
    slug: string;
    term: string;
    pos: string;
    pronunciationEs: string;
    ipa: string;
    tags: string[];
    deleteCandidate?: boolean;
  };
  ratings: RatingOption[];
  siblingSenses: SiblingSense[];
}

interface ApiQueueItem extends Omit<QueueItem, "siblingSenses"> {
  siblingSenses?: SiblingSense[];
}

function hydrateQueueSiblings(
  items: ApiQueueItem[],
  siblingsBySlug?: Record<string, SiblingSense[]>
): QueueItem[] {
  return items.map((item) => ({
    ...item,
    siblingSenses:
      item.siblingSenses ?? siblingsBySlug?.[item.entry.slug] ?? [],
  }));
}

interface ReviewSummary {
  dueLearningCount: number;
  dueReviewCount: number;
  newInSessionCount: number;
  totalNewLeft: number;
  reviewedToday: number;
  totalQueueRemaining: number;
  filterSlug: string | null;
  sessionMode: SessionMode;
  maxAgainPerSession: 2 | 3;
  againGapCards: number;
  learningCooldownMinutes: number;
  enablePhraseSelection?: boolean;
  ratingButtons?: RatingButtonsMode;
  mode: "standard" | "varied" | "cram" | "practice" | "directed";
}

interface SessionCounters {
  reviewed: number;
  again: number;
  hard: number;
  good: number;
  easy: number;
  postponedMaxAgain: number;
  skipped: number;
  swapped: number;
}

interface StoredSessionState {
  id: string;
  scopeKey: string;
  dateKey: string;
  startedAt: number;
  extraNew: number;
  skippedIds: string[];
  swappedIds: string[];
  counters: SessionCounters;
}

interface UndoRecord {
  logId: number;
  clientReviewId: string;
  card: QueueItem;
  rating: 1 | 2 | 3 | 4;
  wasPostponed: boolean;
}

const SESSION_STORAGE_KEY = "lexicon_review_session_v2";
const STUDY_MODE_STORAGE_KEY = "lexicon_study_display_mode_v1";
const SESSION_MAX_IDLE_MS = 2 * 60 * 60 * 1000;

const MASTERY_FILTER_LABELS: Record<string, string> = {
  new: "Nuevas",
  learning: "En progreso",
  mature: "Dominadas",
  leeches: "Difíciles (fallos)",
};

const EMPTY_COUNTERS: SessionCounters = {
  reviewed: 0,
  again: 0,
  hard: 0,
  good: 0,
  easy: 0,
  postponedMaxAgain: 0,
  skipped: 0,
  swapped: 0,
};

function createUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function loadOrCreateSession(
  scopeKey: string,
  forceNew = false
): StoredSessionState {
  const now = Date.now();
  const todayKey = toBogotaDateKey(new Date(now));
  let preservedExtraNew = 0;

  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredSessionState>;
        preservedExtraNew = resolveStoredExtraNew(parsed, todayKey);
        if (
          !forceNew &&
          parsed?.id &&
          parsed.scopeKey === scopeKey &&
          (!parsed.dateKey || parsed.dateKey === todayKey) &&
          typeof parsed.startedAt === "number" &&
          now - parsed.startedAt < SESSION_MAX_IDLE_MS
        ) {
          return {
            id: parsed.id,
            scopeKey: parsed.scopeKey,
            dateKey: todayKey,
            startedAt: parsed.startedAt,
            extraNew: preservedExtraNew,
            skippedIds: Array.isArray(parsed.skippedIds) ? parsed.skippedIds : [],
            swappedIds: Array.isArray(parsed.swappedIds) ? parsed.swappedIds : [],
            counters: { ...EMPTY_COUNTERS, ...(parsed.counters ?? {}) },
          };
        }
      }
    } catch {
      // ignore storage failure
    }
  }
  const fresh: StoredSessionState = {
    id: createUuid(),
    scopeKey,
    dateKey: todayKey,
    startedAt: now,
    extraNew: forceNew ? 0 : preservedExtraNew,
    skippedIds: [],
    swappedIds: [],
    counters: { ...EMPTY_COUNTERS },
  };
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(fresh));
    } catch {
      // ignore
    }
  }
  return fresh;
}

function saveSessionState(state: StoredSessionState): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        ...state,
        dateKey: toBogotaDateKey(),
        startedAt: Date.now(),
      })
    );
  } catch {
    // ignore
  }
}

const STATE_BADGE: Record<number, { label: string; cls: string }> = {
  0: {
    label: "Nueva",
    cls: "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/25",
  },
  1: {
    label: "Aprendiendo",
    cls: "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/25",
  },
  2: {
    label: "Repaso",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/25",
  },
  3: {
    label: "Reaprendiendo",
    cls: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/25",
  },
};

const RATING_STYLE: Record<1 | 2 | 3 | 4, string> = {
  1: "border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:hover:bg-rose-500/20 dark:text-rose-300",
  2: "border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:hover:bg-amber-500/20 dark:text-amber-300",
  3: "border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:hover:bg-emerald-500/20 dark:text-emerald-300",
  4: "border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:hover:bg-sky-500/20 dark:text-sky-300",
};

const RATING_SHORT_LABEL: Record<1 | 2 | 3 | 4, string> = {
  1: "Otra vez",
  2: "Difícil",
  3: "Bien",
  4: "Fácil",
};

function KeyCap({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="hidden md:inline-flex items-center justify-center min-w-[22px] h-[22px] px-1.5 rounded-md text-[11px] font-mono font-semibold border border-b-2 border-zinc-300 bg-white/90 text-zinc-700 shadow-sm dark:border-white/15 dark:border-b-white/25 dark:bg-white/10 dark:text-zinc-200">
      {children}
    </kbd>
  );
}

function AudioEqBars() {
  return (
    <span
      aria-hidden="true"
      className="inline-flex items-end justify-center gap-[2px] h-3.5 w-3.5"
    >
      <span className="eq-bar h-full w-[2px] rounded-full bg-current" />
      <span className="eq-bar eq-bar-2 h-full w-[2px] rounded-full bg-current" />
      <span className="eq-bar eq-bar-3 h-full w-[2px] rounded-full bg-current" />
    </span>
  );
}

function insertAgainCard(
  restQueue: QueueItem[],
  card: QueueItem,
  minGap: number
): QueueItem[] {
  if (restQueue.length === 0) return [card];
  const baseIdx = Math.min(restQueue.length, Math.max(1, minGap));
  let insertIdx = baseIdx;
  if (restQueue[insertIdx - 1]?.entry.slug === card.entry.slug) {
    if (
      insertIdx < restQueue.length &&
      restQueue[insertIdx]?.entry.slug !== card.entry.slug
    ) {
      insertIdx += 1;
    }
  }
  const copy = [...restQueue];
  copy.splice(insertIdx, 0, card);
  return copy;
}

function ReviewArena() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const slugParam = searchParams.get("slug");
  const senseIdParam = searchParams.get("senseId");
  const tagParam = searchParams.get("tag")?.trim() || null;
  const posParam = searchParams.get("pos")?.trim() || null;
  const masteryParam = searchParams.get("mastery")?.trim() || null;
  const modeParam = searchParams.get("mode");
  const isUrlPractice = modeParam === "practice";
  const isUrlCram = searchParams.get("cram") === "1";
  const practiceMode = isUrlPractice;
  const cramMode = isUrlCram;
  const hasSingleTarget = Boolean(slugParam || senseIdParam);
  const hasScopedFilter = Boolean(tagParam || posParam || masteryParam);
  const hasTargetedFilter = hasSingleTarget || hasScopedFilter;
  const scopeKey = `${practiceMode ? "practice" : cramMode ? "cram" : "review"}:${slugParam ?? "all"}:${senseIdParam ?? "all"}:${tagParam ?? "all"}:${posParam ?? "all"}:${masteryParam ?? "all"}`;

  const [sessionState, setSessionState] = useState<StoredSessionState>(() =>
    loadOrCreateSession(scopeKey)
  );
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [summary, setSummary] = useState<ReviewSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [postError, setPostError] = useState<string | null>(null);
  const [postFailure, setPostFailure] = useState<ReviewFailureInfo | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [showSiblings, setShowSiblings] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const [extraNew, setExtraNew] = useState(() => sessionState.extraNew);
  const [undoState, setUndoState] = useState<UndoRecord | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [toastSnapshot, setToastSnapshot] = useState<{
    text: string;
    showUndo: boolean;
  }>({ text: "", showUndo: false });
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [lookupCapture, setLookupCapture] = useState<{
    word: string;
    isPhrase: boolean;
  } | null>(null);
  const [audioFeedback, setAudioFeedback] = useState<string | null>(null);
  const [sentenceAudioState, setSentenceAudioState] = useState<{
    senseId: string;
    ready: boolean;
    exists: boolean;
  }>({ senseId: "", ready: false, exists: false });
  const [siblingAudioMap, setSiblingAudioMap] = useState<Record<string, boolean>>({});
  const [studyMode, setStudyMode] = useState<StudyDisplayMode>("reading");
  const [clozeInput, setClozeInput] = useState("");
  const [clozeShowHint, setClozeShowHint] = useState(false);
  const [clozeResult, setClozeResult] = useState<ClozeCheckResult | null>(null);
  const [listeningTextPeek, setListeningTextPeek] = useState(false);
  const [cardMenuOpen, setCardMenuOpen] = useState(false);
  const [confirmHideCurrent, setConfirmHideCurrent] = useState(false);
  const [mutatingCardAction, setMutatingCardAction] = useState(false);
  const [zenMode, setZenMode] = useState(false);
  const [audioPlayback, setAudioPlayback] = useState<AudioPlaybackSnapshot>(() =>
    getAudioPlaybackSnapshot()
  );

  const cardShownAtRef = useRef<number>(Date.now());
  const pendingReviewRef = useRef<PendingReviewAttempt | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const appendAbortRef = useRef<AbortController | null>(null);
  const topUpRef = useRef(false);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const sessionRef = useRef(sessionState);
  sessionRef.current = sessionState;
  const clozeInputRef = useRef<HTMLInputElement | null>(null);
  const cardMenuRef = useRef<HTMLDivElement | null>(null);
  const shortcutsDialogRef = useRef<HTMLDivElement | null>(null);
  const lastAutoPlayedRef = useRef<string>("");

  useDialogFocus(shortcutsDialogRef, showShortcuts);

  const current = queue[0] ?? null;
  const nextCard = queue[1] ?? null;

  const hasSentenceAudio = Boolean(
    current &&
      sentenceAudioState.senseId === current.sense.id &&
      sentenceAudioState.ready &&
      sentenceAudioState.exists
  );
  const listeningCheckingAudio = Boolean(
    studyMode === "listening" &&
      current &&
      (sentenceAudioState.senseId !== current.sense.id ||
        !sentenceAudioState.ready)
  );
  const effectiveListening = Boolean(
    studyMode === "listening" && current && hasSentenceAudio
  );
  const listeningFallbackToReading = Boolean(
    studyMode === "listening" &&
      current &&
      sentenceAudioState.senseId === current.sense.id &&
      sentenceAudioState.ready &&
      !sentenceAudioState.exists
  );

  const clozeSegments = useMemo(
    () => (current ? parseRichSegments(current.sense.en) : []),
    [current]
  );
  const clozeTargets = useMemo(
    () => (current ? extractClozeTargets(current.sense.en) : []),
    [current]
  );
  const effectiveCloze = Boolean(
    studyMode === "cloze" && current && clozeTargets.length > 0
  );

  const activeFilterChips = useMemo(() => {
    const chips: string[] = [];
    if (tagParam) {
      for (const t of tagParam
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)) {
        chips.push(`#${t}`);
      }
    }
    if (posParam) chips.push(posParam);
    if (masteryParam) {
      chips.push(MASTERY_FILTER_LABELS[masteryParam] ?? masteryParam);
    }
    return chips;
  }, [masteryParam, posParam, tagParam]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const saved = window.localStorage.getItem(STUDY_MODE_STORAGE_KEY);
      if (saved === "reading" || saved === "cloze" || saved === "listening") {
        setStudyMode(saved);
      }
    } catch {
      // ignore storage failure
    }
  }, []);

  const handleSelectStudyMode = useCallback((nextMode: StudyDisplayMode) => {
    setStudyMode(nextMode);
    setClozeInput("");
    setClozeShowHint(false);
    setClozeResult(null);
    setListeningTextPeek(false);
    lastAutoPlayedRef.current = "";
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(STUDY_MODE_STORAGE_KEY, nextMode);
      } catch {
        // ignore
      }
    }
  }, []);

  const updateSession = useCallback(
    (updater: (prev: StoredSessionState) => StoredSessionState) => {
      setSessionState((prev) => {
        const next = updater(prev);
        saveSessionState(next);
        return next;
      });
    },
    []
  );

  useEffect(() => {
    if (!undoState) return;
    const timer = setTimeout(() => setUndoState(null), 7000);
    return () => clearTimeout(timer);
  }, [undoState]);

  useEffect(() => {
    if (!actionNotice) return;
    const timer = setTimeout(() => setActionNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [actionNotice]);

  useEffect(() => {
    const nextText = actionNotice ?? (undoState ? "Calificación guardada" : null);
    if (nextText) {
      setToastSnapshot({ text: nextText, showUndo: Boolean(undoState) });
    }
  }, [actionNotice, undoState]);

  useEffect(() => {
    setClozeInput("");
    setClozeShowHint(false);
    setClozeResult(null);
    setListeningTextPeek(false);
    setCardMenuOpen(false);
    setConfirmHideCurrent(false);

    if (!current) {
      setSentenceAudioState({ senseId: "", ready: false, exists: false });
      setSiblingAudioMap({});
      return;
    }
    let cancelled = false;
    const senseId = current.sense.id;
    setSentenceAudioState({ senseId, ready: false, exists: false });

    checkSentenceAudioExists(senseId).then((exists) => {
      if (!cancelled) {
        setSentenceAudioState({ senseId, ready: true, exists });
      }
    });
    if (current.siblingSenses.length > 0) {
      Promise.all(
        current.siblingSenses.map(
          async (sib) => [sib.id, await checkSentenceAudioExists(sib.id)] as const
        )
      ).then((pairs) => {
        if (!cancelled) {
          setSiblingAudioMap(Object.fromEntries(pairs));
        }
      });
    } else {
      setSiblingAudioMap({});
    }
    return () => {
      cancelled = true;
      stopActiveAudio();
    };
  }, [current]);

  useEffect(() => {
    if (!effectiveListening || revealed || !current) return;
    const autoPlayKey = `${current.sense.id}:${sessionState.counters.reviewed}:${sessionState.counters.swapped}:${sessionState.counters.skipped}`;
    if (lastAutoPlayedRef.current === autoPlayKey) return;
    lastAutoPlayedRef.current = autoPlayKey;
    playSentenceAudio(current.sense.id, 1.0).catch(() => undefined);
  }, [
    current,
    effectiveListening,
    revealed,
    sessionState.counters.reviewed,
    sessionState.counters.skipped,
    sessionState.counters.swapped,
  ]);

  useEffect(() => {
    return subscribeAudioPlayback(setAudioPlayback);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (zenMode) {
      document.documentElement.setAttribute("data-zen", "true");
    } else {
      document.documentElement.removeAttribute("data-zen");
    }
    return () => {
      document.documentElement.removeAttribute("data-zen");
    };
  }, [zenMode]);

  useEffect(() => {
    if (!nextCard) return;
    preloadCardAudio({
      slug: nextCard.entry.slug,
      senseId: nextCard.sense.id,
    }).catch(() => undefined);
  }, [nextCard]);

  useEffect(() => {
    if (!cardMenuOpen) return;
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node | null;
      if (cardMenuRef.current && target && !cardMenuRef.current.contains(target)) {
        setCardMenuOpen(false);
        setConfirmHideCurrent(false);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [cardMenuOpen]);

  const fetchQueue = useCallback(
    async (opts?: {
      cram?: boolean;
      practice?: boolean;
      extra?: number;
      sessionOverride?: StoredSessionState;
      append?: boolean;
    }) => {
      const seq = ++requestSeqRef.current;
      const controller = new AbortController();
      if (opts?.append) {
        appendAbortRef.current?.abort();
        appendAbortRef.current = controller;
      } else {
        abortRef.current?.abort();
        appendAbortRef.current?.abort();
        abortRef.current = controller;
        topUpRef.current = false;
        setLoading(true);
        pendingReviewRef.current = null;
        setPostFailure(null);
      }
      setError(null);
      setPostError(null);
      setAudioFeedback(null);

      const useSession = opts?.sessionOverride ?? sessionRef.current;
      const useCram = opts?.cram ?? cramMode;
      const usePractice = opts?.practice ?? practiceMode;
      const useExtra = opts?.extra ?? extraNew;

      const excluded = new Set([
        ...useSession.skippedIds,
        ...useSession.swappedIds,
      ]);
      const queuedAtRequest = new Set(
        opts?.append ? queueRef.current.map((q) => q.sense.id) : []
      );

      const params = new URLSearchParams();
      params.set("session", useSession.id);
      if (slugParam) params.set("slug", slugParam);
      if (senseIdParam) params.set("senseId", senseIdParam);
      if (tagParam) params.set("tag", tagParam);
      if (posParam) params.set("pos", posParam);
      if (masteryParam) params.set("mastery", masteryParam);
      if (useCram) params.set("cram", "1");
      if (usePractice) params.set("mode", "practice");
      if (useExtra > 0) params.set("extraNew", String(useExtra));
      if (excluded.size > 0) {
        params.set("exclude", Array.from(excluded).join(","));
      }
      if (queuedAtRequest.size > 0) {
        params.set("queued", Array.from(queuedAtRequest).join(","));
      }

      try {
        const data = await apiFetchJson<{
          queue?: ApiQueueItem[];
          siblingsBySlug?: Record<string, SiblingSense[]>;
          summary?: ReviewSummary | null;
        }>(`/api/review?${params.toString()}`, { signal: controller.signal });
        if (seq !== requestSeqRef.current) return;

        const incoming = hydrateQueueSiblings(
          data.queue ?? [],
          data.siblingsBySlug
        );
        if (opts?.append) {
          const liveQueue = queueRef.current;
          const seen = new Set(liveQueue.map((q) => q.sense.id));
          const uniqueIncoming = incoming.filter((q) => !seen.has(q.sense.id));
          const mergedLength = liveQueue.length + uniqueIncoming.length;
          if (uniqueIncoming.length > 0) {
            setQueue((prev) => {
              const prevSeen = new Set(prev.map((q) => q.sense.id));
              return [
                ...prev,
                ...uniqueIncoming.filter((q) => !prevSeen.has(q.sense.id)),
              ];
            });
          }
          if (data.summary) {
            const nextTotalRemaining = computeRemainingAfterAppend({
              currentQueueIds: liveQueue.map((q) => q.sense.id),
              excludedAtRequest: queuedAtRequest,
              mergedQueueLength: mergedLength,
              serverRemaining: data.summary.totalQueueRemaining,
            });
            setSummary({
              ...data.summary,
              totalQueueRemaining: nextTotalRemaining,
            });
          }
        } else {
          setQueue(incoming);
          setRevealed(false);
          setShowSiblings(false);
          cardShownAtRef.current = Date.now();
          setSummary(data.summary ?? null);
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setError(
            err instanceof Error
              ? err.message
              : "No se pudo cargar la sesión de repaso."
          );
        }
      } finally {
        if (opts?.append) {
          if (appendAbortRef.current === controller) {
            topUpRef.current = false;
          }
        } else if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      cramMode,
      extraNew,
      masteryParam,
      posParam,
      practiceMode,
      senseIdParam,
      slugParam,
      tagParam,
    ]
  );

  const latestFetchRef = useRef(fetchQueue);
  latestFetchRef.current = fetchQueue;

  useEffect(() => {
    const fresh = loadOrCreateSession(scopeKey);
    const initialExtra = practiceMode ? 0 : fresh.extraNew;
    setSessionState(fresh);
    setExtraNew(initialExtra);
    setUndoState(null);
    latestFetchRef.current({
      cram: cramMode,
      practice: practiceMode,
      extra: initialExtra,
      sessionOverride: fresh,
    });

    function onSettingsUpdated() {
      latestFetchRef.current();
    }
    window.addEventListener("lexicon-settings-updated", onSettingsUpdated);
    return () => {
      window.removeEventListener("lexicon-settings-updated", onSettingsUpdated);
      abortRef.current?.abort();
      appendAbortRef.current?.abort();
    };
  }, [cramMode, practiceMode, scopeKey]);

  // Top-up silencioso si quedan tarjetas en servidor y la cola local baja de 10
  useEffect(() => {
    if (
      !shouldTriggerQueueTopUp({
        loading,
        practiceMode,
        hasTargetedFilter: hasSingleTarget,
        topUpInFlight: topUpRef.current,
        localQueueLength: queue.length,
        totalQueueRemaining: summary?.totalQueueRemaining ?? 0,
        threshold: 10,
      })
    ) {
      return;
    }
    topUpRef.current = true;
    latestFetchRef.current({ append: true });
  }, [
    hasSingleTarget,
    loading,
    practiceMode,
    queue.length,
    summary?.totalQueueRemaining,
  ]);

  const handlePlayWord = useCallback(async () => {
    if (!current) return;
    setAudioFeedback(null);
    const res = await playHeadwordAudio(current.entry.term, current.entry.slug, {
      toggle: true,
    });
    if (res.source === "none") {
      setAudioFeedback(
        "Audio de palabra no disponible offline; puedes escucharla en YouGlish."
      );
    }
  }, [current]);

  const handlePlaySentence = useCallback(
    async (rate = 1.0, toggle = true) => {
      if (!current) return;
      setAudioFeedback(null);
      const res = await playSentenceAudio(current.sense.id, rate, { toggle });
      if (res.source === "none") {
        setAudioFeedback("Audio de esta oración aún no disponible.");
      }
    },
    [current]
  );

  const handleShadowing = useCallback(async () => {
    if (!current) return;
    setAudioFeedback(null);
    const res = await playShadowingSequence(current.sense.id, 1500);
    if (res.source === "none") {
      setAudioFeedback("Audio de esta oración aún no disponible para shadowing.");
    }
  }, [current]);

  const handleNextPractice = useCallback(() => {
    if (!current) return;
    pendingReviewRef.current = null;
    setPostFailure(null);
    setQueue((prev) => prev.slice(1));
    updateSession((s) => ({
      ...s,
      counters: { ...s.counters, reviewed: s.counters.reviewed + 1 },
    }));
    setRevealed(false);
    setShowSiblings(false);
    setAudioFeedback(null);
    cardShownAtRef.current = Date.now();
  }, [current, updateSession]);

  const handleSwapCard = useCallback(async () => {
    if (!current || swapping || submitting) return;
    setSwapping(true);
    setPostError(null);
    setPostFailure(null);
    setActionNotice(null);

    const excluded = new Set([
      ...queue.map((q) => q.sense.id),
      ...sessionRef.current.skippedIds,
      ...sessionRef.current.swappedIds,
    ]);

    const params = new URLSearchParams();
    params.set("session", sessionRef.current.id);
    params.set("swap", "1");
    params.set("limit", "1");
    if (slugParam) params.set("slug", slugParam);
    if (senseIdParam) params.set("senseId", senseIdParam);
    if (tagParam) params.set("tag", tagParam);
    if (posParam) params.set("pos", posParam);
    if (masteryParam) params.set("mastery", masteryParam);
    if (cramMode) params.set("cram", "1");
    if (practiceMode) params.set("mode", "practice");
    if (extraNew > 0) params.set("extraNew", String(extraNew));
    params.set("exclude", Array.from(excluded).join(","));

    try {
      const data = await apiFetchJson<{
        queue?: ApiQueueItem[];
        siblingsBySlug?: Record<string, SiblingSense[]>;
      }>(`/api/review?${params.toString()}`);
      const hydrated = hydrateQueueSiblings(
        data.queue ?? [],
        data.siblingsBySlug
      );
      const replacement = hydrated[0];
      if (!replacement) {
        setActionNotice("No hay otra tarjeta distinta disponible para cambiar.");
        return;
      }
      const oldId = current.sense.id;
      pendingReviewRef.current = null;
      setQueue((prev) => [replacement, ...prev.slice(1)]);
      updateSession((s) => ({
        ...s,
        swappedIds: [...s.swappedIds, oldId],
        counters: { ...s.counters, swapped: s.counters.swapped + 1 },
      }));
      setRevealed(false);
      setShowSiblings(false);
      setAudioFeedback(null);
      cardShownAtRef.current = Date.now();
    } catch (err) {
      setPostError(
        err instanceof Error ? err.message : "No se pudo cambiar la tarjeta."
      );
    } finally {
      setSwapping(false);
    }
  }, [
    cramMode,
    current,
    extraNew,
    masteryParam,
    posParam,
    practiceMode,
    queue,
    senseIdParam,
    slugParam,
    submitting,
    swapping,
    tagParam,
    updateSession,
  ]);

  const handleSkipCard = useCallback(async () => {
    if (!current || submitting || swapping) return;
    setPostError(null);
    setPostFailure(null);
    setActionNotice(null);

    if (practiceMode) {
      pendingReviewRef.current = null;
      setQueue((prev) => prev.slice(1));
      updateSession((s) => ({
        ...s,
        skippedIds: [...s.skippedIds, current.sense.id],
        counters: { ...s.counters, skipped: s.counters.skipped + 1 },
      }));
      setRevealed(false);
      setShowSiblings(false);
      cardShownAtRef.current = Date.now();
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetchJson<{
        ok: boolean;
        skipCount: number;
        remainingSkips: number;
      }>("/api/review/skip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ senseId: current.sense.id }),
      });

      const skippedId = current.sense.id;
      const nextQueueLength = Math.max(0, queueRef.current.length - 1);
      pendingReviewRef.current = null;
      setQueue((prev) => prev.slice(1));
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              totalQueueRemaining: computeRemainingAfterSkip(
                prev.totalQueueRemaining,
                nextQueueLength
              ),
            }
          : prev
      );
      updateSession((s) => ({
        ...s,
        skippedIds: [...s.skippedIds, skippedId],
        counters: { ...s.counters, skipped: s.counters.skipped + 1 },
      }));
      setRevealed(false);
      setShowSiblings(false);
      setAudioFeedback(null);
      cardShownAtRef.current = Date.now();
      setActionNotice(
        `Saltada (${res.skipCount}/3 seguidas). Volverá en una próxima sesión.`
      );
    } catch (err) {
      setActionNotice(
        err instanceof Error ? err.message : "No se pudo saltar la tarjeta."
      );
    } finally {
      setSubmitting(false);
    }
  }, [current, practiceMode, submitting, swapping, updateSession]);

  const handleRate = useCallback(
    async (rating: 1 | 2 | 3 | 4) => {
      if (!current || submitting || practiceMode) return;
      setSubmitting(true);
      setPostError(null);
      setPostFailure(null);
      setActionNotice(null);

      const ratedCard = current;
      const attempt = resolvePendingReviewAttempt(pendingReviewRef.current, {
        senseId: ratedCard.sense.id,
        rating,
        durationMs: Date.now() - cardShownAtRef.current,
        generateId: createUuid,
      });
      pendingReviewRef.current = attempt;

      try {
        const res = await apiFetchJson<{
          ok: boolean;
          deduplicated?: boolean;
          appliedRating?: 1 | 2 | 3 | 4;
          logId: number;
          ratings: RatingOption[];
          againCountInSession: number;
        }>("/api/review", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            senseId: attempt.senseId,
            rating: attempt.rating,
            durationMs: attempt.durationMs,
            sessionId: sessionRef.current.id,
            clientReviewId: attempt.clientReviewId,
          }),
        });

        pendingReviewRef.current = null;
        const effectiveRating = res.appliedRating ?? attempt.rating;
        const rest = queue.slice(1);
        const sessionMode = summary?.sessionMode ?? "varied";
        const maxAgain = summary?.maxAgainPerSession ?? 2;
        const againGap = summary?.againGapCards ?? 4;

        let nextQueue = rest;
        let postponedMaxAgain = false;
        let reInserted = false;

        const updatedCard: QueueItem = {
          ...ratedCard,
          sense: {
            ...ratedCard.sense,
            skipCount: 0,
            againUsedInSession: res.againCountInSession,
          },
          ratings: res.ratings.length > 0 ? res.ratings : ratedCard.ratings,
        };

        if (effectiveRating === 1) {
          if (sessionMode === "varied" && !hasSingleTarget && !cramMode) {
            if (res.againCountInSession < maxAgain) {
              nextQueue = insertAgainCard(rest, updatedCard, againGap);
              reInserted = true;
            } else {
              postponedMaxAgain = true;
              setActionNotice(
                `Alcanzaste el máximo de ${maxAgain} «Otra vez» en esta sesión; queda para la próxima.`
              );
            }
          } else if (sessionMode === "standard" && !hasSingleTarget) {
            nextQueue = insertAgainCard(rest, updatedCard, 4);
            reInserted = true;
          }
        }

        if (res.deduplicated && !postponedMaxAgain) {
          setActionNotice(
            "La calificación anterior ya se había guardado; sincronizada sin duplicar."
          );
        }

        setQueue(nextQueue);
        setRevealed(false);
        setShowSiblings(false);
        setAudioFeedback(null);
        cardShownAtRef.current = Date.now();

        updateSession((s) => ({
          ...s,
          counters: {
            ...s.counters,
            reviewed: s.counters.reviewed + 1,
            again: s.counters.again + (effectiveRating === 1 ? 1 : 0),
            hard: s.counters.hard + (effectiveRating === 2 ? 1 : 0),
            good: s.counters.good + (effectiveRating === 3 ? 1 : 0),
            easy: s.counters.easy + (effectiveRating === 4 ? 1 : 0),
            postponedMaxAgain:
              s.counters.postponedMaxAgain + (postponedMaxAgain ? 1 : 0),
          },
        }));

        const consumedNewCard =
          ratedCard.sense.fsrsState === 0 && !res.deduplicated;
        setSummary((prev) =>
          prev
            ? {
                ...prev,
                reviewedToday: prev.reviewedToday + 1,
                totalNewLeft: Math.max(
                  0,
                  prev.totalNewLeft - (consumedNewCard ? 1 : 0)
                ),
                totalQueueRemaining: computeRemainingAfterRate(
                  prev.totalQueueRemaining,
                  nextQueue.length,
                  reInserted
                ),
              }
            : prev
        );

        setUndoState({
          logId: res.logId,
          clientReviewId: attempt.clientReviewId,
          card: ratedCard,
          rating: effectiveRating,
          wasPostponed: postponedMaxAgain,
        });
      } catch (err) {
        const failure = classifyReviewPostError(err, attempt);
        if (!failure.isAmbiguous) {
          pendingReviewRef.current = null;
        }
        setPostFailure(failure);
      } finally {
        setSubmitting(false);
      }
    },
    [
      cramMode,
      current,
      hasSingleTarget,
      practiceMode,
      queue,
      submitting,
      summary?.againGapCards,
      summary?.maxAgainPerSession,
      summary?.sessionMode,
      updateSession,
    ]
  );

  const handleHideCurrentSense = useCallback(async () => {
    if (!current || mutatingCardAction || submitting) return;
    setMutatingCardAction(true);
    setPostError(null);
    setPostFailure(null);
    try {
      await apiFetchJson("/api/library/senses", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "suspend",
          senseIds: [current.sense.id],
          suspended: true,
          reason: "too_easy",
        }),
      });
      const hiddenId = current.sense.id;
      const nextQueueLength = Math.max(0, queueRef.current.length - 1);
      pendingReviewRef.current = null;
      setCardMenuOpen(false);
      setConfirmHideCurrent(false);
      setQueue((prev) => prev.filter((q) => q.sense.id !== hiddenId));
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              totalQueueRemaining: computeRemainingAfterSkip(
                prev.totalQueueRemaining,
                nextQueueLength
              ),
            }
          : prev
      );
      setRevealed(false);
      setShowSiblings(false);
      setAudioFeedback(null);
      cardShownAtRef.current = Date.now();
      setActionNotice(
        "Uso ocultado de tus repasos diarios (puedes restaurarlo en Biblioteca)."
      );
    } catch (err) {
      setCardMenuOpen(false);
      setConfirmHideCurrent(false);
      setActionNotice(
        err instanceof Error ? err.message : "No se pudo ocultar este uso."
      );
    } finally {
      setMutatingCardAction(false);
    }
  }, [current, mutatingCardAction, submitting]);

  const handleToggleDeleteCurrent = useCallback(async () => {
    if (!current || mutatingCardAction || submitting) return;
    const slug = current.entry.slug;
    const nextValue = !current.entry.deleteCandidate;
    setMutatingCardAction(true);
    try {
      await apiFetchJson("/api/library/senses", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_candidate",
          entrySlug: slug,
          deleteCandidate: nextValue,
        }),
      });
      setQueue((prev) =>
        prev.map((item) =>
          item.entry.slug === slug
            ? { ...item, entry: { ...item.entry, deleteCandidate: nextValue } }
            : item
        )
      );
      setCardMenuOpen(false);
      setConfirmHideCurrent(false);
      setActionNotice(
        nextValue
          ? `«${current.entry.term}» marcada como candidata a borrar.`
          : `«${current.entry.term}» quitada de candidatas a borrar.`
      );
    } catch (err) {
      setCardMenuOpen(false);
      setConfirmHideCurrent(false);
      setActionNotice(
        err instanceof Error ? err.message : "No se pudo actualizar la marca."
      );
    } finally {
      setMutatingCardAction(false);
    }
  }, [current, mutatingCardAction, submitting]);

  const handleClozeSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      if (!current || !effectiveCloze) return;
      const trimmed = clozeInput.trim();
      if (trimmed) {
        setClozeResult(compareClozeAnswer(trimmed, clozeTargets));
      } else {
        setClozeResult(null);
      }
      clozeInputRef.current?.blur();
      setRevealed(true);
    },
    [clozeInput, clozeTargets, current, effectiveCloze]
  );

  const handleUndo = useCallback(async () => {
    if (!undoState || undoing || submitting) return;
    setUndoing(true);
    setPostError(null);
    setPostFailure(null);
    try {
      const res = await apiFetchJson<{
        ok: boolean;
        restoredSenseId: string;
        ratings: RatingOption[];
      }>("/api/review/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          logId: undoState.logId,
          clientReviewId: undoState.clientReviewId,
        }),
      });

      const restoredCard: QueueItem = {
        ...undoState.card,
        ratings: res.ratings.length > 0 ? res.ratings : undoState.card.ratings,
      };
      const wasAlreadyInQueue = queueRef.current.some(
        (q) => q.sense.id === restoredCard.sense.id
      );
      const nextQueueLength = wasAlreadyInQueue
        ? queueRef.current.length
        : queueRef.current.length + 1;
      pendingReviewRef.current = null;
      setQueue((prev) => [
        restoredCard,
        ...prev.filter((q) => q.sense.id !== restoredCard.sense.id),
      ]);
      setRevealed(false);
      setShowSiblings(false);
      cardShownAtRef.current = Date.now();

      const revertedRating = undoState.rating;
      const revertedPostponed = undoState.wasPostponed;
      const restoredNewCard = restoredCard.sense.fsrsState === 0;
      updateSession((s) => ({
        ...s,
        counters: {
          ...s.counters,
          reviewed: Math.max(0, s.counters.reviewed - 1),
          again: Math.max(0, s.counters.again - (revertedRating === 1 ? 1 : 0)),
          hard: Math.max(0, s.counters.hard - (revertedRating === 2 ? 1 : 0)),
          good: Math.max(0, s.counters.good - (revertedRating === 3 ? 1 : 0)),
          easy: Math.max(0, s.counters.easy - (revertedRating === 4 ? 1 : 0)),
          postponedMaxAgain: Math.max(
            0,
            s.counters.postponedMaxAgain - (revertedPostponed ? 1 : 0)
          ),
        },
      }));
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              reviewedToday: Math.max(0, prev.reviewedToday - 1),
              totalNewLeft: prev.totalNewLeft + (restoredNewCard ? 1 : 0),
              totalQueueRemaining: computeRemainingAfterUndo(
                prev.totalQueueRemaining,
                nextQueueLength,
                wasAlreadyInQueue
              ),
            }
          : prev
      );
      setUndoState(null);
      setActionNotice("Calificación revertida.");
    } catch (err) {
      setPostError(
        err instanceof Error ? err.message : "No se pudo deshacer la calificación."
      );
    } finally {
      setUndoing(false);
    }
  }, [submitting, undoState, undoing, updateSession]);

  const startFreshSession = useCallback(() => {
    const fresh = loadOrCreateSession(scopeKey, true);
    setSessionState(fresh);
    setUndoState(null);
    setExtraNew(0);
    fetchQueue({
      cram: cramMode,
      practice: practiceMode,
      extra: 0,
      sessionOverride: fresh,
    });
  }, [cramMode, fetchQueue, practiceMode, scopeKey]);

  const ratingButtonsMode: RatingButtonsMode =
    summary?.ratingButtons === 2 ? 2 : 4;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if (e.key === "Escape") {
        if (cardMenuOpen) {
          setCardMenuOpen(false);
          setConfirmHideCurrent(false);
          return;
        }
        if (showShortcuts) {
          setShowShortcuts(false);
          return;
        }
        if (zenMode) {
          setZenMode(false);
          return;
        }
      }
      if (submitting || undoing || lookupCapture || showShortcuts) return;
      if (document.querySelector('[role="dialog"]')) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }

      if (e.key === "?") {
        e.preventDefault();
        setShowShortcuts(true);
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === "f") {
        e.preventDefault();
        setZenMode((v) => !v);
        return;
      }

      if ((lower === "z" || lower === "u") && undoState) {
        e.preventDefault();
        handleUndo();
        return;
      }

      if (!current) return;

      if (e.code === "Space") {
        e.preventDefault();
        if (!revealed) {
          setRevealed(true);
        } else if (practiceMode) {
          handleNextPractice();
        }
      } else if (e.key === "Enter" && practiceMode && revealed) {
        e.preventDefault();
        handleNextPractice();
      } else if (lower === "h" && effectiveCloze && !revealed) {
        e.preventDefault();
        setClozeShowHint((v) => !v);
      } else if (lower === "t" && effectiveListening && !revealed) {
        e.preventDefault();
        setListeningTextPeek((v) => !v);
      } else if (
        lower === "a" &&
        (revealed || (!effectiveCloze && !effectiveListening))
      ) {
        handlePlayWord();
      } else if (
        lower === "s" &&
        hasSentenceAudio &&
        (revealed || !effectiveCloze)
      ) {
        handlePlaySentence(1.0);
      } else if (
        lower === "r" &&
        hasSentenceAudio &&
        (revealed || !effectiveCloze)
      ) {
        e.preventDefault();
        handlePlaySentence(1.0, false);
      } else if (
        lower === "d" &&
        hasSentenceAudio &&
        (revealed || !effectiveCloze)
      ) {
        handlePlaySentence(0.78);
      } else if (
        lower === "l" &&
        hasSentenceAudio &&
        (revealed || !effectiveCloze)
      ) {
        e.preventDefault();
        handleShadowing();
      } else if (!practiceMode && revealed) {
        if (ratingButtonsMode === 2) {
          if (e.key === "1" || e.key === "ArrowLeft") {
            e.preventDefault();
            handleRate(1);
          } else if (
            e.key === "2" ||
            e.key === "3" ||
            e.key === "ArrowRight" ||
            e.key === "Enter"
          ) {
            e.preventDefault();
            handleRate(3);
          }
        } else if (["1", "2", "3", "4"].includes(e.key)) {
          handleRate(Number(e.key) as 1 | 2 | 3 | 4);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    cardMenuOpen,
    current,
    effectiveCloze,
    effectiveListening,
    handleNextPractice,
    handlePlaySentence,
    handlePlayWord,
    handleRate,
    handleShadowing,
    handleUndo,
    hasSentenceAudio,
    lookupCapture,
    practiceMode,
    ratingButtonsMode,
    revealed,
    showShortcuts,
    submitting,
    undoState,
    undoing,
    zenMode,
  ]);

  if (loading && !current) {
    return <ReviewCardSkeleton />;
  }

  if (error && !current) {
    return (
      <div className="mx-auto max-w-md card-elevated rounded-3xl p-8 text-center space-y-4 my-12">
        <p className="text-sm font-semibold text-rose-600 dark:text-rose-400">
          {error}
        </p>
        <button
          type="button"
          onClick={() => fetchQueue()}
          className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Reintentar
        </button>
      </div>
    );
  }

  const reviewedToday = summary?.reviewedToday ?? 0;
  const sessionDone = sessionState.counters.reviewed;
  const remainingInQueue = practiceMode
    ? queue.length
    : Math.max(queue.length, summary?.totalQueueRemaining ?? queue.length);
  const sessionTotal = Math.max(1, sessionDone + remainingInQueue);
  const progressPct = Math.min(
    100,
    Math.round((sessionDone / sessionTotal) * 100)
  );
  const maxAgain = summary?.maxAgainPerSession ?? 2;
  const currentAgainUsed = current?.sense.againUsedInSession ?? 0;
  const currentSkipCount = current?.sense.skipCount ?? 0;
  const canSkip = practiceMode || currentSkipCount < 3;

  const wordAudioPlaying = Boolean(
    current &&
      audioPlayback.playing &&
      audioPlayback.activeKey === `term:${current.entry.slug}`
  );
  const sentence1xPlaying = Boolean(
    current &&
      audioPlayback.playing &&
      audioPlayback.activeKey === `sentence:${current.sense.id}:1`
  );
  const sentenceSlowPlaying = Boolean(
    current &&
      audioPlayback.playing &&
      audioPlayback.activeKey === `sentence:${current.sense.id}:0.78`
  );
  const shadowingPlaying = Boolean(
    current &&
      audioPlayback.playing &&
      audioPlayback.activeKey === `shadowing:${current.sense.id}`
  );

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      {zenMode ? (
        <>
          <div
            role="progressbar"
            aria-valuenow={progressPct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Progreso de la sesión"
            className="fixed top-0 left-0 right-0 z-40 h-0.5 bg-[var(--surface-muted)]"
          >
            <div
              className="h-full bg-amber-500 transition-all duration-300 ease-out"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 text-[var(--text-muted)] tabular-nums">
              <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
                <Flame className="h-3.5 w-3.5 text-amber-500" />
                {reviewedToday}
              </span>
              <span>·</span>
              <span>{remainingInQueue} en cola</span>
              {studyMode !== "reading" && (
                <>
                  <span>·</span>
                  <span className="font-medium text-amber-700 dark:text-amber-300">
                    {studyMode === "cloze" ? "Cloze" : "Oído"}
                  </span>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={() => setZenMode(false)}
              title="Salir del modo enfoque (F o Esc)"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
            >
              <Minimize2 className="h-3.5 w-3.5" />
              <span>Salir de enfoque</span>
              <KeyCap>F</KeyCap>
            </button>
          </div>
        </>
      ) : (
        /* Progress & Stats Strip */
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2 sm:gap-3 tabular-nums">
              <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
                <Flame className="h-3.5 w-3.5 text-amber-500" />
                {reviewedToday} hoy
              </span>
              <span className="text-[var(--text-muted)]">·</span>
              {practiceMode ? (
                <span className="font-medium text-sky-700 dark:text-sky-300">
                  Modo práctica ({remainingInQueue} restantes · no altera FSRS)
                </span>
              ) : (
                <span className="text-[var(--text-muted)]">
                  {remainingInQueue} en cola ·{" "}
                  {summary?.sessionMode === "varied"
                    ? "Sesión variada"
                    : "Anki estándar"}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Selector de modo activo: Lectura | Cloze | Oído */}
              <div
                role="group"
                aria-label="Modo de estudio"
                className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] p-0.5"
              >
                {(
                  [
                    { id: "reading", label: "Lectura", icon: Eye },
                    { id: "cloze", label: "Cloze", icon: TextCursorInput },
                    { id: "listening", label: "Oído", icon: Headphones },
                  ] as const
                ).map(({ id, label, icon: Icon }) => {
                  const active = studyMode === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectStudyMode(id)}
                      className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-all ${
                        active
                          ? "bg-[var(--surface)] text-[var(--text)] shadow-sm"
                          : "text-[var(--text-muted)] hover:text-[var(--text)]"
                      }`}
                    >
                      <Icon
                        className={`h-3 w-3 ${
                          active ? "text-amber-600 dark:text-amber-400" : ""
                        }`}
                      />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => setZenMode(true)}
                title="Modo enfoque / Zen (F)"
                aria-label="Activar modo enfoque"
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
              >
                <Maximize2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Enfoque</span>
              </button>

              <button
                type="button"
                onClick={() => setShowShortcuts(true)}
                title="Ver atajos de teclado (?)"
                aria-label="Ver atajos de teclado"
                className="hidden md:inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
              >
                <HelpCircle className="h-3.5 w-3.5" />
                <span className="font-mono">?</span>
              </button>
              {hasTargetedFilter && !practiceMode && activeFilterChips.length === 0 && (
                <span className="rounded-md bg-amber-500/10 border border-amber-500/25 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  Repaso dirigido (sí programa)
                </span>
              )}
              {(hasTargetedFilter || practiceMode || cramMode) && (
                <Link
                  href="/review"
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
                >
                  {practiceMode ? "Salir de práctica ×" : "Salir de filtro ×"}
                </Link>
              )}
            </div>
          </div>

          {activeFilterChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-[var(--text-muted)]">Filtro activo:</span>
              {activeFilterChips.map((chip) => (
                <span
                  key={chip}
                  className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 font-medium text-amber-800 dark:text-amber-300"
                >
                  {chip}
                </span>
              ))}
            </div>
          )}

          <div
            role="progressbar"
            aria-valuenow={progressPct}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]"
          >
            <div
              className="h-full rounded-full bg-amber-500 transition-all duration-300 ease-out"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Floating feedback / Undo toast with smooth enter and exit */}
      <div
        aria-live="polite"
        aria-hidden={!(undoState || actionNotice)}
        className={`fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-40 w-max max-w-[calc(100vw-2rem)] transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          undoState || actionNotice
            ? "opacity-100 translate-y-0 scale-100"
            : "opacity-0 translate-y-3 scale-95 pointer-events-none"
        }`}
      >
        <div className="flex items-center gap-3 rounded-full border border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur-md px-4 py-2 text-xs shadow-xl">
          <span className="text-[var(--text)] font-medium truncate">
            {actionNotice ?? (undoState ? "Calificación guardada" : toastSnapshot.text)}
          </span>
          {(undoState || toastSnapshot.showUndo) && (
            <button
              type="button"
              disabled={undoing || !undoState}
              tabIndex={undoState ? 0 : -1}
              onClick={handleUndo}
              className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300 hover:bg-amber-500/25 disabled:opacity-50 transition-colors"
            >
              <Undo2 className="h-3 w-3" />
              Deshacer
            </button>
          )}
        </div>
      </div>

      {!current ? (
        <div className="card-elevated animate-reveal rounded-3xl p-7 sm:p-10 text-center space-y-5">
          <div className="mx-auto inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/25">
            <CheckCircle2 className="h-7 w-7" />
          </div>
          <div className="space-y-2 max-w-md mx-auto">
            <h2 className="text-2xl font-bold tracking-tight">
              {practiceMode ? "¡Práctica completada!" : "¡Sesión completada!"}
            </h2>
            <p className="text-sm text-[var(--text-muted)]">
              {practiceMode ? (
                <>
                  Repasaste <strong>{sessionDone}</strong> tarjeta
                  {sessionDone === 1 ? "" : "s"} sin modificar tu programación
                  FSRS.
                </>
              ) : (
                <>
                  Revisaste <strong>{sessionDone}</strong> en esta sesión (
                  <strong>{reviewedToday}</strong> hoy). Quedan{" "}
                  <strong>{summary?.totalNewLeft ?? 0}</strong> oraciones nuevas
                  en tu biblioteca.
                </>
              )}
            </p>
          </div>

          {sessionDone > 0 && !practiceMode && (
            <div className="flex flex-wrap items-center justify-center gap-2 text-[11px]">
              <span className="rounded-lg bg-rose-500/10 px-2.5 py-1 font-medium text-rose-700 dark:text-rose-300">
                Otra vez: {sessionState.counters.again}
              </span>
              <span className="rounded-lg bg-amber-500/10 px-2.5 py-1 font-medium text-amber-700 dark:text-amber-300">
                Difícil: {sessionState.counters.hard}
              </span>
              <span className="rounded-lg bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-700 dark:text-emerald-300">
                Bien: {sessionState.counters.good}
              </span>
              <span className="rounded-lg bg-sky-500/10 px-2.5 py-1 font-medium text-sky-700 dark:text-sky-300">
                Fácil: {sessionState.counters.easy}
              </span>
              {sessionState.counters.postponedMaxAgain > 0 && (
                <span className="rounded-lg bg-[var(--surface-muted)] px-2.5 py-1 text-[var(--text-muted)]">
                  Para próxima sesión (máx. Otra vez):{" "}
                  {sessionState.counters.postponedMaxAgain}
                </span>
              )}
              {sessionState.counters.skipped > 0 && (
                <span className="rounded-lg bg-[var(--surface-muted)] px-2.5 py-1 text-[var(--text-muted)]">
                  Saltadas: {sessionState.counters.skipped}
                </span>
              )}
              {sessionState.counters.swapped > 0 && (
                <span className="rounded-lg bg-[var(--surface-muted)] px-2.5 py-1 text-[var(--text-muted)]">
                  Cambiadas: {sessionState.counters.swapped}
                </span>
              )}
            </div>
          )}

          <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center justify-center gap-2.5 pt-2">
            {(summary?.totalNewLeft ?? 0) > 0 && !practiceMode && (
              <button
                type="button"
                onClick={() => {
                  const nextExtra = Math.min(100, extraNew + 10);
                  setExtraNew(nextExtra);
                  updateSession((s) => ({
                    ...s,
                    extraNew: nextExtra,
                  }));
                  fetchQueue({ extra: nextExtra });
                }}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all"
              >
                <Plus className="h-4 w-4" />
                Estudiar +10 nuevas
              </button>
            )}
            <button
              type="button"
              onClick={startFreshSession}
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm font-medium hover:border-amber-500/50 transition-colors"
            >
              <RefreshCw className="h-4 w-4" />
              Nueva sesión
            </button>
            <button
              type="button"
              onClick={() => {
                if (practiceMode) {
                  startFreshSession();
                } else {
                  router.push(
                    buildPracticeReviewHref(slugParam, senseIdParam, {
                      tag: tagParam,
                      pos: posParam,
                      mastery: masteryParam,
                    })
                  );
                }
              }}
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-4 py-2.5 text-sm font-medium hover:border-amber-500/50 transition-colors"
            >
              <RotateCcw className="h-4 w-4" />
              {practiceMode ? "Practicar otra ronda" : "Modo práctica libre"}
            </button>
            <Link
              href="/stats"
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--border)] px-4 py-2.5 text-sm font-medium text-[var(--text-muted)] hover:text-[var(--text)]"
            >
              Estadísticas
            </Link>
          </div>
        </div>
      ) : (
        <div
          key={current.sense.id}
          className="card-elevated animate-reveal rounded-3xl"
        >
          {/* Responsive Card Header */}
          <div className="flex flex-col gap-3 border-b border-[var(--border)] px-5 sm:px-8 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {revealed || (!effectiveCloze && !effectiveListening && !listeningCheckingAudio) ? (
                  <span className="text-base font-bold tracking-tight">
                    {current.entry.term}
                  </span>
                ) : (
                  <span className="text-sm font-semibold tracking-tight text-[var(--text-muted)]">
                    {effectiveCloze ? "Completa el hueco" : "Escucha y recuerda"}
                  </span>
                )}
                <span className="rounded-md bg-[var(--surface-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                  {current.entry.pos}
                </span>
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                    STATE_BADGE[current.sense.fsrsState]?.cls ?? ""
                  }`}
                >
                  {STATE_BADGE[current.sense.fsrsState]?.label ?? "Tarjeta"}
                </span>
                {currentAgainUsed > 0 && summary?.sessionMode === "varied" && (
                  <span className="rounded-full bg-rose-500/10 border border-rose-500/25 px-2 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                    Otra vez {currentAgainUsed}/{maxAgain}
                  </span>
                )}
                {current.entry.deleteCandidate && (
                  <span className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                    Para borrar
                  </span>
                )}
              </div>

              {/* Dos botones sutiles: Cambiar y Saltar */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={swapping || submitting}
                  onClick={handleSwapCard}
                  title="Cambiar por otra tarjeta aleatoria de tu banco"
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] transition-colors disabled:opacity-45"
                >
                  <Shuffle className={`h-3 w-3 ${swapping ? "animate-spin" : ""}`} />
                  Cambiar
                </button>
                <button
                  type="button"
                  disabled={!canSkip || submitting || swapping}
                  onClick={handleSkipCard}
                  title={
                    canSkip
                      ? `Quitar de esta sesión (${currentSkipCount}/3 saltos seguidos)`
                      : "Ya la saltaste 3 veces seguidas; califícala o usa Cambiar"
                  }
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] transition-colors disabled:opacity-40"
                >
                  <SkipForward className="h-3 w-3" />
                  Saltar{!practiceMode && currentSkipCount > 0 ? ` (${currentSkipCount}/3)` : ""}
                </button>

                <div ref={cardMenuRef} className="relative">
                  <button
                    type="button"
                    aria-label="Más acciones sobre esta tarjeta"
                    aria-haspopup="menu"
                    aria-expanded={cardMenuOpen}
                    onClick={() => {
                      setCardMenuOpen((v) => !v);
                      setConfirmHideCurrent(false);
                    }}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] transition-colors"
                    title="Más acciones"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>

                  {cardMenuOpen && (
                    <div
                      role="menu"
                      aria-label="Acciones de la tarjeta"
                      className="card-elevated animate-reveal absolute right-0 top-9 z-30 w-60 rounded-2xl p-1.5 shadow-xl text-xs"
                    >
                      {confirmHideCurrent ? (
                        <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-2.5 space-y-2">
                          <p className="text-[11px] leading-snug text-[var(--text)]">
                            ¿Ocultar este uso de tus repasos diarios? (Restaurable en Biblioteca)
                          </p>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setConfirmHideCurrent(false)}
                              className="rounded-lg border border-[var(--border)] px-2 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text)]"
                            >
                              Cancelar
                            </button>
                            <button
                              type="button"
                              disabled={mutatingCardAction}
                              onClick={handleHideCurrentSense}
                              className="rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                            >
                              {mutatingCardAction ? "Ocultando..." : "Sí, ocultar"}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => setConfirmHideCurrent(true)}
                          className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[var(--text)] hover:bg-[var(--surface-muted)] transition-colors"
                        >
                          <Archive className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span>Ya la domino / Ocultar</span>
                        </button>
                      )}

                      <button
                        type="button"
                        role="menuitem"
                        disabled={mutatingCardAction}
                        onClick={handleToggleDeleteCurrent}
                        className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[var(--text)] hover:bg-[var(--surface-muted)] transition-colors disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                        <span>
                          {current.entry.deleteCandidate
                            ? "Quitar de borrar"
                            : "Marcar candidata a borrar"}
                        </span>
                      </button>

                      <Link
                        href={`/library?slug=${encodeURIComponent(current.entry.slug)}`}
                        role="menuitem"
                        onClick={() => setCardMenuOpen(false)}
                        className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[var(--text)] hover:bg-[var(--surface-muted)] transition-colors"
                      >
                        <BookOpen className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                        <span>Abrir en Biblioteca</span>
                      </Link>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {(revealed || (!effectiveCloze && !effectiveListening && !listeningCheckingAudio)) && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={wordAudioPlaying}
                onClick={handlePlayWord}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap ${
                  wordAudioPlaying
                    ? "bg-amber-500/20 text-amber-800 dark:text-amber-200 ring-1 ring-amber-500/40"
                    : "bg-[var(--surface-muted)] text-[var(--text)] hover:bg-amber-500/15 hover:text-amber-800 dark:hover:text-amber-300"
                }`}
                title="Escuchar o pausar palabra (A)"
              >
                <KeyCap>A</KeyCap>
                {wordAudioPlaying ? (
                  <AudioEqBars />
                ) : (
                  <Volume2 className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                )}
                Palabra
              </button>
              {hasSentenceAudio && (
                <>
                  <button
                    type="button"
                    aria-pressed={sentence1xPlaying}
                    onClick={() => handlePlaySentence(1.0)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap ${
                      sentence1xPlaying
                        ? "bg-sky-500/20 text-sky-800 dark:text-sky-200 ring-1 ring-sky-500/40"
                        : "bg-[var(--surface-muted)] text-[var(--text)] hover:bg-sky-500/15 hover:text-sky-800 dark:hover:text-sky-300"
                    }`}
                    title="Escuchar o pausar oración completa (S · R para repetir)"
                  >
                    <KeyCap>S</KeyCap>
                    {sentence1xPlaying ? (
                      <AudioEqBars />
                    ) : (
                      <Volume2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    )}
                    Oración
                  </button>
                  <button
                    type="button"
                    aria-pressed={sentenceSlowPlaying}
                    onClick={() => handlePlaySentence(0.78)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap ${
                      sentenceSlowPlaying
                        ? "bg-sky-500/20 text-sky-800 dark:text-sky-200 ring-1 ring-sky-500/40"
                        : "bg-[var(--surface-muted)] text-[var(--text-muted)] hover:text-[var(--text)]"
                    }`}
                    title="Escuchar lento 0.78x (D)"
                  >
                    <KeyCap>D</KeyCap>
                    {sentenceSlowPlaying ? (
                      <AudioEqBars />
                    ) : (
                      <Gauge className="h-3.5 w-3.5" />
                    )}
                    0.8x
                  </button>
                  <button
                    type="button"
                    aria-pressed={shadowingPlaying}
                    onClick={handleShadowing}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap ${
                      shadowingPlaying
                        ? "bg-emerald-500/20 text-emerald-800 dark:text-emerald-200 ring-1 ring-emerald-500/40"
                        : "bg-[var(--surface-muted)] text-[var(--text-muted)] hover:text-[var(--text)]"
                    }`}
                    title="Shadowing: 1.0x → pausa 1.5s → 0.78x (L)"
                  >
                    <KeyCap>L</KeyCap>
                    {shadowingPlaying ? (
                      <AudioEqBars />
                    ) : (
                      <Repeat className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    )}
                    Shadowing
                  </button>
                </>
              )}
              <a
                href={buildYouGlishUrl(current.entry.term)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--surface-muted)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors whitespace-nowrap"
                title="Escuchar nativos reales en YouGlish"
              >
                YouGlish
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            )}
          </div>

          {/* Card Content */}
          <div className="px-5 sm:px-8 py-7 sm:py-9 space-y-6">
            {(revealed || (!effectiveCloze && !effectiveListening && !listeningCheckingAudio)) && (
              <div className="inline-flex w-fit max-w-full flex-wrap items-center gap-x-2.5 gap-y-1 rounded-xl bg-[var(--surface-muted)] px-3.5 py-2 text-xs">
                <span className="font-mono font-semibold text-amber-800 dark:text-amber-300">
                  {current.entry.pronunciationEs}
                </span>
                <span className="text-[var(--text-muted)]/40">·</span>
                <span className="font-mono text-[var(--text-muted)]">
                  {current.entry.ipa}
                </span>
              </div>
            )}

            {listeningFallbackToReading && !revealed && (
              <p className="text-[11px] text-[var(--text-muted)]">
                Esta oración aún no tiene MP3 neural; se muestra en modo Lectura.
              </p>
            )}

            {audioFeedback && (
              <p className="rounded-xl bg-[var(--surface-muted)] px-3.5 py-2 text-xs text-[var(--text-muted)]">
                {audioFeedback}
              </p>
            )}

            {listeningCheckingAudio && !revealed ? (
              <div className="flex items-center gap-2 py-8 text-sm text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin text-amber-500" />
                Preparando audio de la oración...
              </div>
            ) : effectiveListening && !revealed ? (
              <div className="space-y-5">
                <div className="rounded-2xl border border-sky-500/25 bg-sky-500/5 p-5 sm:p-6 space-y-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-sky-700 dark:text-sky-300">
                    <Headphones className="h-4 w-4" />
                    Escucha la oración y comprueba si entiendes la expresión
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      aria-pressed={sentence1xPlaying}
                      onClick={() => handlePlaySentence(1.0)}
                      className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-semibold active:scale-[0.98] transition-all ${
                        sentence1xPlaying
                          ? "bg-sky-500/25 border-sky-500/60 text-sky-900 dark:text-sky-100"
                          : "bg-sky-500/15 border-sky-500/35 text-sky-800 dark:text-sky-200 hover:bg-sky-500/25"
                      }`}
                    >
                      <KeyCap>S</KeyCap>
                      {sentence1xPlaying ? (
                        <AudioEqBars />
                      ) : (
                        <Volume2 className="h-4 w-4" />
                      )}
                      Escuchar
                    </button>
                    <button
                      type="button"
                      aria-pressed={sentenceSlowPlaying}
                      onClick={() => handlePlaySentence(0.78)}
                      className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-medium active:scale-[0.98] transition-all ${
                        sentenceSlowPlaying
                          ? "border-sky-500/50 bg-sky-500/15 text-sky-800 dark:text-sky-200"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:border-sky-500/40"
                      }`}
                    >
                      <KeyCap>D</KeyCap>
                      {sentenceSlowPlaying ? (
                        <AudioEqBars />
                      ) : (
                        <Gauge className="h-4 w-4 text-[var(--text-muted)]" />
                      )}
                      0.78x
                    </button>
                    <button
                      type="button"
                      aria-pressed={shadowingPlaying}
                      onClick={handleShadowing}
                      className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs font-medium active:scale-[0.98] transition-all ${
                        shadowingPlaying
                          ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:border-emerald-500/40"
                      }`}
                      title="Shadowing: 1.0x → pausa 1.5s → 0.78x (L)"
                    >
                      <KeyCap>L</KeyCap>
                      {shadowingPlaying ? (
                        <AudioEqBars />
                      ) : (
                        <Repeat className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      )}
                      Shadowing
                    </button>
                    <button
                      type="button"
                      onClick={() => setListeningTextPeek((v) => !v)}
                      className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3.5 py-2.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
                    >
                      <KeyCap>T</KeyCap>
                      <Eye className="h-3.5 w-3.5" />
                      {listeningTextPeek ? "Ocultar texto" : "Ver texto"}
                    </button>
                  </div>
                </div>

                {listeningTextPeek && (
                  <p
                    lang="en"
                    className="animate-reveal text-[clamp(1.25rem,2.2vw+0.85rem,1.75rem)] leading-[1.6] font-medium tracking-[-0.015em] break-words"
                  >
                    <RichText
                      text={current.sense.en}
                      interactive
                      enablePhraseSelection={Boolean(summary?.enablePhraseSelection)}
                      onWordClick={(w) => setLookupCapture({ word: w, isPhrase: false })}
                      onPhraseSelect={(phrase) =>
                        setLookupCapture({ word: phrase, isPhrase: true })
                      }
                    />
                  </p>
                )}
              </div>
            ) : effectiveCloze && !revealed ? (
              <div className="space-y-5">
                <p
                  lang="en"
                  className="text-[clamp(1.25rem,2.2vw+0.85rem,1.75rem)] leading-[1.7] font-medium tracking-[-0.015em] break-words"
                >
                  {clozeSegments.map((seg, segIdx) => {
                    const text = seg.tokens.map((t) => t.text).join("");
                    if (!seg.isBold) {
                      return <Fragment key={segIdx}>{text}</Fragment>;
                    }
                    const widthCh = buildClozeBlankWidthCh(text);
                    return (
                      <button
                        key={segIdx}
                        type="button"
                        onClick={() => clozeInputRef.current?.focus()}
                        style={{ minWidth: `${widthCh}ch` }}
                        aria-label="Hueco por completar"
                        className="mx-1 inline-flex items-center justify-center rounded-lg border-2 border-dashed border-amber-500/60 bg-amber-500/10 px-2.5 py-0.5 align-baseline text-base font-mono text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 transition-colors"
                      >
                        &nbsp;
                      </button>
                    );
                  })}
                </p>

                {clozeShowHint && (
                  <div className="animate-reveal flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs">
                    <Lightbulb className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span className="font-semibold text-[var(--text)]">
                      {current.sense.meaningEs}
                    </span>
                    <span className="font-mono text-amber-800 dark:text-amber-300">
                      ({buildClozeHint(clozeTargets)})
                    </span>
                  </div>
                )}

                <form
                  onSubmit={handleClozeSubmit}
                  className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
                >
                  <label htmlFor="cloze-recall-input" className="sr-only">
                    Escribe la palabra o expresión faltante
                  </label>
                  <input
                    id="cloze-recall-input"
                    ref={clozeInputRef}
                    type="text"
                    value={clozeInput}
                    onChange={(e) => setClozeInput(e.target.value)}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="Escribe la palabra o expresión (opcional)..."
                    className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-3.5 py-2.5 text-base sm:text-sm outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-500/15 transition-all"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setClozeShowHint((v) => !v)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] hover:border-amber-500/40 transition-colors"
                      title="Mostrar pista (H)"
                    >
                      <KeyCap>H</KeyCap>
                      <Lightbulb className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                      Pista
                    </button>
                    {clozeInput.trim().length > 0 && (
                      <button
                        type="submit"
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 transition-colors"
                      >
                        <Check className="h-3.5 w-3.5" />
                        Comprobar
                      </button>
                    )}
                  </div>
                </form>
              </div>
            ) : (
              <p
                lang="en"
                className="text-[clamp(1.25rem,2.2vw+0.85rem,1.75rem)] leading-[1.6] font-medium tracking-[-0.015em] break-words"
              >
                <RichText
                  text={current.sense.en}
                  interactive
                  enablePhraseSelection={Boolean(summary?.enablePhraseSelection)}
                  onWordClick={(w) => setLookupCapture({ word: w, isPhrase: false })}
                  onPhraseSelect={(phrase) =>
                    setLookupCapture({ word: phrase, isPhrase: true })
                  }
                />
              </p>
            )}

            {!revealed ? (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => {
                    if (effectiveCloze && clozeInput.trim()) {
                      setClozeResult(
                        compareClozeAnswer(clozeInput.trim(), clozeTargets)
                      );
                    }
                    setRevealed(true);
                  }}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2.5 rounded-xl bg-amber-500 px-6 py-3 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all shadow-sm"
                >
                  <Eye className="h-4 w-4" />
                  <span>Mostrar respuesta</span>
                  <kbd className="hidden md:inline-flex items-center justify-center px-1.5 h-5 rounded text-[10px] font-mono font-semibold border border-b-2 border-amber-700/30 bg-amber-400/50 text-slate-900">
                    Espacio
                  </kbd>
                </button>
              </div>
            ) : (
              <div className="animate-reveal space-y-5 pt-6 border-t border-[var(--border)]">
                {clozeResult && (
                  <div
                    className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 ${
                      clozeResult.isExact
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
                        : "border-rose-500/30 bg-rose-500/10 text-rose-800 dark:text-rose-200"
                    }`}
                  >
                    {clozeResult.isExact ? (
                      <p className="font-semibold flex items-center gap-1.5">
                        <Check className="h-3.5 w-3.5" />
                        ¡Exacto! «{clozeResult.expected}»
                      </p>
                    ) : (
                      <>
                        <p className="font-mono text-sm tracking-wide">
                          {clozeResult.diff.map((d, idx) => (
                            <span
                              key={idx}
                              className={
                                d.status === "match"
                                  ? "text-emerald-700 dark:text-emerald-300 font-semibold"
                                  : d.status === "missing"
                                    ? "text-amber-700 dark:text-amber-300 underline decoration-dotted"
                                    : "text-rose-700 dark:text-rose-300 line-through"
                              }
                            >
                              {d.char}
                            </span>
                          ))}
                        </p>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          Esperado:{" "}
                          <strong className="text-[var(--text)]">
                            {clozeResult.expected}
                          </strong>
                        </p>
                      </>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 dark:border-emerald-500/25 dark:bg-emerald-500/15 dark:text-emerald-300">
                    <Sparkles className="h-3.5 w-3.5" />
                    {current.sense.meaningEs}
                  </span>
                  {current.sense.pattern && (
                    <span className="rounded-lg bg-[var(--surface-muted)] px-2.5 py-1 font-mono text-xs text-[var(--text-muted)]">
                      {current.sense.pattern}
                    </span>
                  )}
                </div>

                <p className="text-base sm:text-xl leading-relaxed text-[var(--text)]/90 break-words">
                  <RichText text={current.sense.es} />
                </p>

                {current.sense.note && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs sm:text-sm leading-relaxed text-amber-950 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-200">
                    <strong className="font-semibold">Nota: </strong>
                    {current.sense.note}
                  </div>
                )}

                {current.siblingSenses.length > 1 && (
                  <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface-muted)]/50">
                    <button
                      type="button"
                      onClick={() => setShowSiblings((v) => !v)}
                      aria-expanded={showSiblings}
                      className="w-full flex items-center justify-between px-4 py-3 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
                    >
                      <span>
                        Otros usos de &ldquo;{current.entry.term}&rdquo; (
                        {current.siblingSenses.length})
                      </span>
                      {showSiblings ? (
                        <ChevronUp className="h-4 w-4" />
                      ) : (
                        <ChevronDown className="h-4 w-4" />
                      )}
                    </button>
                    {showSiblings && (
                      <div className="border-t border-[var(--border)] divide-y divide-[var(--border)] px-4">
                        {current.siblingSenses.map((sib) => (
                          <div
                            key={sib.id}
                            className={`py-3 space-y-1.5 text-sm ${
                              sib.id === current.sense.id
                                ? "opacity-100"
                                : "opacity-80"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                                {sib.meaningEs}
                              </span>
                              {siblingAudioMap[sib.id] && (
                                <button
                                  type="button"
                                  onClick={() => playSentenceAudio(sib.id, 1.0)}
                                  className="rounded-md p-1 text-sky-700 dark:text-sky-300 hover:bg-sky-500/15 transition-colors"
                                  title="Escuchar oración"
                                  aria-label="Escuchar oración"
                                >
                                  <Volume2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                            <p lang="en" className="leading-relaxed">
                              <RichText text={sib.en} />
                            </p>
                            <p className="text-xs text-[var(--text-muted)] leading-relaxed">
                              <RichText text={sib.es} />
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {postFailure ? (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300 flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium leading-relaxed">
                      {postFailure.message}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      {postFailure.status === 409 ||
                      postFailure.status === 404 ? (
                        <button
                          type="button"
                          onClick={() => fetchQueue()}
                          className="rounded-lg border border-rose-500/40 bg-white/80 dark:bg-zinc-900/60 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-500/15 transition-colors"
                        >
                          Recargar sesión
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleRate(postFailure.rating)}
                          className="rounded-lg border border-rose-500/40 bg-white/80 dark:bg-zinc-900/60 px-2.5 py-1 text-[11px] font-semibold hover:bg-rose-500/15 transition-colors disabled:opacity-50"
                        >
                          Reintentar ({RATING_SHORT_LABEL[postFailure.rating]})
                        </button>
                      )}
                    </div>
                  </div>
                ) : postError ? (
                  <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2 text-xs font-medium text-rose-700 dark:text-rose-300">
                    {postError}
                  </p>
                ) : null}

                {practiceMode ? (
                  <div className="pt-1 flex justify-end">
                    <button
                      type="button"
                      onClick={handleNextPractice}
                      className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500 px-6 py-3 text-sm font-semibold text-slate-950 hover:bg-amber-400 active:scale-[0.98] transition-all shadow-sm"
                    >
                      <span>Siguiente tarjeta</span>
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <div className="pt-1">
                    {ratingButtonsMode === 2 ? (
                      <div className="grid grid-cols-2 gap-3">
                        {current.ratings
                          .filter((r) => r.rating === 1 || r.rating === 3)
                          .map((r) => (
                            <button
                              key={r.rating}
                              type="button"
                              disabled={submitting}
                              onClick={() => handleRate(r.rating)}
                              className={`flex flex-col items-center justify-center rounded-xl border px-4 py-3.5 active:scale-[0.97] transition-all disabled:opacity-50 ${
                                RATING_STYLE[r.rating]
                              }`}
                            >
                              <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                                <KeyCap>{r.rating === 1 ? "1" : "2"}</KeyCap>
                                <span>{r.label}</span>
                              </span>
                              <span className="mt-1 text-[11px] font-mono tabular-nums opacity-80">
                                En {r.intervalText}
                              </span>
                            </button>
                          ))}
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        {current.ratings.map((r) => (
                          <button
                            key={r.rating}
                            type="button"
                            disabled={submitting}
                            onClick={() => handleRate(r.rating)}
                            className={`flex flex-col items-center justify-center rounded-xl border px-3 py-3.5 sm:py-3 active:scale-[0.97] transition-all disabled:opacity-50 ${
                              RATING_STYLE[r.rating]
                            }`}
                          >
                            <span className="inline-flex items-center gap-1.5 text-sm font-semibold">
                              <KeyCap>{r.rating}</KeyCap>
                              <span>{r.label}</span>
                            </span>
                            <span className="mt-1 text-[11px] font-mono tabular-nums opacity-80">
                              En {r.intervalText}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <WordLookupModal
        word={lookupCapture?.word ?? null}
        isPhrase={lookupCapture?.isPhrase}
        contextSentence={current ? stripMarkdownBold(current.sense.en) : undefined}
        sourceSenseId={current?.sense.id}
        onClose={() => setLookupCapture(null)}
      />

      {showShortcuts && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onClick={() => setShowShortcuts(false)}
          >
            <div
              ref={shortcutsDialogRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label="Atajos de teclado"
              className="card-elevated animate-reveal w-full max-w-sm rounded-2xl p-5 space-y-4 focus:outline-none"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold tracking-tight">
                  Atajos de teclado (/review)
                </h2>
                <button
                  type="button"
                  onClick={() => setShowShortcuts(false)}
                  aria-label="Cerrar atajos"
                  className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-muted)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-2 text-xs">
                {[
                  ["Espacio", "Mostrar respuesta (o siguiente en práctica)"],
                  ratingButtonsMode === 2
                    ? ["1 / ← · 2 / →", "Otra vez · Bien (modo 2 botones)"]
                    : ["1 · 2 · 3 · 4", "Otra vez · Difícil · Bien · Fácil"],
                  ["A", "Escuchar / pausar palabra"],
                  ["S / D", "Oración normal / lenta (0.78x)"],
                  ["R", "Repetir oración desde el inicio"],
                  ["L", "Shadowing (1.0x → pausa → 0.78x)"],
                  ["H", "Mostrar u ocultar pista en modo Cloze"],
                  ["T", "Ver u ocultar texto en modo Oído"],
                  ["F", "Activar o salir de modo enfoque (Zen)"],
                  ["Z / U", "Deshacer última calificación"],
                  ["?", "Abrir o cerrar esta ayuda"],
                ].map(([key, desc]) => (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-3 py-1 border-b border-[var(--border)] last:border-0"
                  >
                    <span className="text-[var(--text-muted)]">{desc}</span>
                    <kbd className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-2 py-0.5 font-mono text-[11px] font-semibold">
                      {key}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}

export default function ReviewPage() {
  return (
    <Suspense fallback={<ReviewCardSkeleton />}>
      <ReviewArena />
    </Suspense>
  );
}
