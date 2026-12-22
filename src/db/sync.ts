import crypto from "node:crypto";
import fs from "node:fs";
import { and, eq, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import bundledVocabulary from "../../data/vocabulary.json";
import { getDb, type AppDatabase } from "./index";
import { syncMeta, vocabEntries, vocabSenses } from "./schema";

export interface VocabSenseInput {
  id: string;
  meaningEs: string;
  pattern?: string | null;
  en: string;
  es: string;
  note?: string | null;
}

export interface VocabEntryInput {
  id?: string;
  slug: string;
  term: string;
  pos: string;
  pronunciationEs: string;
  ipa: string;
  tags: string[];
  sourceIds?: number[];
  senses: VocabSenseInput[];
}

declare global {
  var __lexiconReadyPromise: Promise<void> | undefined;
  var __lexiconCatalogCacheVersion: number | undefined;
}

const SCHEMA_VERSION = "3";
const ENTRY_BATCH_SIZE = 100;
const SENSE_BATCH_SIZE = 150;
const SYNC_LOCK_STALE_MS = 45_000;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function getCatalogCacheVersion(): number {
  return globalThis.__lexiconCatalogCacheVersion ?? 0;
}

export function bumpCatalogCacheVersion(): void {
  globalThis.__lexiconCatalogCacheVersion =
    (globalThis.__lexiconCatalogCacheVersion ?? 0) + 1;
}

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS vocab_entries (
    slug TEXT PRIMARY KEY,
    term TEXT NOT NULL,
    pos TEXT NOT NULL,
    pronunciation_es TEXT NOT NULL,
    ipa TEXT NOT NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    source_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    order_index INTEGER NOT NULL DEFAULT 0,
    delete_candidate BOOLEAN NOT NULL DEFAULT false,
    delete_requested_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE vocab_entries ADD COLUMN IF NOT EXISTS order_index INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE vocab_entries ADD COLUMN IF NOT EXISTS delete_candidate BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE vocab_entries ADD COLUMN IF NOT EXISTS delete_requested_at TIMESTAMPTZ`,
  `ALTER TABLE vocab_entries ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS vocab_senses (
    id TEXT PRIMARY KEY,
    entry_slug TEXT NOT NULL REFERENCES vocab_entries(slug) ON DELETE CASCADE,
    order_index INTEGER NOT NULL,
    meaning_es TEXT NOT NULL,
    pattern TEXT,
    en TEXT NOT NULL,
    es TEXT NOT NULL,
    note TEXT,
    fsrs_state INTEGER NOT NULL DEFAULT 0,
    due TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    stability DOUBLE PRECISION NOT NULL DEFAULT 0,
    difficulty DOUBLE PRECISION NOT NULL DEFAULT 0,
    elapsed_days INTEGER NOT NULL DEFAULT 0,
    scheduled_days INTEGER NOT NULL DEFAULT 0,
    reps INTEGER NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    learning_steps INTEGER NOT NULL DEFAULT 0,
    last_review TIMESTAMPTZ,
    skip_count INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0,
    suspended BOOLEAN NOT NULL DEFAULT false,
    suspended_reason TEXT,
    suspended_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ
  )`,
  `ALTER TABLE vocab_senses ADD COLUMN IF NOT EXISTS skip_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE vocab_senses ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE vocab_senses ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE vocab_senses ADD COLUMN IF NOT EXISTS suspended_reason TEXT`,
  `ALTER TABLE vocab_senses ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ`,
  `ALTER TABLE vocab_senses ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS vocab_senses_entry_slug_idx ON vocab_senses(entry_slug)`,
  `CREATE INDEX IF NOT EXISTS vocab_senses_due_idx ON vocab_senses(due)`,
  `CREATE INDEX IF NOT EXISTS vocab_senses_state_idx ON vocab_senses(fsrs_state)`,
  `CREATE INDEX IF NOT EXISTS vocab_senses_active_due_idx ON vocab_senses(fsrs_state, due) WHERE archived_at IS NULL AND suspended = false`,
  `CREATE TABLE IF NOT EXISTS review_logs (
    id SERIAL PRIMARY KEY,
    sense_id TEXT NOT NULL REFERENCES vocab_senses(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL,
    state_before INTEGER NOT NULL,
    reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    duration_ms INTEGER,
    session_id TEXT,
    client_review_id TEXT,
    previous_state JSONB
  )`,
  `ALTER TABLE review_logs ADD COLUMN IF NOT EXISTS session_id TEXT`,
  `ALTER TABLE review_logs ADD COLUMN IF NOT EXISTS client_review_id TEXT`,
  `ALTER TABLE review_logs ADD COLUMN IF NOT EXISTS previous_state JSONB`,
  `CREATE INDEX IF NOT EXISTS review_logs_reviewed_at_idx ON review_logs(reviewed_at)`,
  `CREATE INDEX IF NOT EXISTS review_logs_sense_id_idx ON review_logs(sense_id)`,
  `CREATE INDEX IF NOT EXISTS review_logs_session_idx ON review_logs(session_id, sense_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS review_logs_client_review_uidx ON review_logs(client_review_id) WHERE client_review_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS web_inbox (
    id SERIAL PRIMARY KEY,
    word TEXT NOT NULL,
    normalized_word TEXT NOT NULL UNIQUE,
    context_sentence TEXT,
    source_sense_id TEXT,
    quick_meaning TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS web_inbox_status_idx ON web_inbox(status)`,
  `CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
];

export async function ensureSchema(db: AppDatabase): Promise<void> {
  for (const stmt of DDL_STATEMENTS) {
    await db.execute(sql.raw(stmt));
  }
}

export function loadVocabularyFile(customPath?: string): {
  entries: VocabEntryInput[];
  sha256: string;
} {
  const entries = customPath
    ? (JSON.parse(fs.readFileSync(customPath, "utf8")) as VocabEntryInput[])
    : (bundledVocabulary as VocabEntryInput[]);
  const canonical = JSON.stringify(entries);
  const sha256 = crypto.createHash("sha256").update(canonical).digest("hex");
  return { entries, sha256 };
}

export interface SyncVocabularyResult {
  synced: boolean;
  reason: "forced" | "hash_changed" | "hash_unchanged" | "concurrent_sync";
  entriesCount: number;
  sensesCount: number;
  upsertedEntries: number;
  upsertedSenses: number;
  batchQueries: number;
  durationMs: number;
}

async function tryAcquireSyncLock(
  db: AppDatabase,
  lockOwner: string
): Promise<boolean> {
  const now = new Date();
  const lockRows = await db
    .insert(syncMeta)
    .values({
      key: "sync_lock",
      value: lockOwner,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: syncMeta.key,
      set: { value: lockOwner, updatedAt: now },
      setWhere: lt(
        syncMeta.updatedAt,
        new Date(now.getTime() - SYNC_LOCK_STALE_MS)
      ),
    })
    .returning({ key: syncMeta.key });

  return lockRows.length > 0;
}

export async function syncVocabularyFromDisk(options?: {
  force?: boolean;
  vocabPath?: string;
  lockRetries?: number;
  lockRetryDelayMs?: number;
}): Promise<SyncVocabularyResult> {
  const startedAt = Date.now();
  const db = await getDb();
  const { entries, sha256 } = loadVocabularyFile(options?.vocabPath);
  if (entries.length === 0) {
    throw new Error("Catálogo de vocabulario vacío; sincronización abortada.");
  }

  const totalSenses = entries.reduce((acc, e) => acc + e.senses.length, 0);

  // Fast path: en arranques fríos tras un primer boot ya migrado, 1 consulta evita 22+ DDL queries
  if (!options?.force) {
    try {
      const metaRows = await db
        .select({ key: syncMeta.key, value: syncMeta.value })
        .from(syncMeta)
        .where(inArray(syncMeta.key, ["vocab_sha256", "schema_version"]));
      const metaMap = new Map(metaRows.map((m) => [m.key, m.value]));
      if (
        metaMap.get("schema_version") === SCHEMA_VERSION &&
        metaMap.get("vocab_sha256") === sha256
      ) {
        return {
          synced: false,
          reason: "hash_unchanged",
          entriesCount: entries.length,
          sensesCount: totalSenses,
          upsertedEntries: 0,
          upsertedSenses: 0,
          batchQueries: 0,
          durationMs: Date.now() - startedAt,
        };
      }
    } catch {
      // Tablas aún no creadas; continúa hacia ensureSchema
    }
  }

  await ensureSchema(db);

  if (!options?.force) {
    const existingMeta = await db
      .select()
      .from(syncMeta)
      .where(eq(syncMeta.key, "vocab_sha256"))
      .limit(1);
    if (existingMeta[0]?.value === sha256) {
      await db
        .insert(syncMeta)
        .values({ key: "schema_version", value: SCHEMA_VERSION, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: syncMeta.key,
          set: { value: SCHEMA_VERSION, updatedAt: new Date() },
        });
      return {
        synced: false,
        reason: "hash_unchanged",
        entriesCount: entries.length,
        sensesCount: totalSenses,
        upsertedEntries: 0,
        upsertedSenses: 0,
        batchQueries: 0,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  // Lock liviano por tabla para evitar syncs paralelos en cold starts de Vercel
  const lockOwner = crypto.randomUUID();
  const lockRetries = options?.lockRetries ?? 5;
  const lockRetryDelayMs = options?.lockRetryDelayMs ?? 350;
  let hasLock = await tryAcquireSyncLock(db, lockOwner);

  if (!hasLock) {
    // Otro worker está sincronizando ahora mismo; espera brevemente a que actualice el hash o libere el lock
    for (let attempt = 0; attempt < lockRetries; attempt += 1) {
      await new Promise((r) => setTimeout(r, lockRetryDelayMs));
      if (!options?.force) {
        const checkHash = await db
          .select()
          .from(syncMeta)
          .where(eq(syncMeta.key, "vocab_sha256"))
          .limit(1);
        if (checkHash[0]?.value === sha256) {
          return {
            synced: false,
            reason: "concurrent_sync",
            entriesCount: entries.length,
            sensesCount: totalSenses,
            upsertedEntries: 0,
            upsertedSenses: 0,
            batchQueries: 0,
            durationMs: Date.now() - startedAt,
          };
        }
      }
      hasLock = await tryAcquireSyncLock(db, lockOwner);
      if (hasLock) break;
    }
  }

  if (!hasLock) {
    const existingShaRow = await db
      .select({ value: syncMeta.value })
      .from(syncMeta)
      .where(eq(syncMeta.key, "vocab_sha256"))
      .limit(1);
    if (!existingShaRow[0]?.value && !options?.force) {
      throw new Error(
        "Otra sincronización inicial del catálogo está en curso; reintenta en unos segundos."
      );
    }
    return {
      synced: false,
      reason: "concurrent_sync",
      entriesCount: entries.length,
      sensesCount: totalSenses,
      upsertedEntries: 0,
      upsertedSenses: 0,
      batchQueries: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  try {
    const syncNow = new Date();
    const allSlugs: string[] = [];
    const allSenseIds: string[] = [];

    const entryRows = entries.map((entry, entryIdx) => {
      allSlugs.push(entry.slug);
      return {
        slug: entry.slug,
        term: entry.term,
        pos: entry.pos,
        pronunciationEs: entry.pronunciationEs,
        ipa: entry.ipa,
        tags: entry.tags ?? [],
        sourceIds: entry.sourceIds ?? [],
        orderIndex: entryIdx,
        archivedAt: null,
        updatedAt: syncNow,
      };
    });

    const senseRows = entries.flatMap((entry) =>
      entry.senses.map((s, idx) => {
        allSenseIds.push(s.id);
        return {
          id: s.id,
          entrySlug: entry.slug,
          orderIndex: idx,
          meaningEs: s.meaningEs,
          pattern: s.pattern ?? null,
          en: s.en,
          es: s.es,
          note: s.note ?? null,
          archivedAt: null,
        };
      })
    );

    let batchQueries = 0;
    for (const chunk of chunkArray(entryRows, ENTRY_BATCH_SIZE)) {
      await db
        .insert(vocabEntries)
        .values(chunk)
        .onConflictDoUpdate({
          target: vocabEntries.slug,
          set: {
            term: sql`excluded.term`,
            pos: sql`excluded.pos`,
            pronunciationEs: sql`excluded.pronunciation_es`,
            ipa: sql`excluded.ipa`,
            tags: sql`excluded.tags`,
            sourceIds: sql`excluded.source_ids`,
            orderIndex: sql`excluded.order_index`,
            archivedAt: sql`excluded.archived_at`,
            updatedAt: sql`excluded.updated_at`,
          },
        });
      batchQueries += 1;
    }

    for (const chunk of chunkArray(senseRows, SENSE_BATCH_SIZE)) {
      await db
        .insert(vocabSenses)
        .values(chunk)
        .onConflictDoUpdate({
          target: vocabSenses.id,
          set: {
            entrySlug: sql`excluded.entry_slug`,
            orderIndex: sql`excluded.order_index`,
            meaningEs: sql`excluded.meaning_es`,
            pattern: sql`excluded.pattern`,
            en: sql`excluded.en`,
            es: sql`excluded.es`,
            note: sql`excluded.note`,
            archivedAt: sql`excluded.archived_at`,
          },
        });
      batchQueries += 1;
    }

    // Soft delete: preserva historial FSRS y review_logs cuando algo sale del JSON
    if (allSenseIds.length > 0) {
      await db
        .update(vocabSenses)
        .set({ archivedAt: syncNow })
        .where(
          and(
            isNull(vocabSenses.archivedAt),
            notInArray(vocabSenses.id, allSenseIds)
          )
        );
    }
    if (allSlugs.length > 0) {
      await db
        .update(vocabEntries)
        .set({
          archivedAt: syncNow,
          deleteCandidate: false,
          deleteRequestedAt: null,
        })
        .where(
          and(
            isNull(vocabEntries.archivedAt),
            notInArray(vocabEntries.slug, allSlugs)
          )
        );
    }

    await db
      .insert(syncMeta)
      .values([
        { key: "vocab_sha256", value: sha256, updatedAt: new Date() },
        { key: "schema_version", value: SCHEMA_VERSION, updatedAt: new Date() },
      ])
      .onConflictDoUpdate({
        target: syncMeta.key,
        set: {
          value: sql`excluded.value`,
          updatedAt: sql`excluded.updated_at`,
        },
      });

    bumpCatalogCacheVersion();

    return {
      synced: true,
      reason: options?.force ? "forced" : "hash_changed",
      entriesCount: entries.length,
      sensesCount: allSenseIds.length,
      upsertedEntries: entryRows.length,
      upsertedSenses: senseRows.length,
      batchQueries,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (hasLock) {
      await db
        .delete(syncMeta)
        .where(and(eq(syncMeta.key, "sync_lock"), eq(syncMeta.value, lockOwner)))
        .catch(() => undefined);
    }
  }
}

export function ensureDatabaseReady(): Promise<void> {
  if (!globalThis.__lexiconReadyPromise) {
    globalThis.__lexiconReadyPromise = syncVocabularyFromDisk()
      .then((res) => {
        if (res.reason === "concurrent_sync") {
          globalThis.__lexiconReadyPromise = undefined;
        }
      })
      .catch((err) => {
        globalThis.__lexiconReadyPromise = undefined;
        throw err;
      });
  }
  return globalThis.__lexiconReadyPromise;
}

export function resetSyncForTest(): void {
  globalThis.__lexiconReadyPromise = undefined;
  bumpCatalogCacheVersion();
}
