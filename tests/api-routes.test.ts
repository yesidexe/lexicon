import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { neon, neonConfig } from "@neondatabase/serverless";
import { eq, sql } from "drizzle-orm";
import { drizzle as drizzleNeonHttp } from "drizzle-orm/neon-http";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import vocabularyJson from "../data/vocabulary.json";
import { getDb, resetDbForTest, type AppDatabase } from "@/db";
import {
  commitAtomicReview,
  undoAtomicReview,
} from "@/db/reviews";
import * as schema from "@/db/schema";
import { reviewLogs, vocabEntries, vocabSenses, webInbox } from "@/db/schema";
import { ensureSchema, resetSyncForTest } from "@/db/sync";
import { SESSION_COOKIE_NAME, signSessionToken } from "@/lib/auth-edge";
import { resetCatalogRuntimeCacheForTest } from "@/lib/catalog-cache";
import { ApiError } from "@/lib/api-client";
import {
  classifyReviewPostError,
  resolvePendingReviewAttempt,
} from "@/lib/review-retry";
import { GET as backupGet } from "@/app/api/backup/route";
import { POST as inboxPost } from "@/app/api/inbox/route";
import { PATCH as librarySensesPatch } from "@/app/api/library/senses/route";
import { POST as reviewPost } from "@/app/api/review/route";
import { POST as reviewSkipPost } from "@/app/api/review/skip/route";
import { POST as reviewUndoPost } from "@/app/api/review/undo/route";
import {
  GET as settingsGet,
  PUT as settingsPut,
} from "@/app/api/settings/route";
import { GET as statsGet } from "@/app/api/stats/route";

let mockSessionToken: string | null = null;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === SESSION_COOKIE_NAME && mockSessionToken
        ? { name, value: mockSessionToken }
        : undefined,
  }),
}));

function jsonRequest(
  url: string,
  method: string,
  body?: unknown
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function rawTextRequest(url: string, method: string, rawBody: string): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });
}

const RAW_TEXT_OID_PASSTHROUGH = Object.fromEntries(
  [16, 20, 21, 23, 25, 114, 700, 701, 1043, 1082, 1114, 1184, 3802].map(
    (oid) => [oid, (v: string) => v]
  )
);

async function createSimulatedNeonHttpDb() {
  const pglite = new PGlite();
  await pglite.waitReady;

  const pgliteDb = drizzlePglite({ client: pglite, schema }) as unknown as AppDatabase;
  await ensureSchema(pgliteDb);

  const prevFetch = neonConfig.fetchFunction;
  const transportLog: { query: string; params: unknown[] }[] = [];

  neonConfig.fetchFunction = async (
    _input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      params?: unknown[];
    };
    const queryText = parsed.query ?? "";
    const params = parsed.params ?? [];
    transportLog.push({ query: queryText, params });

    try {
      const res = await pglite.query<unknown[]>(queryText, params, {
        rowMode: "array",
        parsers: RAW_TEXT_OID_PASSTHROUGH,
      });
      const rows = res.rows.map((row) =>
        row.map((cell) =>
          cell === null || cell === undefined ? null : String(cell)
        )
      );
      return new Response(JSON.stringify({ fields: res.fields, rows }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (err) {
      const pgErr = err as { message?: string; code?: string };
      return new Response(
        JSON.stringify({
          message: pgErr.message ?? "PostgreSQL error",
          code: pgErr.code,
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
  };

  const neonClient = neon("postgres://test:test@neon-sim.local/neondb");
  const neonDb = drizzleNeonHttp({
    client: neonClient,
    schema,
  }) as unknown as AppDatabase;

  return {
    neonDb,
    pglite,
    transportLog,
    restore: () => {
      neonConfig.fetchFunction = prevFetch;
    },
  };
}

describe("R-01: client retry key reuse and error classification", () => {
  it("reuses the pending clientReviewId on same-card retries and rotates on card change", () => {
    let counter = 0;
    const generateId = () => `uuid-${++counter}`;

    const firstAttempt = resolvePendingReviewAttempt(null, {
      senseId: "quite-1",
      rating: 3,
      durationMs: 1800,
      generateId,
    });
    expect(firstAttempt.clientReviewId).toBe("uuid-1");

    // Transient failure on the same card keeps the exact same idempotency key
    const retriedAttempt = resolvePendingReviewAttempt(firstAttempt, {
      senseId: "quite-1",
      rating: 3,
      durationMs: 2500,
      generateId,
    });
    expect(retriedAttempt.clientReviewId).toBe("uuid-1");
    expect(retriedAttempt.durationMs).toBe(1800);

    // Next card gets a fresh clientReviewId
    const nextCardAttempt = resolvePendingReviewAttempt(firstAttempt, {
      senseId: "while-1",
      rating: 4,
      durationMs: 900,
      generateId,
    });
    expect(nextCardAttempt.clientReviewId).toBe("uuid-2");
  });

  it("distinguishes definite 4xx non-saved errors from ambiguous network/5xx errors", () => {
    const attempt = {
      senseId: "quite-1",
      rating: 3 as const,
      clientReviewId: "uuid-99",
      durationMs: 1200,
    };

    const conflict = classifyReviewPostError(
      new ApiError("Conflicto al guardar: la tarjeta cambió en otra pestaña.", 409),
      attempt
    );
    expect(conflict.isAmbiguous).toBe(false);
    expect(conflict.status).toBe(409);
    expect(conflict.message).toContain("No se guardó");

    const networkDrop = classifyReviewPostError(
      new TypeError("Failed to fetch"),
      attempt
    );
    expect(networkDrop.isAmbiguous).toBe(true);
    expect(networkDrop.status).toBeNull();
    expect(networkDrop.message).toContain("pudo haberse guardado");

    const server502 = classifyReviewPostError(
      new ApiError("Bad Gateway", 502),
      attempt
    );
    expect(server502.isAmbiguous).toBe(true);
    expect(server502.status).toBe(502);
  });
});

describe("R-01, R-02 & R-05: API route integration over PGlite", () => {
  beforeEach(async () => {
    process.env.PGLITE_MEMORY = "1";
    process.env.AUTH_SESSION_SECRET = "test-secret-0123456789abcdef0123456789";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
    resetCatalogRuntimeCacheForTest();
    mockSessionToken = await signSessionToken("polyglot_tester", 3600);
  });

  afterAll(() => {
    mockSessionToken = null;
  });

  it("rejects unauthenticated callers with 401 and no-store headers", async () => {
    mockSessionToken = null;

    const r1 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
      })
    );
    expect(r1.status).toBe(401);
    expect(r1.headers.get("cache-control")).toContain("no-store");

    const r2 = await backupGet();
    expect(r2.status).toBe(401);
  });

  it("deduplicates clientReviewId and returns accurate againCountInSession on retry", async () => {
    const sessionId = "session-again-count-check";
    const key1 = "11111111-1111-4111-8111-111111111111";
    const key2 = "22222222-2222-4222-8222-222222222222";

    const res1 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 1,
        sessionId,
        clientReviewId: key1,
        durationMs: 1400,
      })
    );
    expect(res1.status).toBe(200);
    const json1 = await res1.json();
    expect(json1.deduplicated).toBe(false);
    expect(json1.appliedRating).toBe(1);
    expect(json1.againCountInSession).toBe(1);

    // Retry same clientReviewId: must NOT double-advance FSRS and MUST return real againCountInSession (1, not 0)
    const retry1 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 1,
        sessionId,
        clientReviewId: key1,
      })
    );
    expect(retry1.status).toBe(200);
    const retryJson1 = await retry1.json();
    expect(retryJson1.deduplicated).toBe(true);
    expect(retryJson1.logId).toBe(json1.logId);
    expect(retryJson1.appliedRating).toBe(1);
    expect(retryJson1.againCountInSession).toBe(1);

    // Second "Again" in the same session, then deduplicated retry -> count must be 2
    const res2 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 1,
        sessionId,
        clientReviewId: key2,
      })
    );
    const json2 = await res2.json();
    expect(json2.againCountInSession).toBe(2);

    const retry2 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 1,
        sessionId,
        clientReviewId: key2,
      })
    );
    const retryJson2 = await retry2.json();
    expect(retryJson2.deduplicated).toBe(true);
    expect(retryJson2.againCountInSession).toBe(2);

    const db = await getDb();
    const logs = await db
      .select()
      .from(reviewLogs)
      .where(eq(reviewLogs.senseId, "quite-1"));
    expect(logs).toHaveLength(2);
    const [senseRow] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));
    expect(senseRow.version).toBe(2);
  });

  it("handles concurrent conflicting POSTs cleanly (1 wins 200, 1 gets 409) and identical concurrent retries cleanly", async () => {
    const [a, b] = await Promise.all([
      reviewPost(
        jsonRequest("http://localhost/api/review", "POST", {
          senseId: "quite-1",
          rating: 3,
          clientReviewId: "aaaa1111-1111-4111-8111-111111111111",
        })
      ),
      reviewPost(
        jsonRequest("http://localhost/api/review", "POST", {
          senseId: "quite-1",
          rating: 4,
          clientReviewId: "bbbb2222-2222-4222-8222-222222222222",
        })
      ),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);

    const db = await getDb();
    const logsAfterConflict = await db
      .select()
      .from(reviewLogs)
      .where(eq(reviewLogs.senseId, "quite-1"));
    expect(logsAfterConflict).toHaveLength(1);

    // Concurrent identical retries on another fresh card both resolve cleanly with 1 DB write
    const sameKey = "cccc3333-3333-4333-8333-333333333333";
    const [c1, c2] = await Promise.all([
      reviewPost(
        jsonRequest("http://localhost/api/review", "POST", {
          senseId: "quite-2",
          rating: 3,
          clientReviewId: sameKey,
        })
      ),
      reviewPost(
        jsonRequest("http://localhost/api/review", "POST", {
          senseId: "quite-2",
          rating: 3,
          clientReviewId: sameKey,
        })
      ),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);

    const logsSameKey = await db
      .select()
      .from(reviewLogs)
      .where(eq(reviewLogs.senseId, "quite-2"));
    expect(logsSameKey).toHaveLength(1);
    const [sense2] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-2"));
    expect(sense2.version).toBe(1);
    expect(sense2.reps).toBe(1);
  });

  it("rolls back vocab_senses atomically when review_logs INSERT fails inside the CTE", async () => {
    // Bootstrap schema before installing fault trigger
    await settingsGet();
    const db = await getDb();

    const [before] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));

    await db.execute(sql`
      CREATE OR REPLACE FUNCTION fail_review_log_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'SIMULATED_LOG_INSERT_FAILURE';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.execute(sql`
      CREATE TRIGGER trg_fail_review_log_insert
      BEFORE INSERT ON review_logs
      FOR EACH ROW EXECUTE FUNCTION fail_review_log_insert();
    `);

    const failedRes = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
        clientReviewId: "dddd4444-4444-4444-8444-444444444444",
      })
    );
    expect(failedRes.status).toBe(500);
    expect(failedRes.headers.get("cache-control")).toContain("no-store");

    // CTE guarantee: vocab_senses was NOT bumped or scheduled, and 0 logs exist
    const [afterFail] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));
    expect(afterFail.version).toBe(before.version);
    expect(afterFail.reps).toBe(before.reps);
    expect(afterFail.fsrsState).toBe(before.fsrsState);
    expect(afterFail.skipCount).toBe(before.skipCount);
    expect(new Date(afterFail.due).toISOString()).toBe(
      new Date(before.due).toISOString()
    );

    const logsAfterFail = await db
      .select()
      .from(reviewLogs)
      .where(eq(reviewLogs.senseId, "quite-1"));
    expect(logsAfterFail).toHaveLength(0);

    // Clean up trigger and verify card works immediately afterward
    await db.execute(sql`DROP TRIGGER trg_fail_review_log_insert ON review_logs`);
    await db.execute(sql`DROP FUNCTION fail_review_log_insert()`);

    const okRes = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
        clientReviewId: "dddd4444-4444-4444-8444-444444444444",
      })
    );
    expect(okRes.status).toBe(200);
  });

  it("enforces last-log undo, atomic rollback on DELETE failure, and exact FSRS restore", async () => {
    // Prepare card with skipCount=2 before reviewing
    await reviewSkipPost(
      jsonRequest("http://localhost/api/review/skip", "POST", {
        senseId: "quite-1",
      })
    );
    await reviewSkipPost(
      jsonRequest("http://localhost/api/review/skip", "POST", {
        senseId: "quite-1",
      })
    );

    const db = await getDb();
    const [beforeReview] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));
    expect(beforeReview.skipCount).toBe(2);

    const r1 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
      })
    );
    const j1 = await r1.json();

    const r2 = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 1,
      })
    );
    const j2 = await r2.json();

    // Cannot undo older log when a newer review exists
    const nonLatestUndo = await reviewUndoPost(
      jsonRequest("http://localhost/api/review/undo", "POST", {
        logId: j1.logId,
      })
    );
    expect(nonLatestUndo.status).toBe(409);

    // Fault inject DELETE failure inside review_logs
    await db.execute(sql`
      CREATE OR REPLACE FUNCTION fail_review_log_delete() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'SIMULATED_LOG_DELETE_FAILURE';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.execute(sql`
      CREATE TRIGGER trg_fail_review_log_delete
      BEFORE DELETE ON review_logs
      FOR EACH ROW EXECUTE FUNCTION fail_review_log_delete();
    `);

    const [beforeUndoFail] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));

    const failedUndo = await reviewUndoPost(
      jsonRequest("http://localhost/api/review/undo", "POST", {
        logId: j2.logId,
      })
    );
    expect(failedUndo.status).toBe(500);
    expect(failedUndo.headers.get("cache-control")).toContain("no-store");

    // Atomic undo guarantees vocab_senses was rolled back when DELETE threw
    const [afterUndoFail] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));
    expect(afterUndoFail.version).toBe(beforeUndoFail.version);
    expect(afterUndoFail.reps).toBe(beforeUndoFail.reps);

    await db.execute(sql`DROP TRIGGER trg_fail_review_log_delete ON review_logs`);
    await db.execute(sql`DROP FUNCTION fail_review_log_delete()`);

    // Concurrent duplicate undo calls -> 1 succeeds, 1 fails cleanly
    const [uA, uB] = await Promise.all([
      reviewUndoPost(
        jsonRequest("http://localhost/api/review/undo", "POST", { logId: j2.logId })
      ),
      reviewUndoPost(
        jsonRequest("http://localhost/api/review/undo", "POST", { logId: j2.logId })
      ),
    ]);
    const undoStatuses = [uA.status, uB.status].sort();
    expect(undoStatuses[0]).toBe(200);
    expect([404, 409]).toContain(undoStatuses[1]);

    // Undo remaining j1 to verify skipCount=2 & initial state restore cleanly
    const u1 = await reviewUndoPost(
      jsonRequest("http://localhost/api/review/undo", "POST", { logId: j1.logId })
    );
    expect(u1.status).toBe(200);
    const [restoredToStart] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));
    expect(restoredToStart.reps).toBe(0);
    expect(restoredToStart.fsrsState).toBe(0);
    expect(restoredToStart.skipCount).toBe(2);
  });

  it("blocks POST /api/review on suspended cards and covers skip, library/senses, inbox, settings, stats, backup, and R-05 guards", async () => {
    // 1. Skip limits (3 skips OK, 4th returns 409, rating resets skipCount)
    for (let i = 1; i <= 3; i++) {
      const skipRes = await reviewSkipPost(
        jsonRequest("http://localhost/api/review/skip", "POST", {
          senseId: "quite-2",
        })
      );
      expect(skipRes.status).toBe(200);
      const sj = await skipRes.json();
      expect(sj.skipCount).toBe(i);
      expect(sj.remainingSkips).toBe(3 - i);
    }
    const skip4 = await reviewSkipPost(
      jsonRequest("http://localhost/api/review/skip", "POST", {
        senseId: "quite-2",
      })
    );
    expect(skip4.status).toBe(409);

    // 2. Library PATCH: suspend -> POST /api/review rejects 409 -> restore -> delete_candidate
    const suspRes = await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        senseIds: ["quite-1"],
        suspended: true,
        reason: "too_easy",
      })
    );
    expect(suspRes.status).toBe(200);
    const suspJson = await suspRes.json();
    expect(suspJson.updatedIds).toEqual(["quite-1"]);

    const suspendedRate = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
      })
    );
    expect(suspendedRate.status).toBe(409);

    await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        senseIds: ["quite-1"],
        suspended: false,
      })
    );

    const dcRes = await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        action: "delete_candidate",
        entrySlug: "quite",
        deleteCandidate: true,
      })
    );
    expect(dcRes.status).toBe(200);
    expect((await dcRes.json()).entry.deleteCandidate).toBe(true);

    const missingEntryDc = await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        action: "delete_candidate",
        entrySlug: "does-not-exist-slug",
        deleteCandidate: true,
      })
    );
    expect(missingEntryDc.status).toBe(404);

    // 3. Inbox POST: matched in deck vs force: true + normalized dedup + length limit
    const matchRes = await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", { word: "quite" })
    );
    expect(matchRes.status).toBe(200);
    expect((await matchRes.json()).status).toBe("already_in_deck");

    const forceRes = await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", {
        word: "“Quite!”",
        contextSentence: "Not quite what I meant.",
        force: true,
      })
    );
    expect(forceRes.status).toBe(200);
    const fj = await forceRes.json();
    expect(fj.status).toBe("saved");
    expect(fj.forced).toBe(true);

    const dupInbox = await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", {
        word: "quite",
        force: true,
      })
    );
    expect((await dupInbox.json()).status).toBe("already_in_inbox");

    const tooLongRes = await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", {
        word: "a".repeat(121),
      })
    );
    expect(tooLongRes.status).toBe(400);

    // 4. Settings partial PUT preserves prior settings
    const put1 = await settingsPut(
      jsonRequest("http://localhost/api/settings", "PUT", {
        dailyNewLimit: 18,
        enablePhraseSelection: true,
      })
    );
    expect(put1.status).toBe(200);
    const put2 = await settingsPut(
      jsonRequest("http://localhost/api/settings", "PUT", {
        dailyNewLimit: 12,
      })
    );
    const s2 = await put2.json();
    expect(s2.dailyNewLimit).toBe(12);
    expect(s2.enablePhraseSelection).toBe(true);

    // 5. Stats: review mixture -> verify retentionRate, totalEntries, forecast
    await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
      })
    );
    await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-2",
        rating: 1,
      })
    );
    const statsRes = await statsGet();
    expect(statsRes.status).toBe(200);
    const stats = await statsRes.json();
    expect(stats.totalEntries).toBe(vocabularyJson.length);
    expect(stats.totalReviews).toBe(2);
    expect(stats.retentionRate).toBe(50);
    expect(stats.forecast.daily14d).toHaveLength(14);
    expect(stats.todayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // 6. Backup GET returns JSON download with user state
    const backupRes = await backupGet();
    expect(backupRes.status).toBe(200);
    expect(backupRes.headers.get("cache-control")).toContain("no-store");
    expect(backupRes.headers.get("content-disposition")).toContain(
      "lexicon-backup-"
    );
    const backupJson = JSON.parse(await backupRes.text()) as {
      reviewLogs: unknown[];
      webInbox: unknown[];
      entriesMeta: unknown[];
    };
    expect(backupJson.reviewLogs).toHaveLength(2);
    expect(backupJson.webInbox).toHaveLength(1);
    expect(backupJson.entriesMeta).toHaveLength(vocabularyJson.length);

    // 7. Malformed JSON validation & R-05 withApiHandler 500 JSON guarantee
    const badSkip = await reviewSkipPost(
      rawTextRequest("http://localhost/api/review/skip", "POST", "{bad")
    );
    expect(badSkip.status).toBe(400);
    expect(badSkip.headers.get("cache-control")).toContain("no-store");

    const db = await getDb();
    await db.execute(sql`ALTER TABLE review_logs RENAME TO review_logs_broken`);
    try {
      const undo500 = await reviewUndoPost(
        jsonRequest("http://localhost/api/review/undo", "POST", { logId: 1 })
      );
      expect(undo500.status).toBe(500);
      expect(undo500.headers.get("cache-control")).toContain("no-store");
      expect((await undo500.json()).error).toBeTruthy();

      const backup500 = await backupGet();
      expect(backup500.status).toBe(500);
      expect(backup500.headers.get("cache-control")).toContain("no-store");
    } finally {
      await db.execute(
        sql`ALTER TABLE review_logs_broken RENAME TO review_logs`
      );
    }

    await db.execute(sql`ALTER TABLE vocab_senses RENAME TO vocab_senses_broken`);
    try {
      const skip500 = await reviewSkipPost(
        jsonRequest("http://localhost/api/review/skip", "POST", {
          senseId: "quite-1",
        })
      );
      expect(skip500.status).toBe(500);
      expect(skip500.headers.get("cache-control")).toContain("no-store");

      const patch500 = await librarySensesPatch(
        jsonRequest("http://localhost/api/library/senses", "PATCH", {
          senseIds: ["quite-1"],
          suspended: true,
        })
      );
      expect(patch500.status).toBe(500);
      expect(patch500.headers.get("cache-control")).toContain("no-store");
    } finally {
      await db.execute(
        sql`ALTER TABLE vocab_senses_broken RENAME TO vocab_senses`
      );
    }
    expect(webInbox).toBeDefined();
    expect(vocabEntries).toBeDefined();
  });
});

describe("R-01: Drizzle neon-http HTTP SQL execution & rollback", () => {
  it("executes review and undo CTEs identically via @neondatabase/serverless neon-http", async () => {
    const sim = await createSimulatedNeonHttpDb();
    try {
      const now = new Date("2026-12-16T18:00:00.000Z");
      await sim.neonDb.insert(vocabEntries).values({
        slug: "neon-test",
        term: "neon test",
        pos: "noun",
        pronunciationEs: "ní-on",
        ipa: "/ˈniːɒn/",
        tags: ["test"],
        sourceIds: [],
        orderIndex: 1,
      });
      await sim.neonDb.insert(vocabSenses).values({
        id: "neon-test-1",
        entrySlug: "neon-test",
        orderIndex: 1,
        meaningEs: "prueba neon",
        pattern: null,
        en: "Run a **neon test** check.",
        es: "Ejecuta una prueba neon.",
        note: null,
      });

      const committed = await commitAtomicReview(sim.neonDb, {
        senseId: "neon-test-1",
        expectedVersion: 0,
        rating: 3,
        stateBefore: 0,
        now,
        durationMs: null,
        sessionId: "sess-neon-http",
        clientReviewId: "eeee5555-5555-4555-8555-555555555555",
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
          due: new Date(now.getTime() + 600_000),
          stability: 2.3,
          difficulty: 5.1,
          elapsedDays: 0,
          scheduledDays: 0,
          reps: 1,
          lapses: 0,
          learningSteps: 1,
          lastReview: null,
        },
      });
      expect(committed?.logId).toBeGreaterThan(0);
      expect(sim.transportLog.length).toBeGreaterThan(0);

      // Stale version returns null cleanly via neon-http without creating a log
      const stale = await commitAtomicReview(sim.neonDb, {
        senseId: "neon-test-1",
        expectedVersion: 0,
        rating: 3,
        stateBefore: 0,
        now,
        durationMs: 500,
        sessionId: null,
        clientReviewId: "ffff6666-6666-4666-8666-666666666666",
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
          stability: 3,
          difficulty: 5,
          elapsedDays: 0,
          scheduledDays: 1,
          reps: 2,
          lapses: 0,
          learningSteps: 0,
          lastReview: now,
        },
      });
      expect(stale).toBeNull();

      // Simulated DB insert fault over Neon HTTP status=400 must roll back vocab_senses
      await sim.pglite.exec(`
        CREATE OR REPLACE FUNCTION fail_neon_log_insert() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'NEON_SIM_INSERT_FAULT';
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_neon_log_insert
        BEFORE INSERT ON review_logs
        FOR EACH ROW EXECUTE FUNCTION fail_neon_log_insert();
      `);

      await expect(
        commitAtomicReview(sim.neonDb, {
          senseId: "neon-test-1",
          expectedVersion: 1,
          rating: 4,
          stateBefore: 1,
          now,
          durationMs: 400,
          sessionId: null,
          clientReviewId: "99999999-9999-4999-8999-999999999999",
          previousState: {
            fsrsState: 1,
            due: now.toISOString(),
            stability: 2.3,
            difficulty: 5.1,
            elapsedDays: 0,
            scheduledDays: 0,
            reps: 1,
            lapses: 0,
            learningSteps: 1,
            lastReview: null,
            skipCount: 0,
          },
          nextFields: {
            fsrsState: 2,
            due: new Date(now.getTime() + 86_400_000),
            stability: 4,
            difficulty: 4,
            elapsedDays: 0,
            scheduledDays: 1,
            reps: 2,
            lapses: 0,
            learningSteps: 0,
            lastReview: now,
          },
        })
      ).rejects.toThrow();

      const [stillVersion1] = await sim.neonDb
        .select()
        .from(vocabSenses)
        .where(eq(vocabSenses.id, "neon-test-1"));
      expect(stillVersion1.version).toBe(1);
      expect(stillVersion1.reps).toBe(1);

      await sim.pglite.exec(`
        DROP TRIGGER trg_fail_neon_log_insert ON review_logs;
        DROP FUNCTION fail_neon_log_insert();
      `);

      // Undo CTE over neon-http restores version 0 state and deletes log
      const undone = await undoAtomicReview(sim.neonDb, {
        logId: committed!.logId,
        senseId: "neon-test-1",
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
      expect(undone).toEqual({
        restoredSenseId: "neon-test-1",
        deletedLogId: committed!.logId,
      });

      const [afterUndo] = await sim.neonDb
        .select()
        .from(vocabSenses)
        .where(eq(vocabSenses.id, "neon-test-1"));
      expect(afterUndo.version).toBe(2);
      expect(afterUndo.reps).toBe(0);
    } finally {
      sim.restore();
      await sim.pglite.close();
    }
  });

  it.skipIf(!process.env.NEON_TEST_DATABASE_URL)(
    "optional live NEON_TEST_DATABASE_URL smoke test for atomic CTEs",
    async () => {
      const url = process.env.NEON_TEST_DATABASE_URL!;
      const client = neon(url);
      const db = drizzleNeonHttp({ client, schema }) as unknown as AppDatabase;
      const slug = `_neon_ci_tmp_${Date.now()}`;
      const senseId = `${slug}-1`;

      await ensureSchema(db);
      await db.insert(vocabEntries).values({
        slug,
        term: slug,
        pos: "noun",
        pronunciationEs: "test",
        ipa: "/test/",
        tags: ["test"],
        sourceIds: [],
        orderIndex: 99999,
      });
      await db.insert(vocabSenses).values({
        id: senseId,
        entrySlug: slug,
        orderIndex: 1,
        meaningEs: "test",
        pattern: null,
        en: `Check **${slug}** safely.`,
        es: "Prueba segura.",
        note: null,
      });

      try {
        const now = new Date();
        const committed = await commitAtomicReview(db, {
          senseId,
          expectedVersion: 0,
          rating: 3,
          stateBefore: 0,
          now,
          durationMs: 250,
          sessionId: slug,
          clientReviewId: `live-${slug}`,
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
            stability: 1.5,
            difficulty: 5,
            elapsedDays: 0,
            scheduledDays: 0,
            reps: 1,
            lapses: 0,
            learningSteps: 1,
            lastReview: now,
          },
        });
        expect(committed?.logId).toBeGreaterThan(0);

        const undone = await undoAtomicReview(db, {
          logId: committed!.logId,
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
        expect(undone?.deletedLogId).toBe(committed!.logId);
      } finally {
        await db.delete(vocabEntries).where(eq(vocabEntries.slug, slug));
      }
    }
  );
});

describe("R-02: audio manifest consistency with MP3 files on disk", () => {
  it("matches every non-tmp MP3 file in public/audio/terms and public/audio/senses", () => {
    const manifestPath = path.join(
      process.cwd(),
      "public",
      "audio-manifest.json"
    );
    const termsDir = path.join(process.cwd(), "public", "audio", "terms");
    const sensesDir = path.join(process.cwd(), "public", "audio", "senses");

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      version: string;
      terms: string[];
      senses: string[];
    };

    const readMp3Stems = (dir: string) =>
      fs.existsSync(dir)
        ? fs
            .readdirSync(dir)
            .filter(
              (name) =>
                name.endsWith(".mp3") &&
                !name.endsWith(".tmp.mp3") &&
                fs.statSync(path.join(dir, name)).size > 100
            )
            .map((name) => name.slice(0, -4))
            .sort()
        : [];

    const diskTerms = readMp3Stems(termsDir);
    const diskSenses = readMp3Stems(sensesDir);

    expect(manifest.terms).toEqual(diskTerms);
    expect(manifest.senses).toEqual(diskSenses);
  });
});

describe("Demo mode read-only session", () => {
  beforeEach(async () => {
    process.env.PGLITE_MEMORY = "1";
    process.env.AUTH_SESSION_SECRET = "test-secret-0123456789abcdef0123456789";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
    resetCatalogRuntimeCacheForTest();
    mockSessionToken = await signSessionToken("demo", 3600, "demo");
  });

  afterAll(() => {
    mockSessionToken = null;
  });

  it("allows read endpoints and in-memory review simulation while blocking all DB writes with 403", async () => {
    const statsRes = await statsGet();
    expect(statsRes.status).toBe(200);

    const firstSenseId = vocabularyJson[0].senses[0].id;
    const reviewRes = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: firstSenseId,
        rating: 3,
      })
    );
    expect(reviewRes.status).toBe(200);
    const reviewJson = await reviewRes.json();
    expect(reviewJson.ok).toBe(true);
    expect(reviewJson.demo).toBe(true);
    expect(reviewJson.logId).toBe(0);

    const db = await getDb();
    const logsAfter = await db.select().from(reviewLogs);
    expect(logsAfter).toHaveLength(0);

    const skipRes = await reviewSkipPost(
      jsonRequest("http://localhost/api/review/skip", "POST", {
        senseId: firstSenseId,
      })
    );
    expect(skipRes.status).toBe(200);

    const undoRes = await reviewUndoPost(
      jsonRequest("http://localhost/api/review/undo", "POST", { logId: 0 })
    );
    expect(undoRes.status).toBe(200);

    const settingsRes = await settingsPut(
      jsonRequest("http://localhost/api/settings", "PUT", { dailyNewLimit: 50 })
    );
    expect(settingsRes.status).toBe(403);

    const inboxRes = await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", { word: "serendipity" })
    );
    expect(inboxRes.status).toBe(403);

    const patchRes = await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        senseIds: [firstSenseId],
        suspended: true,
      })
    );
    expect(patchRes.status).toBe(403);

    const backupRes = await backupGet();
    expect(backupRes.status).toBe(403);
  });
});
