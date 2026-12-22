"use client";

export interface AudioPlayResult {
  source: "neural-mp3" | "dictionary-mp3" | "none" | "stopped";
}

export interface AudioPlaybackSnapshot {
  activeKey: string | null;
  playing: boolean;
  progress: number;
  shadowing: boolean;
}

type AudioPlaybackListener = (snapshot: AudioPlaybackSnapshot) => void;

const IDLE_SNAPSHOT: AudioPlaybackSnapshot = {
  activeKey: null,
  playing: false,
  progress: 0,
  shadowing: false,
};

let activeAudio: HTMLAudioElement | null = null;
let playbackToken = 0;
let shadowingTimer: ReturnType<typeof setTimeout> | null = null;
let currentSnapshot: AudioPlaybackSnapshot = IDLE_SNAPSHOT;
const listeners = new Set<AudioPlaybackListener>();

function emitSnapshot(next: AudioPlaybackSnapshot): void {
  currentSnapshot = next;
  for (const listener of listeners) {
    listener(next);
  }
}

export function getAudioPlaybackSnapshot(): AudioPlaybackSnapshot {
  return currentSnapshot;
}

export function subscribeAudioPlayback(
  listener: AudioPlaybackListener
): () => void {
  listeners.add(listener);
  listener(currentSnapshot);
  return () => {
    listeners.delete(listener);
  };
}

export function stopActiveAudio(): void {
  playbackToken += 1;
  if (shadowingTimer) {
    clearTimeout(shadowingTimer);
    shadowingTimer = null;
  }
  if (activeAudio) {
    activeAudio.onended = null;
    activeAudio.onerror = null;
    activeAudio.ontimeupdate = null;
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
  }
  if (currentSnapshot.playing || currentSnapshot.activeKey !== null) {
    emitSnapshot(IDLE_SNAPSHOT);
  }
}

export function extractHeadwordForLookup(term: string): string {
  const firstSegment = term.split("/")[0]?.split("(")[0] ?? term;
  return (
    firstSegment
      .replace(/’/g, "'")
      .trim()
      .toLowerCase()
      .replace(/[^a-z\s'-]/g, "")
      .replace(/'$/, "")
      .split(/\s+/)[0] ?? ""
  );
}

async function playMp3Url(
  url: string,
  playbackRate = 1.0,
  options?: { key?: string; shadowing?: boolean; awaitEnd?: boolean }
): Promise<boolean> {
  if (typeof Audio === "undefined") return false;
  const key = options?.key ?? url;
  const isShadowing = Boolean(options?.shadowing);
  const myToken = ++playbackToken;

  if (shadowingTimer) {
    clearTimeout(shadowingTimer);
    shadowingTimer = null;
  }
  if (activeAudio) {
    activeAudio.onended = null;
    activeAudio.onerror = null;
    activeAudio.ontimeupdate = null;
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
  }

  try {
    const audio = new Audio(url);
    audio.playbackRate = playbackRate;
    activeAudio = audio;
    emitSnapshot({
      activeKey: key,
      playing: true,
      progress: 0,
      shadowing: isShadowing,
    });

    const endedPromise = new Promise<boolean>((resolve) => {
      audio.ontimeupdate = () => {
        if (myToken !== playbackToken) return;
        const duration = audio.duration;
        const progress =
          Number.isFinite(duration) && duration > 0
            ? Math.min(1, Math.max(0, audio.currentTime / duration))
            : 0;
        emitSnapshot({
          activeKey: key,
          playing: true,
          progress,
          shadowing: isShadowing,
        });
      };
      audio.onended = () => {
        if (myToken === playbackToken) {
          activeAudio = null;
          if (!isShadowing) {
            emitSnapshot(IDLE_SNAPSHOT);
          }
        }
        resolve(true);
      };
      audio.onerror = () => {
        if (myToken === playbackToken) {
          activeAudio = null;
          emitSnapshot(IDLE_SNAPSHOT);
        }
        resolve(false);
      };
    });

    await audio.play();
    if (options?.awaitEnd) {
      return await endedPromise;
    }
    return true;
  } catch {
    if (myToken === playbackToken) {
      activeAudio = null;
      emitSnapshot(IDLE_SNAPSHOT);
    }
    return false;
  }
}

export async function getTermAudioUrl(slug: string): Promise<string> {
  const manifest = await loadAudioManifest();
  const versionSuffix = manifest?.version
    ? `?v=${encodeURIComponent(manifest.version)}`
    : "";
  return `/audio/terms/${encodeURIComponent(slug)}.mp3${versionSuffix}`;
}

export async function getSentenceAudioUrl(senseId: string): Promise<string> {
  const manifest = await loadAudioManifest();
  const versionSuffix = manifest?.version
    ? `?v=${encodeURIComponent(manifest.version)}`
    : "";
  return `/audio/senses/${encodeURIComponent(senseId)}.mp3${versionSuffix}`;
}

export async function resolveTermAudioUrl(slug: string): Promise<string | null> {
  const exists = await checkTermAudioExists(slug);
  if (!exists) return null;
  return getTermAudioUrl(slug);
}

/**
 * Reproduce pronunciación de palabra usando ÚNICAMENTE audio real humano/neural:
 * 1) MP3 neural pre-generado (/audio/terms/<slug>.mp3)
 * 2) Grabación de estudio vía Free Dictionary API (/api/dictionary)
 * Si la misma palabra ya estaba sonando, volver a pulsar pausa/detiene.
 */
export async function playHeadwordAudio(
  term: string,
  slug?: string,
  options?: { toggle?: boolean }
): Promise<AudioPlayResult> {
  const key = `term:${slug ?? term}`;
  if (options?.toggle && currentSnapshot.playing && currentSnapshot.activeKey === key) {
    stopActiveAudio();
    return { source: "stopped" };
  }

  if (slug) {
    const ok = await playMp3Url(await getTermAudioUrl(slug), 1.0, { key });
    if (ok) return { source: "neural-mp3" };
  }

  const lookup = extractHeadwordForLookup(term);
  if (lookup) {
    try {
      const res = await fetch(
        `/api/dictionary?word=${encodeURIComponent(lookup)}`
      );
      if (res.ok) {
        const json = (await res.json()) as {
          external?: { audioUrl?: string | null } | null;
        };
        if (json.external?.audioUrl) {
          const ok = await playMp3Url(json.external.audioUrl, 1.0, { key });
          if (ok) return { source: "dictionary-mp3" };
        }
      }
    } catch {
      // Sin conexión o sin grabación disponible
    }
  }

  return { source: "none" };
}

/**
 * Reproduce audio neural real de la oración (/audio/senses/<senseId>.mp3).
 */
export async function playSentenceAudio(
  senseId: string,
  rate = 1.0,
  options?: { toggle?: boolean }
): Promise<AudioPlayResult> {
  const key = `sentence:${senseId}:${rate}`;
  if (options?.toggle && currentSnapshot.playing && currentSnapshot.activeKey === key) {
    stopActiveAudio();
    return { source: "stopped" };
  }

  const ok = await playMp3Url(await getSentenceAudioUrl(senseId), rate, { key });
  return ok ? { source: "neural-mp3" } : { source: "none" };
}

/**
 * Modo Shadowing: reproduce 1.0x -> pausa configurable (1.5s) -> reproduce 0.78x.
 * Volver a invocarlo mientras está activo detiene la secuencia limpiamente.
 */
export async function playShadowingSequence(
  senseId: string,
  pauseMs = 1500
): Promise<AudioPlayResult> {
  const key = `shadowing:${senseId}`;
  if (currentSnapshot.playing && currentSnapshot.activeKey === key) {
    stopActiveAudio();
    return { source: "stopped" };
  }

  const url = await getSentenceAudioUrl(senseId);
  const firstOk = await playMp3Url(url, 1.0, {
    key,
    shadowing: true,
    awaitEnd: true,
  });
  if (!firstOk) {
    return { source: "none" };
  }

  // Captura el token asignado por playMp3Url para abortar si el usuario cambió de tarjeta o pulsó stop
  const tokenAfterFirst = playbackToken;
  emitSnapshot({
    activeKey: key,
    playing: true,
    progress: 0.5,
    shadowing: true,
  });

  await new Promise<void>((resolve) => {
    shadowingTimer = setTimeout(() => {
      shadowingTimer = null;
      resolve();
    }, pauseMs);
  });

  if (tokenAfterFirst !== playbackToken) {
    return { source: "stopped" };
  }

  const secondOk = await playMp3Url(url, 0.78, {
    key,
    shadowing: false,
    awaitEnd: true,
  });
  return secondOk ? { source: "neural-mp3" } : { source: "none" };
}

export async function playAudioUrlOnly(
  audioUrl: string | null | undefined
): Promise<AudioPlayResult> {
  if (!audioUrl) return { source: "none" };
  const ok = await playMp3Url(audioUrl, 1.0, { key: `url:${audioUrl}` });
  return ok ? { source: "dictionary-mp3" } : { source: "none" };
}

interface AudioManifest {
  version: string | null;
  terms: Set<string>;
  senses: Set<string>;
}

let manifestPromise: Promise<AudioManifest | null> | null = null;
const preloadedUrls = new Set<string>();
const MAX_PRELOADED_URLS = 80;

async function loadAudioManifest(): Promise<AudioManifest | null> {
  if (typeof window === "undefined") return null;
  if (!manifestPromise) {
    manifestPromise = fetch("/audio-manifest.json", { cache: "no-cache" })
      .then(async (res) => {
        if (!res.ok) return null;
        const json = (await res.json()) as {
          version?: string;
          terms?: string[];
          senses?: string[];
        };
        return {
          version: typeof json.version === "string" ? json.version : null,
          terms: new Set(json.terms ?? []),
          senses: new Set(json.senses ?? []),
        };
      })
      .catch(() => null);
  }
  return manifestPromise;
}

/**
 * Precarga silenciosa del MP3 de palabra y oración de la siguiente tarjeta
 * verificando primero audio-manifest.json para evitar cualquier 404.
 */
export async function preloadCardAudio(params: {
  slug?: string;
  senseId?: string;
}): Promise<void> {
  if (typeof window === "undefined" || typeof Audio === "undefined") return;
  const manifest = await loadAudioManifest();
  if (!manifest) return;

  const versionSuffix = manifest.version
    ? `?v=${encodeURIComponent(manifest.version)}`
    : "";
  const urls: string[] = [];
  if (params.slug && manifest.terms.has(params.slug)) {
    urls.push(`/audio/terms/${encodeURIComponent(params.slug)}.mp3${versionSuffix}`);
  }
  if (params.senseId && manifest.senses.has(params.senseId)) {
    urls.push(
      `/audio/senses/${encodeURIComponent(params.senseId)}.mp3${versionSuffix}`
    );
  }

  for (const url of urls) {
    if (preloadedUrls.has(url)) continue;
    if (preloadedUrls.size >= MAX_PRELOADED_URLS) {
      const oldest = preloadedUrls.values().next().value;
      if (oldest) preloadedUrls.delete(oldest);
    }
    preloadedUrls.add(url);
    try {
      const audio = new Audio();
      audio.preload = "auto";
      audio.src = url;
      audio.load();
    } catch {
      // ignore preload failures
    }
  }
}

const termAudioCache = new Map<string, boolean>();
const sentenceAudioCache = new Map<string, boolean>();

export async function getAudioCoverageCounts(): Promise<{
  termsWithAudio: number;
  sensesWithAudio: number;
} | null> {
  const manifest = await loadAudioManifest();
  if (!manifest) return null;
  return {
    termsWithAudio: manifest.terms.size,
    sensesWithAudio: manifest.senses.size,
  };
}

export async function checkTermAudioExists(slug: string): Promise<boolean> {
  if (termAudioCache.has(slug)) {
    return termAudioCache.get(slug)!;
  }
  const manifest = await loadAudioManifest();
  if (manifest) {
    const exists = manifest.terms.has(slug);
    termAudioCache.set(slug, exists);
    return exists;
  }
  try {
    const res = await fetch(`/audio/terms/${encodeURIComponent(slug)}.mp3`, {
      method: "HEAD",
    });
    const ok = res.ok;
    termAudioCache.set(slug, ok);
    return ok;
  } catch {
    termAudioCache.set(slug, false);
    return false;
  }
}

export async function checkSentenceAudioExists(senseId: string): Promise<boolean> {
  if (sentenceAudioCache.has(senseId)) {
    return sentenceAudioCache.get(senseId)!;
  }
  const manifest = await loadAudioManifest();
  if (manifest) {
    const exists = manifest.senses.has(senseId);
    sentenceAudioCache.set(senseId, exists);
    return exists;
  }
  try {
    const res = await fetch(`/audio/senses/${encodeURIComponent(senseId)}.mp3`, {
      method: "HEAD",
    });
    const ok = res.ok;
    sentenceAudioCache.set(senseId, ok);
    return ok;
  } catch {
    sentenceAudioCache.set(senseId, false);
    return false;
  }
}

export function buildYouGlishUrl(termOrWord: string): string {
  const clean = termOrWord.split("/")[0]?.split("(")[0]?.trim() ?? termOrWord;
  return `https://youglish.com/pronounce/${encodeURIComponent(clean)}/english/us`;
}
