"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { BookmarkPlus, X } from "lucide-react";
import { ModalPortal } from "@/components/ModalPortal";
import { parseRichSegments } from "@/lib/text-tokens";

interface RichTextProps {
  text: string;
  interactive?: boolean;
  enablePhraseSelection?: boolean;
  onWordClick?: (word: string) => void;
  onPhraseSelect?: (phrase: string) => void;
  className?: string;
}

interface FloatingSelection {
  phrase: string;
  top: number;
  left: number;
}

export function RichText({
  text,
  interactive = false,
  enablePhraseSelection = false,
  onWordClick,
  onPhraseSelect,
  className = "",
}: RichTextProps) {
  const segments = parseRichSegments(text);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const [selectionUI, setSelectionUI] = useState<FloatingSelection | null>(null);

  const phraseCaptureEnabled = Boolean(
    interactive && enablePhraseSelection && onPhraseSelect
  );

  const clearNativeSelection = useCallback(() => {
    setSelectionUI(null);
    if (typeof window !== "undefined") {
      window.getSelection()?.removeAllRanges();
    }
  }, []);

  const inspectMouseSelection = useCallback(() => {
    if (!phraseCaptureEnabled || typeof window === "undefined") {
      setSelectionUI(null);
      return;
    }
    // Captura de frases desactivada en pantallas estrechas/táctiles (< 640 px)
    if (window.innerWidth < 640) {
      setSelectionUI(null);
      return;
    }

    const sel = window.getSelection();
    const container = containerRef.current;
    if (!sel || !container || sel.rangeCount === 0 || sel.isCollapsed) {
      setSelectionUI(null);
      return;
    }

    const range = sel.getRangeAt(0);
    if (
      !container.contains(range.startContainer) ||
      !container.contains(range.endContainer)
    ) {
      setSelectionUI(null);
      return;
    }

    const rawSelected = sel.toString().replace(/\s+/g, " ").trim();
    const cleaned = rawSelected
      .replace(/^[.,;:!?()[\]{}"']+|[.,;:!?()[\]{}"]+$/g, "")
      .trim();

    if (cleaned.length < 3 || cleaned.length > 160 || !/[A-Za-z]/.test(cleaned)) {
      setSelectionUI(null);
      return;
    }

    const isMultiWord = /\s/.test(cleaned);
    if (!isMultiWord && cleaned.length < 4) {
      setSelectionUI(null);
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionUI(null);
      return;
    }

    const left = Math.max(
      96,
      Math.min(window.innerWidth - 96, rect.left + rect.width / 2)
    );
    const top = Math.max(16, rect.top - 10);
    setSelectionUI({ phrase: cleaned, top, left });
  }, [phraseCaptureEnabled]);

  useEffect(() => {
    if (!phraseCaptureEnabled) {
      setSelectionUI(null);
    }
  }, [phraseCaptureEnabled]);

  useEffect(() => {
    if (!selectionUI) return;
    function onDocKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setSelectionUI(null);
      }
    }
    function onDocPointerDown(e: PointerEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-phrase-floating]")) return;
      if (!containerRef.current?.contains(target)) {
        setSelectionUI(null);
      }
    }
    window.addEventListener("keydown", onDocKey);
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => {
      window.removeEventListener("keydown", onDocKey);
      document.removeEventListener("pointerdown", onDocPointerDown);
    };
  }, [selectionUI]);

  function handleMouseUp() {
    if (!phraseCaptureEnabled) return;
    window.requestAnimationFrame(() => {
      inspectMouseSelection();
    });
  }

  function handleTokenClick(lookupWord: string) {
    if (!onWordClick) return;
    if (phraseCaptureEnabled && typeof window !== "undefined") {
      const currentSelection = window.getSelection()?.toString().trim() ?? "";
      if (currentSelection.length > 0) {
        return;
      }
    }
    onWordClick(lookupWord);
  }

  function handleTokenKeyDown(
    e: ReactKeyboardEvent<HTMLSpanElement>,
    lookupWord: string
  ) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      onWordClick?.(lookupWord);
    }
  }

  function handleConfirmPhrase() {
    if (!selectionUI || !onPhraseSelect) return;
    const phrase = selectionUI.phrase;
    clearNativeSelection();
    onPhraseSelect(phrase);
  }

  return (
    <span
      ref={containerRef}
      onMouseUp={handleMouseUp}
      className={`${interactive ? "select-text " : ""}${className}`}
    >
      {segments.map((seg, segIdx) => {
        if (!seg.isBold) {
          if (!interactive || !onWordClick) {
            return (
              <Fragment key={segIdx}>
                {seg.tokens.map((t) => t.text).join("")}
              </Fragment>
            );
          }

          return (
            <Fragment key={segIdx}>
              {seg.tokens.map((tok, tokIdx) =>
                tok.lookupWord ? (
                  <span
                    key={tokIdx}
                    role="button"
                    tabIndex={0}
                    data-lookup={tok.lookupWord}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleTokenClick(tok.lookupWord!);
                    }}
                    onKeyDown={(e) => handleTokenKeyDown(e, tok.lookupWord!)}
                    title={`Consultar "${tok.lookupWord}"`}
                    className="rounded px-0.5 -mx-0.5 hover:bg-zinc-200/70 dark:hover:bg-white/10 underline decoration-dotted decoration-transparent hover:decoration-zinc-400 dark:hover:decoration-zinc-500 underline-offset-4 transition-colors cursor-pointer"
                  >
                    {tok.text}
                  </span>
                ) : (
                  <Fragment key={tokIdx}>{tok.text}</Fragment>
                )
              )}
            </Fragment>
          );
        }

        // Segmento en negrita unificado: sin cajas ni subrayados rotos en espacios
        if (!interactive || !onWordClick) {
          return (
            <strong
              key={segIdx}
              className="rounded-md px-1.5 py-0.5 font-semibold box-decoration-clone bg-amber-100 text-amber-950 dark:bg-amber-500/20 dark:text-amber-200"
            >
              {seg.tokens.map((t) => t.text).join("")}
            </strong>
          );
        }

        return (
          <strong
            key={segIdx}
            className="rounded-md px-1.5 py-0.5 font-semibold box-decoration-clone bg-amber-100 text-amber-950 dark:bg-amber-500/20 dark:text-amber-200"
          >
            {seg.tokens.map((tok, tokIdx) =>
              tok.lookupWord ? (
                <span
                  key={tokIdx}
                  role="button"
                  tabIndex={0}
                  data-lookup={tok.lookupWord}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleTokenClick(tok.lookupWord!);
                  }}
                  onKeyDown={(e) => handleTokenKeyDown(e, tok.lookupWord!)}
                  title={`Consultar "${tok.lookupWord}"`}
                  className="hover:underline decoration-amber-700/50 dark:decoration-amber-300/60 underline-offset-4 cursor-pointer"
                >
                  {tok.text}
                </span>
              ) : (
                <Fragment key={tokIdx}>{tok.text}</Fragment>
              )
            )}
          </strong>
        );
      })}

      {selectionUI && (
        <ModalPortal>
          <div
            data-phrase-floating
            style={{
              top: `${selectionUI.top}px`,
              left: `${selectionUI.left}px`,
              transform: "translate(-50%, -100%)",
            }}
            className="hidden sm:flex fixed z-[70] items-center gap-1.5 rounded-full border border-amber-500/40 bg-[var(--surface)]/95 backdrop-blur-md px-2.5 py-1 shadow-xl animate-reveal"
          >
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleConfirmPhrase}
              className="inline-flex items-center gap-1.5 rounded-full bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400 transition-colors"
            >
              <BookmarkPlus className="h-3.5 w-3.5" />
              Guardar frase: &ldquo;
              {selectionUI.phrase.length > 28
                ? `${selectionUI.phrase.slice(0, 26)}…`
                : selectionUI.phrase}
              &rdquo;
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={clearNativeSelection}
              aria-label="Cerrar selección"
              className="rounded-full p-1 text-[var(--text-muted)] hover:bg-[var(--surface-muted)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </ModalPortal>
      )}
    </span>
  );
}
