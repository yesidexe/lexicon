"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  BookOpen,
  Inbox,
  Layers,
  LogOut,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface AppShellProps {
  username: string;
  isDemo?: boolean;
  children: React.ReactNode;
}

const NAV_ITEMS = [
  { href: "/review", label: "Repasar", icon: Layers },
  { href: "/library", label: "Biblioteca", icon: BookOpen },
  { href: "/stats", label: "Estadísticas", icon: BarChart3 },
  { href: "/inbox", label: "Inbox", icon: Inbox },
];

export function AppShell({ username, isDemo = false, children }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [isDark, setIsDark] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);

  const navRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef<Record<string, HTMLAnchorElement | null>>({});
  const [pillStyle, setPillStyle] = useState<{
    left: number;
    width: number;
    ready: boolean;
  }>({ left: 0, width: 0, ready: false });

  useEffect(() => {
    setIsDark(document.documentElement.classList.contains("dark"));
    function onStorage(e: StorageEvent) {
      if (e.key !== "lexicon-theme") return;
      const nextDark = e.newValue !== "light";
      setIsDark(nextDark);
      document.documentElement.classList.toggle("dark", nextDark);
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useLayoutEffect(() => {
    function updatePill() {
      const activeEl = itemRefs.current[pathname];
      if (!activeEl) {
        setPillStyle((prev) => ({ ...prev, ready: false }));
        return;
      }
      setPillStyle({
        left: activeEl.offsetLeft,
        width: activeEl.offsetWidth,
        ready: true,
      });
    }
    updatePill();
    window.addEventListener("resize", updatePill);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && navRef.current) {
      ro = new ResizeObserver(updatePill);
      ro.observe(navRef.current);
    }
    return () => {
      window.removeEventListener("resize", updatePill);
      ro?.disconnect();
    };
  }, [pathname]);

  function toggleTheme() {
    const nextDark = !isDark;
    setIsDark(nextDark);
    if (nextDark) {
      document.documentElement.classList.add("dark");
      localStorage.setItem("lexicon-theme", "dark");
    } else {
      document.documentElement.classList.remove("dark");
      localStorage.setItem("lexicon-theme", "light");
    }
  }

  async function handleLogout() {
    setLoggingOut(true);
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  const onSettings = pathname === "/settings";

  return (
    <div className="min-h-dvh flex flex-col">
      <header
        data-app-header
        className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/80 backdrop-blur-xl"
      >
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-3 sm:px-4 gap-2 sm:gap-3">
          <Link
            href="/review"
            className="group flex items-center gap-2.5 font-semibold tracking-tight text-sm sm:text-base shrink-0"
          >
            <span className="inline-flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-xl bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25 font-bold text-xs tracking-normal transition-all duration-300 ease-out group-hover:-rotate-6 group-hover:scale-110 group-hover:bg-amber-500 group-hover:text-slate-950 group-hover:shadow-md group-hover:shadow-amber-500/25">
              Lx
            </span>
            <span className="transition-colors group-hover:text-amber-600 dark:group-hover:text-amber-300">
              Lexicon
            </span>
          </Link>

          {/* Desktop pill navigation */}
          <nav
            ref={navRef}
            aria-label="Navegación principal"
            className="hidden sm:flex relative items-center gap-1 rounded-xl bg-[var(--surface-muted)] p-1"
          >
            {pillStyle.ready && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-1 bottom-1 rounded-lg bg-[var(--surface)] shadow-sm transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
                style={{
                  transform: `translateX(${pillStyle.left}px)`,
                  width: `${pillStyle.width}px`,
                }}
              />
            )}

            {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
              const active = pathname === href;
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  ref={(el) => {
                    itemRefs.current[href] = el;
                  }}
                  className={`relative z-10 flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors duration-200 ${
                    active
                      ? "text-[var(--text)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
                      active
                        ? "text-amber-600 dark:text-amber-400 scale-110"
                        : ""
                    }`}
                  />
                  <span>{label}</span>
                </Link>
              );
            })}
          </nav>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {isDemo ? (
              <span
                title="Sesión de solo lectura: puedes explorar y repasar sin modificar la base de datos"
                className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/12 px-2.5 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              >
                Demo
              </span>
            ) : (
              <span className="hidden md:inline-flex items-center rounded-full bg-[var(--surface-muted)] px-2.5 py-1 text-[11px] font-mono text-[var(--text-muted)]">
                @{username}
              </span>
            )}
            <Link
              href="/settings"
              aria-label="Configuración"
              aria-current={onSettings ? "page" : undefined}
              title="Configuración"
              className={`inline-flex h-11 w-11 sm:h-8 sm:w-8 items-center justify-center rounded-xl sm:rounded-lg active:scale-95 transition-all ${
                onSettings
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                  : "text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)]"
              }`}
            >
              <Settings className="h-4 w-4" />
            </Link>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? "Cambiar a modo día" : "Cambiar a modo noche"}
              title={isDark ? "Cambiar a modo día" : "Cambiar a modo noche"}
              className="inline-flex h-11 w-11 sm:h-8 sm:w-8 items-center justify-center rounded-xl sm:rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--text)] active:scale-95 transition-all"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={handleLogout}
              disabled={loggingOut}
              aria-label="Cerrar sesión"
              title="Cerrar sesión"
              className="inline-flex h-11 w-11 sm:h-8 sm:w-auto items-center justify-center gap-1.5 rounded-xl sm:rounded-lg px-2 sm:px-2.5 text-xs font-medium text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 active:scale-95 transition-all disabled:opacity-50"
            >
              <LogOut className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              <span className="hidden sm:inline">Salir</span>
            </button>
          </div>
        </div>
      </header>

      <main
        data-app-main
        className="mx-auto w-full max-w-5xl flex-1 px-3.5 sm:px-4 pt-5 pb-24 sm:py-9"
      >
        {children}
      </main>

      {/* Mobile bottom tab navigation (44px+ touch targets with safe-area) */}
      <nav
        data-app-mobile-nav
        aria-label="Navegación móvil"
        className="sm:hidden fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border)] bg-[var(--surface)]/92 backdrop-blur-xl pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-4 h-16">
          {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
            const active = pathname === href;
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`flex flex-col items-center justify-center gap-1 min-h-[44px] text-[11px] font-medium transition-colors ${
                  active
                    ? "text-amber-700 dark:text-amber-300 font-semibold"
                    : "text-[var(--text-muted)]"
                }`}
              >
                <Icon
                  className={`h-5 w-5 ${
                    active ? "text-amber-600 dark:text-amber-400" : ""
                  }`}
                />
                <span>{label}</span>
              </Link>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
