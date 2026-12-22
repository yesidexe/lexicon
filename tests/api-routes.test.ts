import crypto from "node:crypto";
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
import { resetRateLimitForTest } from "@/lib/auth-node";
import { resetCatalogRuntimeCacheForTest } from "@/lib/catalog-cache";
import { ApiError } from "@/lib/api-client";
import {
  classifyReviewPostError,
  resolvePendingReviewAttempt,
} from "@/lib/review-retry";
import { middleware } from "@/middleware";
import { POST as authLoginPost } from "@/app/api/auth/login/route";
import { GET as backupGet } from "@/app/api/backup/route";
import { GET as dictionaryGet } from "@/app/api/dictionary/route";
import {
  DELETE as inboxDelete,
  GET as inboxGet,
  POST as inboxPost,
} from "@/app/api/inbox/route";
import { GET as libraryGet } from "@/app/api/library/route";
import { PATCH as librarySensesPatch } from "@/app/api/library/senses/route";
import {
  GET as reviewGet,
  POST as reviewPost,
} from "@/app/api/review/route";
import { POST as reviewSkipPost } from "@/app/api/review/skip/route";
import { POST as reviewUndoPost } from "@/app/api/review/undo/route";
import {
  GET as settingsGet,
  PUT as settingsPut,
} from "@/app/api/settings/route";
import { GET as statsGet } from "@/app/api/stats/route";
import { GET as statsExportGet } from "@/app/api/stats/export/route";
import { POST as syncPost } from "@/app/api/sync/route";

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

    const suspendedSkip = await reviewSkipPost(
      jsonRequest("http://localhost/api/review/skip", "POST", {
        senseId: "quite-1",
      })
    );
    expect(suspendedSkip.status).toBe(409);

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

    const syncRes = await syncPost();
    expect(syncRes.status).toBe(403);
  });

  it("TECH-02: isolates Demo reads from owner inbox, review logs, suspensions, delete candidates, and custom settings", async () => {
    // Seed personal owner data first
    mockSessionToken = await signSessionToken("owner_user", 3600, "owner");
    await settingsPut(
      jsonRequest("http://localhost/api/settings", "PUT", { dailyNewLimit: 45 })
    );
    await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", {
        word: "privateownerword",
        contextSentence: "Super private owner context note.",
      })
    );
    await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        senseIds: ["quite-1"],
        suspended: true,
        reason: "too_easy",
      })
    );
    await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        action: "delete_candidate",
        entrySlug: "quite",
        deleteCandidate: true,
      })
    );
    await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-2",
        rating: 3,
      })
    );

    // Switch to Demo visitor session
    mockSessionToken = await signSessionToken("demo", 3600, "demo");

    // 1. Inbox returns synthetic demo items, NEVER owner's private word
    const demoInboxRes = await inboxGet();
    expect(demoInboxRes.status).toBe(200);
    const demoInbox = await demoInboxRes.json();
    expect(demoInbox.demo).toBe(true);
    expect(demoInbox.items.length).toBeGreaterThan(0);
    expect(
      demoInbox.items.some(
        (i: { word: string }) => i.word.toLowerCase() === "privateownerword"
      )
    ).toBe(false);

    // 2. Stats returns synthetic demo stats, not owner's 1 real review
    const demoStatsRes = await statsGet();
    const demoStats = await demoStatsRes.json();
    expect(demoStats.demo).toBe(true);
    expect(demoStats.suspendedCount).toBe(0);
    expect(demoStats.totalReviews).toBeGreaterThan(10);

    // 3. Library sanitizes owner's deleteCandidate & suspended flags
    const demoLibRes = await libraryGet(
      new NextRequest("http://localhost/api/library?slug=quite")
    );
    const demoLib = await demoLibRes.json();
    expect(demoLib.suspendedEntriesCount).toBe(0);
    expect(demoLib.deleteCandidatesCount).toBe(0);
    expect(demoLib.entries).toHaveLength(1);
    expect(demoLib.entries[0].deleteCandidate).toBe(false);
    expect(
      demoLib.entries[0].senses.every((s: { suspended: boolean }) => !s.suspended)
    ).toBe(true);

    // 4. Settings returns default study settings, not owner's 45
    const demoSettingsRes = await settingsGet();
    const demoSettings = await demoSettingsRes.json();
    expect(demoSettings.dailyNewLimit).toBe(20);

    // 5. POST /api/review in demo works even on owner-suspended card without leaking 409
    const demoRateSuspended = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
      })
    );
    expect(demoRateSuspended.status).toBe(200);
    expect((await demoRateSuspended.json()).demo).toBe(true);

    // 6. GET /api/review does not expose owner's reviewedToday=1
    const demoQueueRes = await reviewGet(new NextRequest("http://localhost/api/review"));
    const demoQueue = await demoQueueRes.json();
    expect(demoQueue.summary.reviewedToday).toBe(0);
  });
});

describe("TECH-08 & BUG-05: GET /review, GET /library, GET /dictionary, inbox, auth login & middleware", () => {
  beforeEach(async () => {
    process.env.PGLITE_MEMORY = "1";
    process.env.AUTH_SESSION_SECRET = "test-secret-0123456789abcdef0123456789";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
    resetCatalogRuntimeCacheForTest();
    resetRateLimitForTest();
    mockSessionToken = await signSessionToken("polyglot_tester", 3600);
  });

  afterAll(() => {
    mockSessionToken = null;
  });

  it("GET /api/review caps batch at 40 while reporting full totalQueueRemaining, supports exclude/swap/extraNew/cooldown/siblings", async () => {
    // 1. Default session: dailyNewLimit=20 -> 20 cards, extraNew=40 -> 60 total remaining, batch capped at 40
    const largeRes = await reviewGet(
      new NextRequest("http://localhost/api/review?extraNew=40")
    );
    expect(largeRes.status).toBe(200);
    const largeJson = await largeRes.json();
    expect(largeJson.queue).toHaveLength(40);
    expect(largeJson.summary.totalQueueRemaining).toBe(60);

    // 2. queued removes active queue IDs AND counts queued new cards against newAllowance, leaving the exact remaining 20
    const batchIds = largeJson.queue.map(
      (item: { sense: { id: string } }) => item.sense.id
    );
    const topUpRes = await reviewGet(
      new NextRequest(
        `http://localhost/api/review?extraNew=40&queued=${encodeURIComponent(batchIds.join(","))}`
      )
    );
    expect(topUpRes.status).toBe(200);
    const topUpJson = await topUpRes.json();
    expect(topUpJson.queue).toHaveLength(20);
    expect(topUpJson.summary.totalQueueRemaining).toBe(20);
    const topUpIds = new Set(
      topUpJson.queue.map((item: { sense: { id: string } }) => item.sense.id)
    );
    for (const id of batchIds) {
      expect(topUpIds.has(id)).toBe(false);
    }

    // 3. swap=1&limit=1 returns a single card not in exclude and populates siblingsBySlug
    const swapRes = await reviewGet(
      new NextRequest(
        `http://localhost/api/review?swap=1&limit=1&exclude=${encodeURIComponent(batchIds[0])}`
      )
    );
    expect(swapRes.status).toBe(200);
    const swapJson = await swapRes.json();
    expect(swapJson.queue).toHaveLength(1);
    expect(swapJson.queue[0].sense.id).not.toBe(batchIds[0]);
    const swappedSlug = swapJson.queue[0].entry.slug;
    expect(Array.isArray(swapJson.siblingsBySlug[swappedSlug])).toBe(true);
    expect(swapJson.siblingsBySlug[swappedSlug].length).toBeGreaterThanOrEqual(1);

    // 4. Cooldown blocks a learning card recently rated Good in varied mode
    const sessionId = "sess-cooldown-check";
    const rateRes = await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
        sessionId,
      })
    );
    expect(rateRes.status).toBe(200);
    const db = await getDb();
    await db
      .update(vocabSenses)
      .set({ due: new Date(Date.now() - 60_000) })
      .where(eq(vocabSenses.id, "quite-1"));

    const afterCooldownRes = await reviewGet(
      new NextRequest("http://localhost/api/review?extraNew=0")
    );
    const afterCooldownJson = await afterCooldownRes.json();
    const idsAfterCooldown = afterCooldownJson.queue.map(
      (item: { sense: { id: string } }) => item.sense.id
    );
    expect(idsAfterCooldown).not.toContain("quite-1");

    // 5. FEAT-02: tag + pos filter and mastery=leeches filter
    const sample = vocabularyJson.find((e) => e.tags.length >= 1);
    expect(sample).toBeDefined();
    const filteredRes = await reviewGet(
      new NextRequest(
        `http://localhost/api/review?mode=practice&tag=${encodeURIComponent(sample!.tags[0])}&pos=${encodeURIComponent(sample!.pos)}`
      )
    );
    expect(filteredRes.status).toBe(200);
    const filteredJson = await filteredRes.json();
    expect(filteredJson.summary.filterTags).toEqual([sample!.tags[0].toLowerCase()]);
    expect(filteredJson.summary.filterPos).toBe(sample!.pos.toLowerCase());
    expect(filteredJson.queue.length).toBeGreaterThan(0);
    for (const item of filteredJson.queue as {
      entry: { pos: string; tags: string[] };
    }[]) {
      expect(item.entry.pos.toLowerCase()).toBe(sample!.pos.toLowerCase());
      expect(item.entry.tags.map((t) => t.toLowerCase())).toContain(
        sample!.tags[0].toLowerCase()
      );
    }

    await db
      .update(vocabSenses)
      .set({
        fsrsState: 2,
        lapses: 3,
        reps: 5,
        stability: 6.5,
        difficulty: 7.2,
        lastReview: new Date(Date.now() - 86_400_000 * 2),
        due: new Date(Date.now() + 86_400_000 * 10),
      })
      .where(eq(vocabSenses.id, "quite-2"));
    const leechesRes = await reviewGet(
      new NextRequest("http://localhost/api/review?mastery=leeches")
    );
    const leechesJson = await leechesRes.json();
    expect(leechesJson.summary.filterMastery).toBe("leeches");
    expect(
      leechesJson.queue.some(
        (item: { sense: { id: string } }) => item.sense.id === "quite-2"
      )
    ).toBe(true);
  });

  it("GET /api/library supports countsOnly, accent-insensitive search, multi-tag AND, mastery, sort, and pagination", async () => {
    const totalExpectedSenses = vocabularyJson.reduce(
      (acc, e) => acc + e.senses.length,
      0
    );

    // Lightweight countsOnly path for /settings
    const countsRes = await libraryGet(
      new NextRequest("http://localhost/api/library?countsOnly=1")
    );
    expect(countsRes.status).toBe(200);
    const countsJson = await countsRes.json();
    expect(countsJson).toEqual({
      totalEntries: vocabularyJson.length,
      totalSenses: totalExpectedSenses,
    });

    // Normal listing does not query/return unused pendingInboxCount
    const page1Res = await libraryGet(
      new NextRequest("http://localhost/api/library?page=1&limit=10&sort=alpha")
    );
    expect(page1Res.status).toBe(200);
    const page1 = await page1Res.json();
    expect(page1.entries).toHaveLength(10);
    expect(page1.hasMore).toBe(true);
    expect("pendingInboxCount" in page1).toBe(false);
    expect(page1.entries[0].term.localeCompare(page1.entries[1].term)).toBeLessThanOrEqual(0);

    // Accent-insensitive search over Spanish meaning ("bastante" / accented text)
    const sampleWithAccent = vocabularyJson.find((e) =>
      e.senses.some((s) => /[áéíóúñ]/i.test(s.meaningEs))
    );
    expect(sampleWithAccent).toBeDefined();
    const accentedMeaning = sampleWithAccent!.senses.find((s) =>
      /[áéíóúñ]/i.test(s.meaningEs)
    )!.meaningEs;
    const strippedQuery = accentedMeaning
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const searchRes = await libraryGet(
      new NextRequest(
        `http://localhost/api/library?q=${encodeURIComponent(strippedQuery)}`
      )
    );
    const searchJson = await searchRes.json();
    expect(
      searchJson.entries.some(
        (e: { slug: string }) => e.slug === sampleWithAccent!.slug
      )
    ).toBe(true);

    // Multi-tag AND filter
    const multiTagEntry = vocabularyJson.find((e) => e.tags.length >= 2);
    expect(multiTagEntry).toBeDefined();
    const pair = multiTagEntry!.tags.slice(0, 2);
    const multiRes = await libraryGet(
      new NextRequest(
        `http://localhost/api/library?tag=${encodeURIComponent(pair.join(","))}&pos=${encodeURIComponent(multiTagEntry!.pos)}`
      )
    );
    const multiJson = await multiRes.json();
    expect(multiJson.entries.length).toBeGreaterThan(0);
    for (const item of multiJson.entries as { tags: string[]; pos: string }[]) {
      expect(item.pos.toLowerCase()).toBe(multiTagEntry!.pos.toLowerCase());
      for (const t of pair) {
        expect(item.tags.map((x) => x.toLowerCase())).toContain(t.toLowerCase());
      }
    }

    // Suspend an entry and filter mastery=suspended
    await librarySensesPatch(
      jsonRequest("http://localhost/api/library/senses", "PATCH", {
        senseIds: vocabularyJson[0].senses.map((s) => s.id),
        suspended: true,
      })
    );
    const suspRes = await libraryGet(
      new NextRequest("http://localhost/api/library?mastery=suspended")
    );
    const suspJson = await suspRes.json();
    expect(suspJson.entries.map((e: { slug: string }) => e.slug)).toContain(
      vocabularyJson[0].slug
    );
  });

  it("GET /api/dictionary resolves local aliases, caches external lookups, and handles 404/network fallback", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/entries/en/provide")) {
          return new Response(
            JSON.stringify([
              {
                word: "provide",
                phonetic: "/prəˈvaɪd/",
                phonetics: [
                  { text: "/prəˈvaɪd/", audio: "https://audio.example/provide.mp3" },
                ],
                meanings: [
                  {
                    partOfSpeech: "verb",
                    definitions: [{ definition: "To supply or make available." }],
                  },
                ],
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url === "https://audio.example/provide.mp3") {
          return new Response(null, {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          });
        }
        if (url.includes("/entries/en/notarealwordxyz")) {
          return new Response(JSON.stringify({ title: "No Definitions Found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("Simulated network timeout");
      });

      const res1 = await dictionaryGet(
        new NextRequest("http://localhost/api/dictionary?word=provide")
      );
      expect(res1.status).toBe(200);
      const j1 = await res1.json();
      expect(j1.localEntry?.slug).toBe("provide-provided-that");
      expect(j1.external?.audioUrl).toBe("https://audio.example/provide.mp3");
      const callsAfterFirst = fetchSpy.mock.calls.length;

      // Second call hits external cache without extra fetch
      const res2 = await dictionaryGet(
        new NextRequest("http://localhost/api/dictionary?word=provide")
      );
      expect(res2.status).toBe(200);
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);

      // 404 is gracefully returned as external: null and cached
      const notFound1 = await dictionaryGet(
        new NextRequest("http://localhost/api/dictionary?word=notarealwordxyz")
      );
      expect(notFound1.status).toBe(200);
      expect((await notFound1.json()).external).toBeNull();
      const callsAfter404 = fetchSpy.mock.calls.length;

      const notFound2 = await dictionaryGet(
        new NextRequest("http://localhost/api/dictionary?word=notarealwordxyz")
      );
      expect((await notFound2.json()).external).toBeNull();
      expect(fetchSpy.mock.calls.length).toBe(callsAfter404);

      // Network failure falls back cleanly without crashing
      const timeoutRes = await dictionaryGet(
        new NextRequest("http://localhost/api/dictionary?word=flakyword")
      );
      expect(timeoutRes.status).toBe(200);
      expect((await timeoutRes.json()).external).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("GET/DELETE /api/inbox and POST /api/sync enforce validation and work cleanly", async () => {
    await inboxPost(
      jsonRequest("http://localhost/api/inbox", "POST", {
        word: "serendipity",
        contextSentence: "Pure serendipity.",
      })
    );
    const listRes = await inboxGet();
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0].matchKind).toBe("pending");

    const badNeg = await inboxDelete(
      new NextRequest("http://localhost/api/inbox?id=-5", { method: "DELETE" })
    );
    expect(badNeg.status).toBe(400);

    const badFloat = await inboxDelete(
      new NextRequest("http://localhost/api/inbox?id=1.5", { method: "DELETE" })
    );
    expect(badFloat.status).toBe(400);

    const delOk = await inboxDelete(
      new NextRequest(`http://localhost/api/inbox?id=${listJson.items[0].id}`, {
        method: "DELETE",
      })
    );
    expect(delOk.status).toBe(200);

    const syncRes = await syncPost();
    expect(syncRes.status).toBe(200);
    const syncJson = await syncRes.json();
    expect(syncJson.synced).toBe(true);
  });

  it("POST /api/auth/login enforces generic errors, rate limiting, and HttpOnly SameSite cookie, and middleware allows /icon.svg (BUG-05)", async () => {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = crypto.scryptSync("CorrectPass99", salt, 64).toString("hex");
    process.env.AUTH_USERNAME = "owner_tester";
    process.env.AUTH_PASSWORD_HASH = `scrypt:${salt}:${derived}`;

    const badReq = () =>
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": "203.0.113.42",
        },
        body: JSON.stringify({ username: "owner_tester", password: "wrong" }),
      });

    for (let i = 0; i < 8; i += 1) {
      const failRes = await authLoginPost(badReq());
      expect(failRes.status).toBe(401);
      expect((await failRes.json()).error).toBe("Usuario o clave incorrectos");
    }

    const throttled = await authLoginPost(badReq());
    expect(throttled.status).toBe(429);

    // Different IP with valid credentials gets HttpOnly SameSite=lax cookie
    const okRes = await authLoginPost(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": "203.0.113.99",
        },
        body: JSON.stringify({
          username: "owner_tester",
          password: "CorrectPass99",
        }),
      })
    );
    expect(okRes.status).toBe(200);
    const setCookie = okRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie.toLowerCase()).toContain("httponly");
    expect(setCookie.toLowerCase()).toContain("samesite=lax");

    // BUG-05: /icon.svg is allowed without session, whereas /review redirects to /login
    const iconRes = await middleware(new NextRequest("http://localhost/icon.svg"));
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("location")).toBeNull();

    const protectedRes = await middleware(
      new NextRequest("http://localhost/review")
    );
    expect(protectedRes.status).toBe(307);
    expect(protectedRes.headers.get("location")).toContain("/login");
  });

  it("FEAT-04 & UX-06: exposes FSRS analytics, ratingButtons in /api/review, and FSRS CSV export (blocked in Demo)", async () => {
    // 1. Save 2-button mode and custom target retention
    const saveRes = await settingsPut(
      jsonRequest("http://localhost/api/settings", "PUT", {
        ratingButtons: 2,
        requestRetention: 0.85,
      })
    );
    expect(saveRes.status).toBe(200);
    const saved = await saveRes.json();
    expect(saved.ratingButtons).toBe(2);

    const revQueueRes = await reviewGet(
      new NextRequest("http://localhost/api/review?session=sess-ux06")
    );
    expect(revQueueRes.status).toBe(200);
    const revQueueJson = await revQueueRes.json();
    expect(revQueueJson.summary.ratingButtons).toBe(2);

    // 2. Log two reviews on real cards to populate intervalDistribution, posBreakdown, and CSV
    await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-1",
        rating: 3,
        durationMs: 4200,
      })
    );
    await reviewPost(
      jsonRequest("http://localhost/api/review", "POST", {
        senseId: "quite-2",
        rating: 1,
        durationMs: 7800,
      })
    );

    const statsRes = await statsGet();
    expect(statsRes.status).toBe(200);
    const statsJson = await statsRes.json();
    expect(statsJson.targetRetention).toBe(85);
    expect(statsJson.intervalDistribution).toHaveLength(5);
    expect(
      statsJson.intervalDistribution.map((b: { bucket: string }) => b.bucket)
    ).toEqual(["<7d", "7-21d", "21-90d", "90-365d", ">1a"]);
    const startedIntervals = statsJson.intervalDistribution.reduce(
      (acc: number, b: { count: number }) => acc + b.count,
      0
    );
    expect(startedIntervals).toBeGreaterThanOrEqual(2);
    expect(statsJson.posBreakdown.length).toBeGreaterThan(0);
    expect(statsJson.posBreakdown[0].totalReviews).toBe(2);
    expect(statsJson.posBreakdown[0].retentionRate).toBe(50);

    // 3. Owner FSRS Optimizer CSV export
    const csvRes = await statsExportGet();
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    expect(csvRes.headers.get("cache-control")).toContain("no-store");
    expect(csvRes.headers.get("content-disposition")).toContain(
      "lexicon-fsrs-revlog-"
    );
    const csvLines = (await csvRes.text()).trim().split("\n");
    expect(csvLines[0]).toBe(
      "card_id,review_time,review_rating,review_state,review_duration"
    );
    expect(csvLines).toHaveLength(3);
    expect(csvLines[1]).toMatch(/^quite-1,\d+,3,0,4200$/);
    expect(csvLines[2]).toMatch(/^quite-2,\d+,1,0,7800$/);

    // 4. Demo session gets synthetic analytics on /api/stats and 403 on /api/stats/export
    mockSessionToken = await signSessionToken("demo", 3600, "demo");
    const demoStatsRes = await statsGet();
    expect(demoStatsRes.status).toBe(200);
    const demoStats = await demoStatsRes.json();
    expect(demoStats.demo).toBe(true);
    expect(demoStats.targetRetention).toBe(90);
    expect(demoStats.intervalDistribution).toHaveLength(5);
    expect(demoStats.posBreakdown.length).toBeGreaterThan(0);
    for (const day of demoStats.heatmap as {
      count: number;
      newCount: number;
      reviewCount: number;
    }[]) {
      expect(day.count).toBeGreaterThanOrEqual(0);
      expect(day.newCount).toBeGreaterThanOrEqual(0);
      expect(day.reviewCount).toBeGreaterThanOrEqual(0);
    }

    const demoExportRes = await statsExportGet();
    expect(demoExportRes.status).toBe(403);
  });
});
