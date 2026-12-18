import { and, eq, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { reviewLogs, type PreviousSenseSnapshot } from "@/db/schema";
import type { RatingValue } from "@/lib/fsrs";

export interface ScheduledSenseFields {
  fsrsState: number;
  due: Date;
  stability: number;
  difficulty: number;
  elapsedDays: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  learningSteps: number;
  lastReview: Date | null;
}

export interface CommitAtomicReviewInput {
  senseId: string;
  expectedVersion: number;
  rating: RatingValue;
  stateBefore: number;
  now: Date;
  durationMs: number | null;
  sessionId: string | null;
  clientReviewId: string | null;
  previousState: PreviousSenseSnapshot;
  nextFields: ScheduledSenseFields;
}

export interface UndoAtomicReviewInput {
  logId: number;
  senseId: string;
  expectedVersion: number;
  restoredFields: ScheduledSenseFields & {
    skipCount: number;
    version: number;
  };
}

function extractExecuteRows<T extends Record<string, unknown>>(
  result: unknown
): T[] {
  if (Array.isArray(result)) {
    return result as T[];
  }
  if (
    result &&
    typeof result === "object" &&
    "rows" in result &&
    Array.isArray((result as { rows?: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Updates `vocab_senses` (with optimistic version/active guard) and inserts the
 * corresponding `review_logs` row inside a single PostgreSQL statement CTE so
 * partial commits cannot happen across Neon HTTP or PGlite.
 */
export async function commitAtomicReview(
  db: AppDatabase,
  input: CommitAtomicReviewInput
): Promise<{ logId: number } | null> {
  const { nextFields } = input;
  const dueIso = nextFields.due.toISOString();
  const lastReviewIso = nextFields.lastReview
    ? nextFields.lastReview.toISOString()
    : null;
  const reviewedAtIso = input.now.toISOString();
  const previousStateJson = JSON.stringify(input.previousState);

  const result = await db.execute(sql`
    WITH updated_sense AS (
      UPDATE vocab_senses
      SET
        fsrs_state = ${nextFields.fsrsState}::integer,
        due = ${dueIso}::timestamptz,
        stability = ${nextFields.stability}::double precision,
        difficulty = ${nextFields.difficulty}::double precision,
        elapsed_days = ${nextFields.elapsedDays}::integer,
        scheduled_days = ${nextFields.scheduledDays}::integer,
        reps = ${nextFields.reps}::integer,
        lapses = ${nextFields.lapses}::integer,
        learning_steps = ${nextFields.learningSteps}::integer,
        last_review = ${lastReviewIso}::timestamptz,
        skip_count = 0,
        version = ${input.expectedVersion + 1}::integer
      WHERE id = ${input.senseId}::text
        AND version = ${input.expectedVersion}::integer
        AND archived_at IS NULL
        AND suspended = false
      RETURNING id
    ),
    inserted_log AS (
      INSERT INTO review_logs (
        sense_id,
        rating,
        state_before,
        reviewed_at,
        duration_ms,
        session_id,
        client_review_id,
        previous_state
      )
      SELECT
        u.id,
        ${input.rating}::integer,
        ${input.stateBefore}::integer,
        ${reviewedAtIso}::timestamptz,
        ${input.durationMs}::integer,
        ${input.sessionId}::text,
        ${input.clientReviewId}::text,
        ${previousStateJson}::jsonb
      FROM updated_sense u
      RETURNING id
    )
    SELECT id AS log_id FROM inserted_log
  `);

  const rows = extractExecuteRows<{ log_id: number | string }>(result);
  if (rows.length === 0) {
    return null;
  }

  const logId = Number(rows[0].log_id);
  if (!Number.isInteger(logId) || logId <= 0) {
    throw new Error("Invalid log_id returned by atomic review CTE");
  }
  return { logId };
}

/**
 * Atomically restores `vocab_senses` from a review's snapshot and deletes the
 * target `review_logs` row only when it is still the latest log for that sense
 * and the optimistic version matches.
 */
export async function undoAtomicReview(
  db: AppDatabase,
  input: UndoAtomicReviewInput
): Promise<{ restoredSenseId: string; deletedLogId: number } | null> {
  const { restoredFields } = input;
  const dueIso = restoredFields.due.toISOString();
  const lastReviewIso = restoredFields.lastReview
    ? restoredFields.lastReview.toISOString()
    : null;

  const result = await db.execute(sql`
    WITH latest_eligible_log AS (
      SELECT id, sense_id
      FROM review_logs
      WHERE id = ${input.logId}::integer
        AND sense_id = ${input.senseId}::text
        AND id = (
          SELECT MAX(rl2.id)
          FROM review_logs rl2
          WHERE rl2.sense_id = ${input.senseId}::text
        )
        AND previous_state IS NOT NULL
    ),
    restored_sense AS (
      UPDATE vocab_senses vs
      SET
        fsrs_state = ${restoredFields.fsrsState}::integer,
        due = ${dueIso}::timestamptz,
        stability = ${restoredFields.stability}::double precision,
        difficulty = ${restoredFields.difficulty}::double precision,
        elapsed_days = ${restoredFields.elapsedDays}::integer,
        scheduled_days = ${restoredFields.scheduledDays}::integer,
        reps = ${restoredFields.reps}::integer,
        lapses = ${restoredFields.lapses}::integer,
        learning_steps = ${restoredFields.learningSteps}::integer,
        last_review = ${lastReviewIso}::timestamptz,
        skip_count = ${restoredFields.skipCount}::integer,
        version = ${restoredFields.version}::integer
      FROM latest_eligible_log lel
      WHERE vs.id = lel.sense_id
        AND vs.version = ${input.expectedVersion}::integer
      RETURNING vs.id, lel.id AS target_log_id
    ),
    deleted_log AS (
      DELETE FROM review_logs rl
      USING restored_sense rs
      WHERE rl.id = rs.target_log_id
      RETURNING rl.id AS deleted_log_id
    )
    SELECT rs.id AS restored_sense_id, dl.deleted_log_id
    FROM restored_sense rs
    JOIN deleted_log dl ON dl.deleted_log_id = rs.target_log_id
  `);

  const rows = extractExecuteRows<{
    restored_sense_id: string;
    deleted_log_id: number | string;
  }>(result);
  if (rows.length === 0) {
    return null;
  }

  const deletedLogId = Number(rows[0].deleted_log_id);
  if (!Number.isInteger(deletedLogId) || deletedLogId <= 0) {
    throw new Error("Invalid deleted_log_id returned by atomic undo CTE");
  }
  return {
    restoredSenseId: rows[0].restored_sense_id,
    deletedLogId,
  };
}

export async function countSessionAgainReviews(
  db: AppDatabase,
  sessionId: string,
  senseId: string
): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(reviewLogs)
    .where(
      and(
        eq(reviewLogs.sessionId, sessionId),
        eq(reviewLogs.senseId, senseId),
        eq(reviewLogs.rating, 1)
      )
    );
  return Number(rows[0]?.count ?? 0);
}
