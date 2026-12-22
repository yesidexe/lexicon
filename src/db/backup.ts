import { asc, desc, eq, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import {
  reviewLogs,
  syncMeta,
  vocabEntries,
  vocabSenses,
  webInbox,
  type PreviousSenseSnapshot,
} from "@/db/schema";
import { getStudySettings, saveStudySettings } from "@/db/settings";
import {
  bumpCatalogCacheVersion,
  ensureSchema,
  syncVocabularyFromDisk,
} from "@/db/sync";
import type { StudySettings } from "@/lib/study-settings";

export const BACKUP_SCHEMA_VERSION = 3;

export interface BackupSyncMetaItem {
  key: string;
  value: string;
  updatedAt: string;
}

export interface BackupEntryMetaItem {
  slug: string;
  orderIndex: number;
  deleteCandidate: boolean;
  deleteRequestedAt: string | null;
  archivedAt: string | null;
}

export interface BackupSenseProgressItem {
  id: string;
  entrySlug: string;
  fsrsState: number;
  due: string;
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  learningSteps: number;
  lastReview: string | null;
  skipCount: number;
  version: number;
  suspended: boolean;
  suspendedReason: string | null;
  suspendedAt: string | null;
  archivedAt: string | null;
}

export interface BackupReviewLogItem {
  id: number;
  senseId: string;
  rating: number;
  stateBefore: number;
  reviewedAt: string;
  durationMs: number | null;
  sessionId: string | null;
  clientReviewId: string | null;
  previousState: PreviousSenseSnapshot | null;
}

export interface BackupWebInboxItem {
  id: number;
  word: string;
  normalizedWord: string;
  contextSentence: string | null;
  sourceSenseId: string | null;
  quickMeaning: string | null;
  status: string;
  createdAt: string;
}

export interface LexiconBackupPayload {
  exportedAt: string;
  schemaVersion: number;
  settings: Partial<StudySettings>;
  syncMeta: BackupSyncMetaItem[];
  entriesMeta: BackupEntryMetaItem[];
  sensesProgress: BackupSenseProgressItem[];
  reviewLogs: BackupReviewLogItem[];
  webInbox: BackupWebInboxItem[];
}

export interface RestoreBackupSummary {
  dryRun: boolean;
  entriesMetaMatched: number;
  entriesMetaSkipped: number;
  sensesProgressMatched: number;
  sensesProgressSkipped: number;
  reviewLogsRestored: number;
  reviewLogsSkipped: number;
  webInboxRestored: number;
  syncMetaRestored: number;
}

const RESERVED_SYNC_META_KEYS = new Set([
  "sync_lock",
  "vocab_sha256",
  "schema_version",
  "study_settings",
]);

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function isIsoDateLike(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  return !Number.isNaN(Date.parse(value));
}

function toDateOrNull(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function buildBackupPayload(
  db: AppDatabase,
  now = new Date()
): Promise<LexiconBackupPayload> {
  const [settings, entries, senses, logs, inbox, meta] = await Promise.all([
    getStudySettings(),
    db.select().from(vocabEntries).orderBy(asc(vocabEntries.orderIndex)),
    db.select().from(vocabSenses).orderBy(asc(vocabSenses.id)),
    db.select().from(reviewLogs).orderBy(desc(reviewLogs.id)),
    db.select().from(webInbox).orderBy(desc(webInbox.id)),
    db.select().from(syncMeta),
  ]);

  return {
    exportedAt: now.toISOString(),
    schemaVersion: BACKUP_SCHEMA_VERSION,
    settings,
    syncMeta: meta.map((m) => ({
      ...m,
      updatedAt: new Date(m.updatedAt).toISOString(),
    })),
    entriesMeta: entries.map((e) => ({
      slug: e.slug,
      orderIndex: e.orderIndex,
      deleteCandidate: e.deleteCandidate,
      deleteRequestedAt: e.deleteRequestedAt
        ? new Date(e.deleteRequestedAt).toISOString()
        : null,
      archivedAt: e.archivedAt ? new Date(e.archivedAt).toISOString() : null,
    })),
    sensesProgress: senses.map((s) => ({
      id: s.id,
      entrySlug: s.entrySlug,
      fsrsState: s.fsrsState,
      due: new Date(s.due).toISOString(),
      stability: s.stability,
      difficulty: s.difficulty,
      elapsedDays: s.elapsedDays,
      scheduledDays: s.scheduledDays,
      reps: s.reps,
      lapses: s.lapses,
      learningSteps: s.learningSteps,
      lastReview: s.lastReview ? new Date(s.lastReview).toISOString() : null,
      skipCount: s.skipCount,
      version: s.version,
      suspended: s.suspended,
      suspendedReason: s.suspendedReason,
      suspendedAt: s.suspendedAt ? new Date(s.suspendedAt).toISOString() : null,
      archivedAt: s.archivedAt ? new Date(s.archivedAt).toISOString() : null,
    })),
    reviewLogs: logs.map((l) => ({
      ...l,
      reviewedAt: new Date(l.reviewedAt).toISOString(),
    })),
    webInbox: inbox.map((w) => ({
      ...w,
      createdAt: new Date(w.createdAt).toISOString(),
    })),
  };
}

export function validateBackupPayload(
  raw: unknown
): { ok: true; payload: LexiconBackupPayload } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["El backup debe ser un objeto JSON."] };
  }

  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    errors.push(
      `schemaVersion incompatible: esperado ${BACKUP_SCHEMA_VERSION}, recibido ${String(obj.schemaVersion)}.`
    );
  }
  if (!isIsoDateLike(obj.exportedAt)) {
    errors.push("exportedAt faltante o con fecha inválida.");
  }

  const arrayFields = [
    "syncMeta",
    "entriesMeta",
    "sensesProgress",
    "reviewLogs",
    "webInbox",
  ] as const;
  for (const key of arrayFields) {
    if (!Array.isArray(obj[key])) {
      errors.push(`El campo "${key}" debe ser un arreglo.`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const entriesMeta = obj.entriesMeta as unknown[];
  for (let i = 0; i < entriesMeta.length; i += 1) {
    const item = entriesMeta[i] as Record<string, unknown> | null;
    if (!item || typeof item.slug !== "string" || !item.slug.trim()) {
      errors.push(`entriesMeta[${i}] no tiene slug válido.`);
      break;
    }
  }

  const sensesProgress = obj.sensesProgress as unknown[];
  for (let i = 0; i < sensesProgress.length; i += 1) {
    const item = sensesProgress[i] as Record<string, unknown> | null;
    if (
      !item ||
      typeof item.id !== "string" ||
      !item.id.trim() ||
      !isIsoDateLike(item.due) ||
      typeof item.fsrsState !== "number"
    ) {
      errors.push(`sensesProgress[${i}] tiene campos requeridos inválidos.`);
      break;
    }
  }

  const logs = obj.reviewLogs as unknown[];
  for (let i = 0; i < logs.length; i += 1) {
    const item = logs[i] as Record<string, unknown> | null;
    if (
      !item ||
      !Number.isInteger(item.id) ||
      typeof item.senseId !== "string" ||
      !Number.isInteger(item.rating) ||
      (item.rating as number) < 1 ||
      (item.rating as number) > 4 ||
      !isIsoDateLike(item.reviewedAt)
    ) {
      errors.push(`reviewLogs[${i}] tiene campos requeridos inválidos.`);
      break;
    }
  }

  const inbox = obj.webInbox as unknown[];
  for (let i = 0; i < inbox.length; i += 1) {
    const item = inbox[i] as Record<string, unknown> | null;
    if (
      !item ||
      !Number.isInteger(item.id) ||
      typeof item.word !== "string" ||
      typeof item.normalizedWord !== "string" ||
      !isIsoDateLike(item.createdAt)
    ) {
      errors.push(`webInbox[${i}] tiene campos requeridos inválidos.`);
      break;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    payload: obj as unknown as LexiconBackupPayload,
  };
}

export async function restoreBackupPayload(
  db: AppDatabase,
  payload: LexiconBackupPayload,
  options?: {
    dryRun?: boolean;
    skipCatalogSync?: boolean;
    vocabPath?: string;
  }
): Promise<RestoreBackupSummary> {
  const dryRun = options?.dryRun ?? false;

  if (!dryRun) {
    if (options?.skipCatalogSync) {
      await ensureSchema(db);
    } else {
      await syncVocabularyFromDisk({
        force: false,
        vocabPath: options?.vocabPath,
      });
    }
  } else {
    // Ensure tables exist when inspecting a fresh database during dry-run
    await ensureSchema(db);
  }

  const [existingEntryRows, existingSenseRows] = await Promise.all([
    db.select({ slug: vocabEntries.slug }).from(vocabEntries),
    db.select({ id: vocabSenses.id }).from(vocabSenses),
  ]);
  const validSlugs = new Set(existingEntryRows.map((r) => r.slug));
  const validSenseIds = new Set(existingSenseRows.map((r) => r.id));

  const matchedEntries = payload.entriesMeta.filter((e) =>
    validSlugs.has(e.slug)
  );
  const matchedSenses = payload.sensesProgress.filter((s) =>
    validSenseIds.has(s.id)
  );
  const matchedLogs = [...payload.reviewLogs]
    .filter((l) => validSenseIds.has(l.senseId))
    .sort((a, b) => a.id - b.id);
  const sortedInbox = [...payload.webInbox].sort((a, b) => a.id - b.id);
  const safeSyncMeta = payload.syncMeta.filter(
    (m) => m.key && !RESERVED_SYNC_META_KEYS.has(m.key)
  );

  const summary: RestoreBackupSummary = {
    dryRun,
    entriesMetaMatched: matchedEntries.length,
    entriesMetaSkipped: payload.entriesMeta.length - matchedEntries.length,
    sensesProgressMatched: matchedSenses.length,
    sensesProgressSkipped: payload.sensesProgress.length - matchedSenses.length,
    reviewLogsRestored: matchedLogs.length,
    reviewLogsSkipped: payload.reviewLogs.length - matchedLogs.length,
    webInboxRestored: sortedInbox.length,
    syncMetaRestored: safeSyncMeta.length + (payload.settings ? 1 : 0),
  };

  if (dryRun) {
    return summary;
  }

  // 1. Settings & non-reserved sync_meta
  if (payload.settings && typeof payload.settings === "object") {
    await saveStudySettings(payload.settings);
  }
  for (const metaRow of safeSyncMeta) {
    const updatedAt = toDateOrNull(metaRow.updatedAt) ?? new Date();
    await db
      .insert(syncMeta)
      .values({
        key: metaRow.key,
        value: metaRow.value,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: syncMeta.key,
        set: { value: metaRow.value, updatedAt },
      });
  }

  // 2. Entries metadata (reset flags first, then apply backed-up flags)
  await db
    .update(vocabEntries)
    .set({ deleteCandidate: false, deleteRequestedAt: null });

  const entriesWithMeta = matchedEntries.filter(
    (e) =>
      e.deleteCandidate || e.deleteRequestedAt !== null || e.archivedAt !== null
  );
  for (const entry of entriesWithMeta) {
    await db
      .update(vocabEntries)
      .set({
        deleteCandidate: Boolean(entry.deleteCandidate),
        deleteRequestedAt: toDateOrNull(entry.deleteRequestedAt),
        archivedAt: toDateOrNull(entry.archivedAt),
      })
      .where(eq(vocabEntries.slug, entry.slug));
  }

  // 3. Senses FSRS + suspension state (reset to clean defaults, then batch-update via VALUES)
  await db.update(vocabSenses).set({
    fsrsState: 0,
    due: new Date(),
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    learningSteps: 0,
    lastReview: null,
    skipCount: 0,
    version: 0,
    suspended: false,
    suspendedReason: null,
    suspendedAt: null,
  });

  const nonDefaultSenses = matchedSenses.filter(
    (s) =>
      s.fsrsState !== 0 ||
      s.reps > 0 ||
      s.lapses > 0 ||
      s.skipCount > 0 ||
      s.version > 0 ||
      s.suspended ||
      s.archivedAt !== null ||
      s.lastReview !== null
  );

  for (const batch of chunkArray(nonDefaultSenses, 100)) {
    const valueTuples = batch.map((s) => {
      const dueIso = (toDateOrNull(s.due) ?? new Date()).toISOString();
      const lastReviewIso = toDateOrNull(s.lastReview)?.toISOString() ?? null;
      const suspendedAtIso = toDateOrNull(s.suspendedAt)?.toISOString() ?? null;
      const archivedAtIso = toDateOrNull(s.archivedAt)?.toISOString() ?? null;
      return sql`(
        ${s.id}::text,
        ${Math.round(s.fsrsState)}::integer,
        ${dueIso}::timestamptz,
        ${Number(s.stability) || 0}::double precision,
        ${Number(s.difficulty) || 0}::double precision,
        ${Math.round(s.elapsedDays) || 0}::integer,
        ${Math.round(s.scheduledDays) || 0}::integer,
        ${Math.round(s.reps) || 0}::integer,
        ${Math.round(s.lapses) || 0}::integer,
        ${Math.round(s.learningSteps) || 0}::integer,
        ${lastReviewIso}::timestamptz,
        ${Math.round(s.skipCount) || 0}::integer,
        ${Math.round(s.version) || 0}::integer,
        ${Boolean(s.suspended)}::boolean,
        ${s.suspendedReason ?? null}::text,
        ${suspendedAtIso}::timestamptz,
        ${archivedAtIso}::timestamptz
      )`;
    });

    await db.execute(sql`
      UPDATE vocab_senses AS vs
      SET
        fsrs_state = v.fsrs_state,
        due = v.due,
        stability = v.stability,
        difficulty = v.difficulty,
        elapsed_days = v.elapsed_days,
        scheduled_days = v.scheduled_days,
        reps = v.reps,
        lapses = v.lapses,
        learning_steps = v.learning_steps,
        last_review = v.last_review,
        skip_count = v.skip_count,
        version = v.version,
        suspended = v.suspended,
        suspended_reason = v.suspended_reason,
        suspended_at = v.suspended_at,
        archived_at = v.archived_at
      FROM (
        VALUES ${sql.join(valueTuples, sql`, `)}
      ) AS v(
        id,
        fsrs_state,
        due,
        stability,
        difficulty,
        elapsed_days,
        scheduled_days,
        reps,
        lapses,
        learning_steps,
        last_review,
        skip_count,
        version,
        suspended,
        suspended_reason,
        suspended_at,
        archived_at
      )
      WHERE vs.id = v.id
    `);
  }

  // 4. Review logs (replace cleanly preserving original IDs + reset sequence)
  await db.delete(reviewLogs);
  for (const batch of chunkArray(matchedLogs, 150)) {
    await db.insert(reviewLogs).values(
      batch.map((l) => ({
        id: l.id,
        senseId: l.senseId,
        rating: l.rating,
        stateBefore: l.stateBefore,
        reviewedAt: toDateOrNull(l.reviewedAt) ?? new Date(),
        durationMs: l.durationMs ?? null,
        sessionId: l.sessionId ?? null,
        clientReviewId: l.clientReviewId ?? null,
        previousState: l.previousState ?? null,
      }))
    );
  }
  await db.execute(sql`
    SELECT setval(
      pg_get_serial_sequence('review_logs', 'id'),
      COALESCE((SELECT MAX(id) FROM review_logs), 1),
      (SELECT COUNT(*) > 0 FROM review_logs)
    )
  `);

  // 5. Web inbox (replace cleanly preserving original IDs + reset sequence)
  await db.delete(webInbox);
  for (const batch of chunkArray(sortedInbox, 150)) {
    await db.insert(webInbox).values(
      batch.map((w) => ({
        id: w.id,
        word: w.word,
        normalizedWord: w.normalizedWord,
        contextSentence: w.contextSentence ?? null,
        sourceSenseId: w.sourceSenseId ?? null,
        quickMeaning: w.quickMeaning ?? null,
        status: w.status || "pending",
        createdAt: toDateOrNull(w.createdAt) ?? new Date(),
      }))
    );
  }
  await db.execute(sql`
    SELECT setval(
      pg_get_serial_sequence('web_inbox', 'id'),
      COALESCE((SELECT MAX(id) FROM web_inbox), 1),
      (SELECT COUNT(*) > 0 FROM web_inbox)
    )
  `);

  bumpCatalogCacheVersion();
  return summary;
}
