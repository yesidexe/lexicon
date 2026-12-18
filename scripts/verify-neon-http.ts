#!/usr/bin/env npx tsx
/**
 * Script reproducible para verificar en una base/branch de TEST de Neon
 * (nunca en la base de producción) la sintaxis, retorno y rollback atómico
 * de los CTEs de repaso y deshacer usando drizzle-orm/neon-http.
 *
 * Uso:
 *   NEON_TEST_DATABASE_URL="postgres://..." npm run db:verify-neon
 */

import assert from "node:assert/strict";
import { neon } from "@neondatabase/serverless";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";
import type { AppDatabase } from "../src/db";
import { commitAtomicReview, undoAtomicReview } from "../src/db/reviews";
import * as schema from "../src/db/schema";
import { ensureSchema } from "../src/db/sync";

async function main(): Promise<void> {
  const testUrl = process.env.NEON_TEST_DATABASE_URL?.trim();
  if (!testUrl) {
    console.error(
      "Define NEON_TEST_DATABASE_URL apuntando a un branch/DB de pruebas en Neon (no usar producción)."
    );
    process.exit(1);
  }

  const client = neon(testUrl);
  const db = drizzle({ client, schema }) as unknown as AppDatabase;
  await ensureSchema(db);

  const stamp = Date.now();
  const slug = `_neon_verify_${stamp}`;
  const senseId = `${slug}-1`;

  await db.insert(schema.vocabEntries).values({
    slug,
    term: slug,
    pos: "noun",
    pronunciationEs: "test",
    ipa: "/test/",
    tags: ["test"],
    sourceIds: [],
    orderIndex: 99999,
  });
  await db.insert(schema.vocabSenses).values({
    id: senseId,
    entrySlug: slug,
    orderIndex: 1,
    meaningEs: "verificación neon http",
    pattern: null,
    en: `Verify **${slug}** CTE atomicity.`,
    es: "Verifica atomicidad CTE en Neon HTTP.",
    note: null,
  });

  const now = new Date();
  try {
    // 1. Escritura atómica feliz
    const committed = await commitAtomicReview(db, {
      senseId,
      expectedVersion: 0,
      rating: 3,
      stateBefore: 0,
      now,
      durationMs: null,
      sessionId: slug,
      clientReviewId: `key-${stamp}`,
      previousState: {
        fsrsState: 0,
        due: now.toISOString(),
        stability: 0,
        difficulty: 0,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 0,
        lapses: 0,
        learningSteps: 0,
        lastReview: null,
        skipCount: 0,
      },
      nextFields: {
        fsrsState: 1,
        due: new Date(now.getTime() + 60_000),
        stability: 2.1,
        difficulty: 5.0,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 1,
        lapses: 0,
        learningSteps: 1,
        lastReview: now,
      },
    });
    assert.ok(committed && committed.logId > 0, "Debe retornar logId válido");

    // 2. Versión obsoleta devuelve null sin crear log
    const conflict = await commitAtomicReview(db, {
      senseId,
      expectedVersion: 0,
      rating: 4,
      stateBefore: 0,
      now,
      durationMs: 300,
      sessionId: null,
      clientReviewId: `conflict-${stamp}`,
      previousState: {
        fsrsState: 0,
        due: now.toISOString(),
        stability: 0,
        difficulty: 0,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 0,
        lapses: 0,
        learningSteps: 0,
        lastReview: null,
        skipCount: 0,
      },
      nextFields: {
        fsrsState: 2,
        due: new Date(now.getTime() + 86_400_000),
        stability: 3.0,
        difficulty: 4.5,
        elapsedDays: 0,
        scheduledDays: 1,
        reps: 2,
        lapses: 0,
        learningSteps: 0,
        lastReview: now,
      },
    });
    assert.equal(conflict, null, "Conflicto de versión debe retornar null");

    // 3. Fallo en INSERT dentro del CTE debe revertir UPDATE en vocab_senses
    await db.execute(sql`
      CREATE OR REPLACE FUNCTION fail_neon_verify_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.sense_id = ${senseId} THEN
          RAISE EXCEPTION 'NEON_VERIFY_INSERT_ROLLBACK';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.execute(sql`
      CREATE TRIGGER trg_fail_neon_verify_insert
      BEFORE INSERT ON review_logs
      FOR EACH ROW EXECUTE FUNCTION fail_neon_verify_insert();
    `);

    let threwOnInsert = false;
    try {
      await commitAtomicReview(db, {
        senseId,
        expectedVersion: 1,
        rating: 2,
        stateBefore: 1,
        now,
        durationMs: 500,
        sessionId: null,
        clientReviewId: `fault-${stamp}`,
        previousState: {
          fsrsState: 1,
          due: now.toISOString(),
          stability: 2.1,
          difficulty: 5.0,
          elapsedDays: 0,
          scheduledDays: 0,
          reps: 1,
          lapses: 0,
          learningSteps: 1,
          lastReview: now.toISOString(),
          skipCount: 0,
        },
        nextFields: {
          fsrsState: 1,
          due: new Date(now.getTime() + 300_000),
          stability: 2.2,
          difficulty: 5.2,
          elapsedDays: 0,
          scheduledDays: 0,
          reps: 2,
          lapses: 0,
          learningSteps: 1,
          lastReview: now,
        },
      });
    } catch {
      threwOnInsert = true;
    } finally {
      await db.execute(
        sql`DROP TRIGGER IF EXISTS trg_fail_neon_verify_insert ON review_logs`
      );
      await db.execute(
        sql`DROP FUNCTION IF EXISTS fail_neon_verify_insert()`
      );
    }
    assert.equal(threwOnInsert, true, "Debe propagar error cuando falla INSERT");

    const [afterFault] = await db
      .select()
      .from(schema.vocabSenses)
      .where(eq(schema.vocabSenses.id, senseId));
    assert.equal(afterFault.version, 1, "version no debe avanzar tras rollback");
    assert.equal(afterFault.reps, 1, "reps no debe avanzar tras rollback");

    // 4. Undo atómico por CTE
    const undone = await undoAtomicReview(db, {
      logId: committed.logId,
      senseId,
      expectedVersion: 1,
      restoredFields: {
        fsrsState: 0,
        due: now,
        stability: 0,
        difficulty: 0,
        elapsedDays: 0,
        scheduledDays: 0,
        reps: 0,
        lapses: 0,
        learningSteps: 0,
        lastReview: null,
        skipCount: 0,
        version: 2,
      },
    });
    assert.equal(undone?.deletedLogId, committed.logId);

    const [afterUndo] = await db
      .select()
      .from(schema.vocabSenses)
      .where(eq(schema.vocabSenses.id, senseId));
    assert.equal(afterUndo.version, 2);
    assert.equal(afterUndo.reps, 0);

    console.log("NEON_HTTP_CTE_VERIFIED:", {
      committedLogId: committed.logId,
      deletedLogId: undone?.deletedLogId,
    });
  } finally {
    await db
      .delete(schema.vocabEntries)
      .where(eq(schema.vocabEntries.slug, slug));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
