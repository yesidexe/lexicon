import { isNull } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { vocabEntries, vocabSenses } from "@/db/schema";
import { getCatalogCacheVersion } from "@/db/sync";
import { DeckInboxMatcher } from "@/lib/inbox-matcher";

export interface CachedEntrySummary {
  slug: string;
  term: string;
  pronunciationEs: string;
  ipa: string;
}

export interface ExternalDictPayload {
  phonetic: string | null;
  audioUrl: string | null;
  meanings: { partOfSpeech: string; definitions: string[] }[];
}

interface CatalogRuntimeCache {
  cacheVersion: number;
  builtAt: number;
  matcher: DeckInboxMatcher;
  entries: CachedEntrySummary[];
  aliasMap: Map<string, CachedEntrySummary>;
}

interface DictCacheEntry {
  expiresAt: number;
  data: ExternalDictPayload | null;
}

declare global {
  var __lexiconCatalogRuntimeCache: CatalogRuntimeCache | undefined;
  var __lexiconDictCache: Map<string, DictCacheEntry> | undefined;
}

const CATALOG_TTL_MS = 5 * 60_000;
const DICT_TTL_MS = 24 * 60 * 60_000;
const DICT_MAX_ENTRIES = 500;

function buildAliasMap(entries: CachedEntrySummary[]): Map<string, CachedEntrySummary> {
  const map = new Map<string, CachedEntrySummary>();
  for (const e of entries) {
    const slugKey = e.slug.toLowerCase();
    if (!map.has(slugKey)) map.set(slugKey, e);
    for (const part of e.term.split("/")) {
      const cleanPart = part
        .replace(/\([^)]*\)/g, "")
        .replace(/’/g, "'")
        .trim()
        .toLowerCase();
      if (cleanPart && !map.has(cleanPart)) {
        map.set(cleanPart, e);
      }
      const hyphenated = cleanPart.replace(/\s+/g, "-");
      if (hyphenated && !map.has(hyphenated)) {
        map.set(hyphenated, e);
      }
    }
  }
  return map;
}

export async function getCachedCatalogRuntime(
  db: AppDatabase
): Promise<CatalogRuntimeCache> {
  const version = getCatalogCacheVersion();
  const existing = globalThis.__lexiconCatalogRuntimeCache;
  if (
    existing &&
    existing.cacheVersion === version &&
    Date.now() - existing.builtAt < CATALOG_TTL_MS
  ) {
    return existing;
  }

  const [entries, senses] = await Promise.all([
    db
      .select({
        slug: vocabEntries.slug,
        term: vocabEntries.term,
        pronunciationEs: vocabEntries.pronunciationEs,
        ipa: vocabEntries.ipa,
      })
      .from(vocabEntries)
      .where(isNull(vocabEntries.archivedAt)),
    db
      .select({ entrySlug: vocabSenses.entrySlug, en: vocabSenses.en })
      .from(vocabSenses)
      .where(isNull(vocabSenses.archivedAt)),
  ]);

  const matcher = new DeckInboxMatcher(entries, senses);
  const aliasMap = buildAliasMap(entries);
  const next: CatalogRuntimeCache = {
    cacheVersion: version,
    builtAt: Date.now(),
    matcher,
    entries,
    aliasMap,
  };
  globalThis.__lexiconCatalogRuntimeCache = next;
  return next;
}

export async function getCachedExternalDict(
  wordKey: string,
  fetcher: () => Promise<{ cacheable: boolean; data: ExternalDictPayload | null }>
): Promise<ExternalDictPayload | null> {
  if (!globalThis.__lexiconDictCache) {
    globalThis.__lexiconDictCache = new Map();
  }
  const cache = globalThis.__lexiconDictCache;
  const now = Date.now();
  const hit = cache.get(wordKey);
  if (hit && hit.expiresAt > now) {
    return hit.data;
  }

  const { cacheable, data } = await fetcher();
  if (cacheable) {
    if (cache.size >= DICT_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    cache.set(wordKey, { expiresAt: now + DICT_TTL_MS, data });
  }
  return data;
}

export function resetCatalogRuntimeCacheForTest(): void {
  globalThis.__lexiconCatalogRuntimeCache = undefined;
  globalThis.__lexiconDictCache = undefined;
}
