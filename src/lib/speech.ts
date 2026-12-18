"use client";

export interface AudioPlayResult {
  source: "neural-mp3" | "dictionary-mp3" | "none";
}

let activeAudio: HTMLAudioElement | null = null;

export function stopActiveAudio(): void {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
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

async function playMp3Url(url: string, playbackRate = 1.0): Promise<boolean> {
  if (typeof Audio === "undefined") return false;
  try {
    stopActiveAudio();
    const audio = new Audio(url);
    audio.playbackRate = playbackRate;
    activeAudio = audio;
    await audio.play();
    return true;
  } catch {
    activeAudio = null;
    return false;
  }
}

/**
 * Reproduce pronunciación de palabra usando ÚNICAMENTE audio real humano/neural:
 * 1) MP3 neural pre-generado (/audio/terms/<slug>.mp3)
 * 2) Grabación de estudio vía Free Dictionary API (/api/dictionary)
 * Nunca reproduce voces robóticas del navegador.
 */
export async function playHeadwordAudio(
  term: string,
  slug?: string
): Promise<AudioPlayResult> {
  if (slug) {
    const manifest = await loadAudioManifest();
    const versionSuffix = manifest?.version
      ? `?v=${encodeURIComponent(manifest.version)}`
      : "";
    const ok = await playMp3Url(
      `/audio/terms/${encodeURIComponent(slug)}.mp3${versionSuffix}`
    );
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
          const ok = await playMp3Url(json.external.audioUrl);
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
  rate = 1.0
): Promise<AudioPlayResult> {
  const manifest = await loadAudioManifest();
  const versionSuffix = manifest?.version
    ? `?v=${encodeURIComponent(manifest.version)}`
    : "";
  const ok = await playMp3Url(
    `/audio/senses/${encodeURIComponent(senseId)}.mp3${versionSuffix}`,
    rate
  );
  return ok ? { source: "neural-mp3" } : { source: "none" };
}

export async function playAudioUrlOnly(
  audioUrl: string | null | undefined
): Promise<AudioPlayResult> {
  if (!audioUrl) return { source: "none" };
  const ok = await playMp3Url(audioUrl);
  return ok ? { source: "dictionary-mp3" } : { source: "none" };
}

interface AudioManifest {
  version: string | null;
  terms: Set<string>;
  senses: Set<string>;
}

let manifestPromise: Promise<AudioManifest | null> | null = null;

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
