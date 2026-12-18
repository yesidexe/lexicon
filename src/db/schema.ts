import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export interface PreviousSenseSnapshot {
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
}

export const vocabEntries = pgTable("vocab_entries", {
  slug: text("slug").primaryKey(),
  term: text("term").notNull(),
  pos: text("pos").notNull(),
  pronunciationEs: text("pronunciation_es").notNull(),
  ipa: text("ipa").notNull(),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  sourceIds: jsonb("source_ids").$type<number[]>().notNull().default([]),
  orderIndex: integer("order_index").notNull().default(0),
  deleteCandidate: boolean("delete_candidate").notNull().default(false),
  deleteRequestedAt: timestamp("delete_requested_at", { withTimezone: true }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const vocabSenses = pgTable(
  "vocab_senses",
  {
    id: text("id").primaryKey(),
    entrySlug: text("entry_slug")
      .notNull()
      .references(() => vocabEntries.slug, { onDelete: "cascade" }),
    orderIndex: integer("order_index").notNull(),
    meaningEs: text("meaning_es").notNull(),
    pattern: text("pattern"),
    en: text("en").notNull(),
    es: text("es").notNull(),
    note: text("note"),
    // FSRS scheduling state (atomic per sense)
    fsrsState: integer("fsrs_state").notNull().default(0), // 0=New, 1=Learning, 2=Review, 3=Relearning
    due: timestamp("due", { withTimezone: true }).notNull().defaultNow(),
    stability: doublePrecision("stability").notNull().default(0),
    difficulty: doublePrecision("difficulty").notNull().default(0),
    elapsedDays: integer("elapsed_days").notNull().default(0),
    scheduledDays: integer("scheduled_days").notNull().default(0),
    reps: integer("reps").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    learningSteps: integer("learning_steps").notNull().default(0),
    lastReview: timestamp("last_review", { withTimezone: true }),
    skipCount: integer("skip_count").notNull().default(0),
    version: integer("version").notNull().default(0),
    suspended: boolean("suspended").notNull().default(false),
    suspendedReason: text("suspended_reason"),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    index("vocab_senses_entry_slug_idx").on(table.entrySlug),
    index("vocab_senses_due_idx").on(table.due),
    index("vocab_senses_state_idx").on(table.fsrsState),
  ]
);

export const reviewLogs = pgTable(
  "review_logs",
  {
    id: serial("id").primaryKey(),
    senseId: text("sense_id")
      .notNull()
      .references(() => vocabSenses.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(), // 1=Again, 2=Hard, 3=Good, 4=Easy
    stateBefore: integer("state_before").notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    durationMs: integer("duration_ms"),
    sessionId: text("session_id"),
    clientReviewId: text("client_review_id"),
    previousState: jsonb("previous_state").$type<PreviousSenseSnapshot | null>(),
  },
  (table) => [
    index("review_logs_reviewed_at_idx").on(table.reviewedAt),
    index("review_logs_sense_id_idx").on(table.senseId),
    index("review_logs_session_idx").on(table.sessionId, table.senseId),
    uniqueIndex("review_logs_client_review_uidx").on(table.clientReviewId),
  ]
);

export const webInbox = pgTable(
  "web_inbox",
  {
    id: serial("id").primaryKey(),
    word: text("word").notNull(),
    normalizedWord: text("normalized_word").notNull().unique(),
    contextSentence: text("context_sentence"),
    sourceSenseId: text("source_sense_id"),
    quickMeaning: text("quick_meaning"),
    status: text("status").notNull().default("pending"), // 'pending' | 'processed'
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("web_inbox_status_idx").on(table.status)]
);

export const syncMeta = pgTable("sync_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type VocabEntryRow = typeof vocabEntries.$inferSelect;
export type VocabSenseRow = typeof vocabSenses.$inferSelect;
export type ReviewLogRow = typeof reviewLogs.$inferSelect;
export type WebInboxRow = typeof webInbox.$inferSelect;
