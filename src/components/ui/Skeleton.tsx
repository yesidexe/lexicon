"use client";

export function SkeletonBlock({ className = "" }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`skeleton-shimmer rounded-xl ${className}`}
    />
  );
}

export function ReviewCardSkeleton() {
  return (
    <div
      role="status"
      aria-label="Preparando tu sesión"
      className="mx-auto max-w-2xl space-y-5"
    >
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <SkeletonBlock className="h-4 w-44 rounded-lg" />
          <SkeletonBlock className="h-7 w-40 rounded-lg" />
        </div>
        <SkeletonBlock className="h-1.5 w-full rounded-full" />
      </div>

      <div className="card-elevated rounded-3xl overflow-hidden">
        <div className="border-b border-[var(--border)] px-5 sm:px-8 py-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <SkeletonBlock className="h-5 w-28 rounded-lg" />
              <SkeletonBlock className="h-5 w-14 rounded-md" />
              <SkeletonBlock className="h-5 w-16 rounded-full" />
            </div>
            <SkeletonBlock className="h-6 w-28 rounded-lg" />
          </div>
          <div className="flex items-center gap-2">
            <SkeletonBlock className="h-8 w-24 rounded-lg" />
            <SkeletonBlock className="h-8 w-24 rounded-lg" />
            <SkeletonBlock className="h-8 w-16 rounded-lg" />
          </div>
        </div>
        <div className="px-5 sm:px-8 py-8 space-y-6">
          <SkeletonBlock className="h-8 w-52 rounded-xl" />
          <div className="space-y-2.5">
            <SkeletonBlock className="h-7 w-full rounded-lg" />
            <SkeletonBlock className="h-7 w-4/5 rounded-lg" />
          </div>
          <SkeletonBlock className="h-11 w-48 rounded-xl" />
        </div>
      </div>
      <span className="sr-only">Preparando tu sesión...</span>
    </div>
  );
}

export function LibraryGridSkeleton() {
  return (
    <div
      role="status"
      aria-label="Cargando palabras"
      className="grid grid-cols-1 md:grid-cols-2 gap-3.5"
    >
      {Array.from({ length: 6 }).map((_, idx) => (
        <div
          key={idx}
          className="card-elevated rounded-2xl p-5 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-2 flex-1">
              <SkeletonBlock className="h-5 w-32 rounded-lg" />
              <SkeletonBlock className="h-3.5 w-44 rounded-md" />
            </div>
            <SkeletonBlock className="h-5 w-16 rounded-full" />
          </div>
          <SkeletonBlock className="h-3.5 w-full rounded-md" />
          <SkeletonBlock className="h-3.5 w-2/3 rounded-md" />
        </div>
      ))}
      <span className="sr-only">Cargando palabras...</span>
    </div>
  );
}

export function StatsDashboardSkeleton() {
  return (
    <div
      role="status"
      aria-label="Calculando métricas"
      className="space-y-6"
    >
      <div className="flex items-end justify-between gap-3">
        <div className="space-y-2">
          <SkeletonBlock className="h-7 w-40 rounded-lg" />
          <SkeletonBlock className="h-4 w-64 rounded-md" />
        </div>
        <SkeletonBlock className="h-4 w-36 rounded-md" />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3.5">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div key={idx} className="card-elevated rounded-2xl p-5 space-y-2.5">
            <SkeletonBlock className="h-3.5 w-24 rounded-md" />
            <SkeletonBlock className="h-7 w-16 rounded-lg" />
            <SkeletonBlock className="h-3 w-32 rounded-md" />
          </div>
        ))}
      </div>
      <div className="card-elevated rounded-2xl p-5 space-y-3">
        <SkeletonBlock className="h-4 w-36 rounded-md" />
        <SkeletonBlock className="h-3.5 w-full rounded-full" />
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, idx) => (
            <SkeletonBlock key={idx} className="h-4 w-28 rounded-md" />
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card-elevated rounded-2xl p-5 space-y-3">
          <SkeletonBlock className="h-4 w-44 rounded-md" />
          <SkeletonBlock className="h-24 w-full rounded-xl" />
        </div>
        <div className="card-elevated rounded-2xl p-5 space-y-3">
          <SkeletonBlock className="h-4 w-44 rounded-md" />
          <SkeletonBlock className="h-24 w-full rounded-xl" />
        </div>
      </div>
      <span className="sr-only">Calculando métricas...</span>
    </div>
  );
}

export function SettingsPageSkeleton() {
  return (
    <div
      role="status"
      aria-label="Cargando configuración"
      className="mx-auto max-w-3xl space-y-6"
    >
      <div className="flex items-end justify-between gap-3">
        <div className="space-y-2">
          <SkeletonBlock className="h-7 w-40 rounded-lg" />
          <SkeletonBlock className="h-4 w-72 rounded-md" />
        </div>
        <SkeletonBlock className="h-10 w-36 rounded-xl" />
      </div>
      {Array.from({ length: 3 }).map((_, idx) => (
        <div key={idx} className="card-elevated rounded-2xl p-6 space-y-4">
          <SkeletonBlock className="h-4 w-44 rounded-md" />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <SkeletonBlock className="h-20 w-full rounded-xl" />
            <SkeletonBlock className="h-20 w-full rounded-xl" />
          </div>
        </div>
      ))}
      <span className="sr-only">Cargando configuración...</span>
    </div>
  );
}
