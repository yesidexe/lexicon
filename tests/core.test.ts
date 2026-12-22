import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import vocabularyJson from "../data/vocabulary.json";
import { getDb, resetDbForTest } from "@/db";
import {
  buildBackupPayload,
  restoreBackupPayload,
  validateBackupPayload,
} from "@/db/backup";
import { reviewLogs, syncMeta, vocabEntries, vocabSenses, webInbox } from "@/db/schema";
import { getStudySettings, saveStudySettings } from "@/db/settings";
import { ensureSchema, resetSyncForTest, syncVocabularyFromDisk } from "@/db/sync";
import { signSessionToken, verifySessionToken } from "@/lib/auth-edge";
import {
  clearFailedAttempts,
  getTrackedRateLimitKeysCount,
  isRateLimited,
  pruneExpiredAttempts,
  recordFailedAttempt,
  resetRateLimitForTest,
  verifyCredentials,
  verifyScryptHash,
} from "@/lib/auth-node";
import {
  getCachedCatalogRuntime,
  getCachedExternalDict,
  resetCatalogRuntimeCacheForTest,
} from "@/lib/catalog-cache";
import {
  buildClozeBlankWidthCh,
  buildClozeHint,
  compareClozeAnswer,
  extractClozeTargets,
  normalizeClozeAnswer,
} from "@/lib/cloze";
import {
  computeStreaksFromDayKeys,
  getBogotaDayStart,
  toBogotaDateKey,
} from "@/lib/dates";
import {
  formatIntervalEs,
  getFsrsScheduler,
  previewSenseRatings,
  scheduleSenseReview,
} from "@/lib/fsrs";
import { DeckInboxMatcher } from "@/lib/inbox-matcher";
import { applySenseSuspensionPatch } from "@/lib/library-utils";
import { interleaveNewByEntry, selectReviewQueue, spreadConsecutiveEntries } from "@/lib/review-queue";
import {
  buildPracticeReviewHref,
  computeRemainingAfterAppend,
  computeRemainingAfterRate,
  computeRemainingAfterSkip,
  computeRemainingAfterUndo,
  resolveStoredExtraNew,
  shouldTriggerQueueTopUp,
} from "@/lib/review-session";
import { extractHeadwordForLookup } from "@/lib/speech";
import { sanitizeStudySettings } from "@/lib/study-settings";
import {
  normalizeInboxKey,
  parseRichSegments,
  stripMarkdownBold,
  tokenizeRichSentence,
} from "@/lib/text-tokens";

describe("auth", () => {
  it("signs and verifies session tokens and rejects tampering", async () => {
    process.env.AUTH_SESSION_SECRET = "test-secret-0123456789abcdef0123456789";
    const token = await signSessionToken("polyglot_nomad", 3600);
    const parsed = await verifySessionToken(token);
    expect(parsed?.username).toBe("polyglot_nomad");

    const [payloadPart, sigPart] = token.split(".");
    const tamperedSig = `${payloadPart}.${sigPart[0] === "A" ? "B" : "A"}${sigPart.slice(1)}`;
    expect(await verifySessionToken(tamperedSig)).toBeNull();

    const tamperedPayload = `${payloadPart[0] === "A" ? "B" : "A"}${payloadPart.slice(1)}.${sigPart}`;
    expect(await verifySessionToken(tamperedPayload)).toBeNull();

    const expired = await signSessionToken("polyglot_nomad", -10);
    expect(await verifySessionToken(expired)).toBeNull();
  });

  it("verifies scrypt password hashes and rejects wrong user or password", () => {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = crypto.scryptSync("SecretPass123", salt, 64).toString("hex");
    const hash = `scrypt:${salt}:${derived}`;

    process.env.AUTH_USERNAME = "polyglot_nomad";
    process.env.AUTH_PASSWORD_HASH = hash;

    expect(verifyScryptHash("SecretPass123", hash)).toBe(true);
    expect(verifyCredentials("polyglot_nomad", "SecretPass123")).toBe(true);
    expect(verifyCredentials("other_user", "SecretPass123")).toBe(false);
    expect(verifyCredentials("polyglot_nomad", "WrongPass")).toBe(false);
  });
});

describe("sentence tokenization", () => {
  it("parses **bold** targets and clickable English words cleanly", () => {
    const tokens = tokenizeRichSentence(
      "She **threw away** the old magazines."
    );
    const words = tokens.filter((t) => t.lookupWord).map((t) => t.lookupWord);
    expect(words).toEqual(["she", "threw", "away", "the", "old", "magazines"]);
    const boldTokens = tokens.filter((t) => t.isBold && t.lookupWord);
    expect(boldTokens.map((t) => t.lookupWord)).toEqual(["threw", "away"]);
    expect(stripMarkdownBold("She **threw away** the old magazines.")).toBe(
      "She threw away the old magazines."
    );

    const segments = parseRichSegments("You can go, **provided that** you call.");
    const boldSegs = segments.filter((s) => s.isBold);
    expect(boldSegs).toHaveLength(1);
    expect(boldSegs[0].tokens.map((t) => t.text).join("")).toBe("provided that");

    const now = new Date("2026-12-14T12:00:00Z");
    expect(formatIntervalEs(now, new Date(now.getTime() + 6 * 60_000))).toBe("6 min");
    expect(formatIntervalEs(now, new Date(now.getTime() + 6 * 86_400_000))).toBe("6 días");
    // Regresión B-28: límites redondeados exactos
    expect(formatIntervalEs(now, new Date(now.getTime() + 59.6 * 60_000))).toBe("1 h");
    expect(formatIntervalEs(now, new Date(now.getTime() + 29.6 * 86_400_000))).toBe("1 mes");
    expect(formatIntervalEs(now, new Date(now.getTime() + 364 * 86_400_000))).toBe("1 año");

    // Regresión B-10: guiones, apóstrofes tipográficos, posesivos finales, sufijos y números
    const specialTokens = tokenizeRichSentence(
      "New **sign-ups** don’t check dogs' or dogs’ tails, **well-being**, mother-in-law, “quoted”, (parenthetical), 2026 and -ish."
    );
    const extracted = specialTokens.filter((t) => t.lookupWord).map((t) => t.lookupWord);
    expect(extracted).toEqual([
      "new",
      "sign-ups",
      "don't",
      "check",
      "dogs",
      "or",
      "dogs",
      "tails",
      "well-being",
      "mother-in-law",
      "quoted",
      "parenthetical",
      "and",
      "-ish",
    ]);
    expect(extractHeadwordForLookup("don’t")).toBe("don't");
    expect(extractHeadwordForLookup("sign-ups")).toBe("sign-ups");

    expect(normalizeInboxKey("  “Tear up.” ")).toBe("tear up");
    expect(normalizeInboxKey("don’t  miss")).toBe("don't miss");
    expect(normalizeInboxKey("sign-ups,")).toBe("sign-ups");
  });
});

describe("database sync and FSRS scheduling", () => {
  beforeEach(() => {
    process.env.PGLITE_MEMORY = "1";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
  });

  it("syncs all catalog entries dynamically and preserves FSRS progress on re-sync", async () => {
    const expectedEntries = vocabularyJson.length;
    const expectedSenses = vocabularyJson.reduce(
      (acc, entry) => acc + entry.senses.length,
      0
    );
    expect(expectedEntries).toBeGreaterThan(200);
    expect(expectedSenses).toBeGreaterThan(expectedEntries);

    const uniqueSlugs = new Set(vocabularyJson.map((e) => e.slug));
    expect(uniqueSlugs.size).toBe(expectedEntries);

    const first = await syncVocabularyFromDisk({ force: true });
    expect(first.entriesCount).toBe(expectedEntries);
    expect(first.sensesCount).toBe(expectedSenses);
    expect(first.synced).toBe(true);
    expect(first.batchQueries).toBeGreaterThan(0);
    expect(first.batchQueries).toBeLessThanOrEqual(20);

    // Non-forced subsequent sync hits fast no-op path with 0 batch queries
    const noopSync = await syncVocabularyFromDisk({ force: false });
    expect(noopSync.synced).toBe(false);
    expect(noopSync.reason).toBe("hash_unchanged");
    expect(noopSync.batchQueries).toBe(0);

    const db = await getDb();
    const [row] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"))
      .limit(1);
    expect(row).toBeDefined();

    const previews = previewSenseRatings(row, new Date("2026-12-14T12:00:00Z"));
    expect(previews).toHaveLength(4);

    const scheduled = scheduleSenseReview(
      row,
      3,
      new Date("2026-12-14T12:00:00Z")
    );
    await db
      .update(vocabSenses)
      .set(scheduled.nextFields)
      .where(eq(vocabSenses.id, "quite-1"));

    // Re-sync must NOT overwrite reps or FSRS state
    await syncVocabularyFromDisk({ force: true });
    const [afterSync] = await db
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"))
      .limit(1);

    expect(afterSync.reps).toBe(1);
    expect(afterSync.fsrsState).toBe(scheduled.nextFields.fsrsState);

    // Regresión B-17: PUT / PUT parcial mantiene campos previos sin resetear
    await saveStudySettings({
      dailyNewLimit: 30,
      requestRetention: 0.85,
      stepPreset: "calm_10m",
    });
    const merged = await saveStudySettings({ dailyNewLimit: 15 });
    expect(merged.dailyNewLimit).toBe(15);
    expect(merged.requestRetention).toBe(0.85);
    expect(merged.stepPreset).toBe("calm_10m");
    const persisted = await getStudySettings();
    expect(persisted).toEqual(merged);
  });

  it("preserves suspension flags and soft-deletes missing catalog entries without wiping review logs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lexicon-sync-"));
    const tempVocabPath = path.join(tmpDir, "vocab.json");
    const sampleTwo = vocabularyJson.slice(0, 2);
    fs.writeFileSync(tempVocabPath, JSON.stringify(sampleTwo), "utf8");

    try {
      await syncVocabularyFromDisk({ force: true, vocabPath: tempVocabPath });
      const db = await getDb();
      const firstEntry = sampleTwo[0];
      const secondEntry = sampleTwo[1];
      const suspendSenseId = firstEntry.senses[0].id;
      const removedSenseId = secondEntry.senses[0].id;

      // Mark suspension & delete candidate + log a review on second entry
      await db
        .update(vocabSenses)
        .set({
          suspended: true,
          suspendedReason: "too_easy",
          suspendedAt: new Date("2026-12-15T10:00:00Z"),
        })
        .where(eq(vocabSenses.id, suspendSenseId));
      await db
        .update(vocabEntries)
        .set({
          deleteCandidate: true,
          deleteRequestedAt: new Date("2026-12-15T10:00:00Z"),
        })
        .where(eq(vocabEntries.slug, firstEntry.slug));
      await db.insert(reviewLogs).values({
        senseId: removedSenseId,
        rating: 3,
        stateBefore: 0,
      });

      // Shrink JSON to omit secondEntry -> triggers soft delete instead of cascade wipe
      fs.writeFileSync(tempVocabPath, JSON.stringify([firstEntry]), "utf8");
      await syncVocabularyFromDisk({ force: true, vocabPath: tempVocabPath });

      const [keptSense] = await db
        .select()
        .from(vocabSenses)
        .where(eq(vocabSenses.id, suspendSenseId));
      expect(keptSense.suspended).toBe(true);
      expect(keptSense.suspendedReason).toBe("too_easy");
      expect(keptSense.archivedAt).toBeNull();

      const [keptEntry] = await db
        .select()
        .from(vocabEntries)
        .where(eq(vocabEntries.slug, firstEntry.slug));
      expect(keptEntry.deleteCandidate).toBe(true);
      expect(keptEntry.orderIndex).toBe(0);

      const [softDeletedEntry] = await db
        .select()
        .from(vocabEntries)
        .where(eq(vocabEntries.slug, secondEntry.slug));
      expect(softDeletedEntry.archivedAt).not.toBeNull();

      const preservedLogs = await db
        .select()
        .from(reviewLogs)
        .where(eq(reviewLogs.senseId, removedSenseId));
      expect(preservedLogs).toHaveLength(1);

      // Re-introducing secondEntry un-archives it automatically
      fs.writeFileSync(tempVocabPath, JSON.stringify(sampleTwo), "utf8");
      await syncVocabularyFromDisk({ force: true, vocabPath: tempVocabPath });
      const [restoredEntry] = await db
        .select()
        .from(vocabEntries)
        .where(eq(vocabEntries.slug, secondEntry.slug));
      expect(restoredEntry.archivedAt).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("study settings and queue interleaving", () => {
  it("sanitizes bounds and supports custom FSRS step presets", () => {
    const outOfRange = sanitizeStudySettings({
      dailyNewLimit: 999,
      requestRetention: 0.5,
      stepPreset: "spaced_5m",
    });
    expect(outOfRange.dailyNewLimit).toBe(20);
    expect(outOfRange.requestRetention).toBe(0.9);
    expect(outOfRange.stepPreset).toBe("spaced_5m");

    const customValid = sanitizeStudySettings({
      dailyNewLimit: 100,
      requestRetention: 0.85,
      stepPreset: "spaced_5m",
    });
    expect(customValid.dailyNewLimit).toBe(100);
    expect(customValid.requestRetention).toBe(0.85);
    expect(customValid.stepPreset).toBe("spaced_5m");

    const invalidPreset = sanitizeStudySettings({
      dailyNewLimit: 15,
      requestRetention: 0.92,
      // @ts-expect-error verifying runtime fallback
      stepPreset: "unknown",
    });
    expect(invalidPreset.stepPreset).toBe("anki_default");

    const now = new Date("2026-12-14T12:00:00Z");
    const dummyRow = {
      id: "test-1",
      entrySlug: "test",
      orderIndex: 0,
      meaningEs: "prueba",
      pattern: null,
      en: "A **test**.",
      es: "Una **prueba**.",
      note: null,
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
      version: 0,
      suspended: false,
      suspendedReason: null,
      suspendedAt: null,
      archivedAt: null,
    };
    const previews = previewSenseRatings(dummyRow, now, customValid);
    expect(previews[0].intervalText).toBe("5 min");

    // Regresión B-05: enable_fuzz=false garantiza coincidencia 100% entre preview y programación
    const scheduledExact = scheduleSenseReview(dummyRow, 4, now, customValid);
    expect(scheduledExact.nextFields.due.toISOString()).toBe(previews[3].due);

    // Nuevos campos de sesión variada, captura de frases y modo 2 botones
    const defaultSanitized = sanitizeStudySettings({});
    expect(defaultSanitized.sessionMode).toBe("varied");
    expect(defaultSanitized.maxAgainPerSession).toBe(2);
    expect(defaultSanitized.againGapCards).toBe(4);
    expect(defaultSanitized.learningCooldownMinutes).toBe(240);
    expect(defaultSanitized.enablePhraseSelection).toBe(false);
    expect(defaultSanitized.ratingButtons).toBe(4);

    const variedCustom = sanitizeStudySettings({
      sessionMode: "standard",
      maxAgainPerSession: 3,
      againGapCards: 6,
      learningCooldownMinutes: 480,
      enablePhraseSelection: true,
      ratingButtons: 2,
    });
    expect(variedCustom.sessionMode).toBe("standard");
    expect(variedCustom.enablePhraseSelection).toBe(true);
    expect(variedCustom.maxAgainPerSession).toBe(3);
    expect(variedCustom.againGapCards).toBe(6);
    expect(variedCustom.learningCooldownMinutes).toBe(480);
    expect(variedCustom.ratingButtons).toBe(2);

    const invalidRatingButtons = sanitizeStudySettings({
      // @ts-expect-error verifying runtime fallback
      ratingButtons: 3,
    });
    expect(invalidRatingButtons.ratingButtons).toBe(4);
  });

  it("interleaves new senses round-robin across distinct entries", () => {
    const rows = [
      { entry: { slug: "alpha" }, sense: { id: "a-1", orderIndex: 0 } },
      { entry: { slug: "alpha" }, sense: { id: "a-2", orderIndex: 1 } },
      { entry: { slug: "beta" }, sense: { id: "b-1", orderIndex: 0 } },
      { entry: { slug: "beta" }, sense: { id: "b-2", orderIndex: 1 } },
      { entry: { slug: "gamma" }, sense: { id: "g-1", orderIndex: 0 } },
    ];
    const interleaved = interleaveNewByEntry(rows);
    expect(interleaved).toHaveLength(5);
    const firstRoundSlugs = new Set(interleaved.slice(0, 3).map((r) => r.entry.slug));
    expect(firstRoundSlugs.size).toBe(3);

    const alphaPositions = interleaved
      .filter((r) => r.entry.slug === "alpha")
      .map((r) => r.sense.orderIndex);
    expect(alphaPositions).toEqual([0, 1]);
  });

  it("does not push learningAhead cards when reviews or new cards are pending (B-01/B-03)", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const rows = [
      {
        entry: { slug: "ahead-word" },
        sense: {
          id: "ahead-1",
          orderIndex: 0,
          fsrsState: 1,
          due: new Date(now.getTime() + 8 * 60_000),
        },
      },
      {
        entry: { slug: "due-review" },
        sense: {
          id: "rev-1",
          orderIndex: 0,
          fsrsState: 2,
          due: new Date(now.getTime() - 60_000),
        },
      },
      {
        entry: { slug: "fresh-new" },
        sense: {
          id: "new-1",
          orderIndex: 0,
          fsrsState: 0,
          due: now,
        },
      },
    ];

    const withWork = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
    });
    expect(withWork.orderedQueue.map((r) => r.sense.id)).toEqual([
      "rev-1",
      "new-1",
    ]);

    const onlyAheadLeft = selectReviewQueue([rows[0]], {
      now,
      filterSlug: null,
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
    });
    expect(onlyAheadLeft.orderedQueue.map((r) => r.sense.id)).toEqual([
      "ahead-1",
    ]);

    const practiceFiltered = selectReviewQueue(rows, {
      now,
      filterSlug: "ahead-word",
      cramMode: false,
      practiceMode: true,
      newAllowance: 0,
    });
    expect(practiceFiltered.orderedQueue.map((r) => r.sense.id)).toEqual([
      "ahead-1",
    ]);
  });

  it("enforces varied cooldown, closed session exclusions, and anti-back-to-back spread", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const rows = [
      {
        entry: { slug: "alpha" },
        sense: {
          id: "alpha-1",
          orderIndex: 0,
          fsrsState: 1,
          due: new Date(now.getTime() - 60_000),
        },
      },
      {
        entry: { slug: "alpha" },
        sense: {
          id: "alpha-2",
          orderIndex: 1,
          fsrsState: 2,
          due: new Date(now.getTime() - 120_000),
          lapses: 3,
        },
      },
      {
        entry: { slug: "beta" },
        sense: {
          id: "beta-1",
          orderIndex: 0,
          fsrsState: 2,
          due: new Date(now.getTime() - 60_000),
          lapses: 0,
        },
      },
    ];

    const varied = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
      sessionMode: "varied",
      cooldownBlockedIds: new Set(["alpha-1"]),
    });
    expect(varied.orderedQueue.map((r) => r.sense.id)).not.toContain("alpha-1");
    expect(varied.orderedQueue).toHaveLength(2);

    const standard = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
      sessionMode: "standard",
      cooldownBlockedIds: new Set(["alpha-1"]),
    });
    expect(standard.orderedQueue.map((r) => r.sense.id)).toContain("alpha-1");

    const closed = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
      sessionMode: "varied",
      closedInSessionIds: new Set(["alpha-2"]),
    });
    expect(closed.orderedQueue.map((r) => r.sense.id)).not.toContain("alpha-2");

    const spread = spreadConsecutiveEntries([
      { entry: { slug: "alpha" }, id: "1" },
      { entry: { slug: "alpha" }, id: "2" },
      { entry: { slug: "beta" }, id: "3" },
    ]);
    expect(spread.map((x) => x.entry.slug)).toEqual(["alpha", "beta", "alpha"]);

    // Suspended senses stay out of normal queue, allowed only in explicit practice
    const suspendedRows = [
      {
        entry: { slug: "alpha" },
        sense: {
          id: "alpha-1",
          orderIndex: 0,
          fsrsState: 0,
          due: now,
          suspended: true,
        },
      },
      {
        entry: { slug: "beta" },
        sense: {
          id: "beta-1",
          orderIndex: 0,
          fsrsState: 0,
          due: now,
          suspended: false,
        },
      },
    ];
    const filteredSuspended = selectReviewQueue(suspendedRows, {
      now,
      filterSlug: null,
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
    });
    expect(filteredSuspended.orderedQueue.map((r) => r.sense.id)).toEqual(["beta-1"]);

    const explicitPractice = selectReviewQueue(suspendedRows, {
      now,
      filterSlug: null,
      filterSenseId: "alpha-1",
      cramMode: false,
      practiceMode: true,
      newAllowance: 0,
    });
    expect(explicitPractice.orderedQueue.map((r) => r.sense.id)).toEqual(["alpha-1"]);
  });
});

describe("smart inbox deck matcher", () => {
  it("classifies exact matches, punctuation junk, typos, usages, splits, stems, and pending items", () => {
    const matcher = new DeckInboxMatcher(
      [
        { slug: "bring", term: "bring" },
        { slug: "bring-up-bring-it-on", term: "bring up / bring it on" },
        { slug: "keep-a-lid-on", term: "keep a lid on" },
        { slug: "be-up-to", term: "be up to" },
        { slug: "tear-up", term: "tear up" },
        { slug: "reluctantly", term: "reluctantly" },
        { slug: "to-for-comparison", term: "to (comparison)" },
        { slug: "bunch-of", term: "a bunch of" },
        { slug: "income-vs-revenue", term: "income vs. revenue" },
        { slug: "unlike", term: "unlike" },
        { slug: "tweak", term: "tweak" },
        { slug: "though", term: "though" },
        { slug: "start-vs-begin", term: "start vs. begin" },
        { slug: "put-on", term: "put on" },
      ],
      [
        {
          entrySlug: "bring-up-bring-it-on",
          en: "I didn't want to **bring it up** at dinner.",
        },
        {
          entrySlug: "be-up-to",
          en: "It **is up to** you.",
        },
        {
          entrySlug: "start-vs-begin",
          en: "Users are **beginning** to notice snappier page loads.",
        },
        {
          entrySlug: "put-on",
          en: "Let's **put on** some music.",
        },
      ]
    );

    expect(matcher.match("to").kind).toBe("in_deck_exact");
    expect(matcher.match("income").kind).toBe("in_deck_exact");
    expect(matcher.match("bunch of").kind).toBe("in_deck_exact");
    expect(matcher.match("keep a lid").kind).toBe("in_deck_exact");

    const tearUp = matcher.match("tear up}");
    expect(tearUp.kind).toBe("in_deck_typo");
    expect(tearUp.inDeckSlug).toBe("tear-up");
    expect(tearUp.isResolvedInDeck).toBe(true);

    const relunct = matcher.match("relunctantly");
    expect(relunct.kind).toBe("in_deck_typo");
    expect(relunct.inDeckSlug).toBe("reluctantly");
    expect(relunct.isResolvedInDeck).toBe(true);

    const broughtItUp = matcher.match("brought it up");
    expect(broughtItUp.kind).toBe("in_deck_usage");
    expect(broughtItUp.inDeckSlug).toBe("bring-up-bring-it-on");

    const isUpTo = matcher.match("is up to");
    expect(isUpTo.kind).toBe("in_deck_exact");
    expect(isUpTo.inDeckSlug).toBe("be-up-to");

    const split = matcher.match("unlike tweak");
    expect(split.kind).toBe("in_deck_split");
    expect(split.isResolvedInDeck).toBe(true);
    expect(split.secondaryMatches?.map((m) => m.slug)).toEqual(["unlike", "tweak"]);

    const root = matcher.match("bringing");
    expect(root.kind).toBe("in_deck_root");
    expect(root.inDeckSlug).toBe("bring");
    expect(root.isResolvedInDeck).toBe(false);

    const beginin = matcher.match("beginin");
    expect(beginin.kind).toBe("in_deck_typo");
    expect(beginin.inDeckSlug).toBe("start-vs-begin");

    const puttingOn = matcher.match("putting on");
    expect(puttingOn.kind).toBe("in_deck_usage");
    expect(puttingOn.inDeckSlug).toBe("put-on");

    const pending = matcher.match("thoughts");
    expect(pending.kind).toBe("pending");
    expect(pending.isResolvedInDeck).toBe(false);
    expect(matcher.match("to").confidence).toBe("exact");
    expect(tearUp.confidence).toBe("high");
    expect(root.confidence).toBe("low");
  });
});

describe("Sprint D platform helpers, caches, and Bogota timezone", () => {
  beforeEach(() => {
    process.env.PGLITE_MEMORY = "1";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
    resetCatalogRuntimeCacheForTest();
  });

  it("handles America/Bogota day boundaries and streak math accurately (B-29)", () => {
    // 04:59:59Z on Dec 16 is still 23:59:59 Dec 15 in America/Bogota (UTC-5)
    const beforeMidnightBogota = new Date("2026-12-16T04:59:59Z");
    const afterMidnightBogota = new Date("2026-12-16T05:00:00Z");
    expect(toBogotaDateKey(beforeMidnightBogota)).toBe("2026-12-15");
    expect(toBogotaDateKey(afterMidnightBogota)).toBe("2026-12-16");
    expect(getBogotaDayStart(beforeMidnightBogota).toISOString()).toBe(
      "2026-12-15T05:00:00.000Z"
    );

    const streaks = computeStreaksFromDayKeys(
      [
        "2026-12-01",
        "2026-12-02",
        "2026-12-03",
        "2026-12-04",
        "2026-12-13",
        "2026-12-14",
        "2026-12-15",
      ],
      "2026-12-15"
    );
    expect(streaks).toEqual({ streakDays: 3, longestStreakDays: 4 });
  });

  it("caches runtime catalog matcher and external dictionary lookups", async () => {
    await syncVocabularyFromDisk({ force: true });
    const db = await getDb();
    const first = await getCachedCatalogRuntime(db);
    const second = await getCachedCatalogRuntime(db);
    expect(first).toBe(second);
    expect(first.aliasMap.get("provide")?.slug).toBe("provide-provided-that");

    let fetchCount = 0;
    const ext1 = await getCachedExternalDict("resilient", async () => {
      fetchCount += 1;
      return {
        cacheable: true,
        data: { phonetic: "/rɪˈzɪliənt/", audioUrl: null, meanings: [] },
      };
    });
    const ext2 = await getCachedExternalDict("resilient", async () => {
      fetchCount += 1;
      return {
        cacheable: true,
        data: { phonetic: "should-not-hit", audioUrl: null, meanings: [] },
      };
    });
    expect(fetchCount).toBe(1);
    expect(ext1?.phonetic).toBe("/rɪˈzɪliənt/");
    expect(ext2?.phonetic).toBe("/rɪˈzɪliənt/");
  });
});

describe("BUG-01, BUG-02, BUG-03, TECH-03 & TECH-04 regressions", () => {
  beforeEach(() => {
    process.env.PGLITE_MEMORY = "1";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
    resetRateLimitForTest();
  });

  it("BUG-01: keeps totalQueueRemaining accurate across rate, skip, undo, and top-up append", () => {
    // 60 cards on server, 40 sent in first batch
    let remaining = 60;
    let localLen = 40;

    // Rate card #1 Good -> must decrement by 1 (59), NOT collapse to 39
    localLen = 39;
    remaining = computeRemainingAfterRate(remaining, localLen, false);
    expect(remaining).toBe(59);

    // Rate card #2 Again with re-insertion -> count stays 59
    remaining = computeRemainingAfterRate(remaining, localLen, true);
    expect(remaining).toBe(59);

    // Skip a card -> decrements by 1
    localLen = 38;
    remaining = computeRemainingAfterSkip(remaining, localLen);
    expect(remaining).toBe(58);

    // Undo a card that had been removed -> increments by 1
    localLen = 39;
    remaining = computeRemainingAfterUndo(remaining, localLen, false);
    expect(remaining).toBe(59);

    // Undo a card that was already re-inserted in queue -> count stays 59
    remaining = computeRemainingAfterUndo(remaining, localLen, true);
    expect(remaining).toBe(59);

    // Top-up triggers below threshold 10 when server still has remaining cards
    expect(
      shouldTriggerQueueTopUp({
        loading: false,
        practiceMode: false,
        hasTargetedFilter: false,
        topUpInFlight: false,
        localQueueLength: 9,
        totalQueueRemaining: 29,
      })
    ).toBe(true);
    expect(
      shouldTriggerQueueTopUp({
        loading: false,
        practiceMode: false,
        hasTargetedFilter: false,
        topUpInFlight: false,
        localQueueLength: 10,
        totalQueueRemaining: 29,
      })
    ).toBe(false);

    // Append merges remaining cleanly even if 1 card was rated while append was in flight
    const excludedAtRequest = new Set(["c1", "c2", "c3", "c4"]);
    const afterAppend = computeRemainingAfterAppend({
      currentQueueIds: ["c2", "c3", "c4"], // c1 was rated while request was in flight
      excludedAtRequest,
      mergedQueueLength: 43,
      serverRemaining: 56,
    });
    expect(afterAppend).toBe(59);

    // Server exhausted (0 remaining beyond excluded) -> stops top-up
    const afterExhausted = computeRemainingAfterAppend({
      currentQueueIds: ["c2", "c3", "c4"],
      excludedAtRequest,
      mergedQueueLength: 3,
      serverRemaining: 0,
    });
    expect(afterExhausted).toBe(3);
  });

  it("BUG-02 & TECH-04: builds URL-driven practice hrefs and persists same-day extraNew only", () => {
    expect(buildPracticeReviewHref(null, null)).toBe("/review?mode=practice");
    expect(buildPracticeReviewHref("quite", null)).toBe(
      "/review?slug=quite&mode=practice"
    );
    expect(buildPracticeReviewHref(null, "quite-1")).toBe(
      "/review?senseId=quite-1&mode=practice"
    );

    expect(
      resolveStoredExtraNew({ dateKey: "2026-12-22", extraNew: 20 }, "2026-12-22")
    ).toBe(20);
    expect(
      resolveStoredExtraNew({ dateKey: "2026-12-21", extraNew: 20 }, "2026-12-22")
    ).toBe(0);
    expect(
      resolveStoredExtraNew({ dateKey: "2026-12-22", extraNew: 500 }, "2026-12-22")
    ).toBe(100);
  });

  it("BUG-03: patches library modal entry mastery locally when suspended or restored", () => {
    const entry = {
      slug: "quite",
      masteryStatus: "new" as const,
      activeSensesCount: 2,
      suspendedSensesCount: 0,
      matureSensesCount: 0,
      senses: [
        {
          id: "quite-1",
          fsrsState: 0,
          scheduledDays: 0,
          suspended: false,
          suspendedReason: null,
        },
        {
          id: "quite-2",
          fsrsState: 2,
          scheduledDays: 30,
          suspended: false,
          suspendedReason: null,
        },
      ],
    };

    const allSuspended = applySenseSuspensionPatch(
      entry,
      ["quite-1", "quite-2"],
      true,
      "too_easy"
    );
    expect(allSuspended.masteryStatus).toBe("suspended");
    expect(allSuspended.activeSensesCount).toBe(0);
    expect(allSuspended.suspendedSensesCount).toBe(2);

    const partialRestored = applySenseSuspensionPatch(
      allSuspended,
      ["quite-2"],
      false,
      null
    );
    expect(partialRestored.masteryStatus).toBe("mature");
    expect(partialRestored.activeSensesCount).toBe(1);
    expect(partialRestored.suspendedSensesCount).toBe(1);
    expect(partialRestored.matureSensesCount).toBe(1);
  });

  it("TECH-04: memoizes FSRS scheduler instances by retention and preset", () => {
    const a = getFsrsScheduler(sanitizeStudySettings({ requestRetention: 0.9, stepPreset: "anki_default" }));
    const b = getFsrsScheduler(sanitizeStudySettings({ requestRetention: 0.9, stepPreset: "anki_default" }));
    const c = getFsrsScheduler(sanitizeStudySettings({ requestRetention: 0.85, stepPreset: "calm_10m" }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("TECH-03: prunes expired rate-limit keys and avoids storing empty entries on clean checks", () => {
    const t0 = 1_700_000_000_000;
    expect(isRateLimited("10.0.0.1", t0)).toBe(false);
    expect(getTrackedRateLimitKeysCount()).toBe(0);

    for (let i = 0; i < 7; i += 1) {
      recordFailedAttempt("10.0.0.2", t0 + i * 1000);
    }
    expect(isRateLimited("10.0.0.2", t0 + 8000)).toBe(false);
    recordFailedAttempt("10.0.0.2", t0 + 9000);
    expect(isRateLimited("10.0.0.2", t0 + 10_000)).toBe(true);
    expect(getTrackedRateLimitKeysCount()).toBe(1);

    // After the 15-minute window expires, pruning removes the key completely
    pruneExpiredAttempts(t0 + 16 * 60 * 1000);
    expect(getTrackedRateLimitKeysCount()).toBe(0);
    expect(isRateLimited("10.0.0.2", t0 + 16 * 60 * 1000)).toBe(false);

    recordFailedAttempt("10.0.0.3", t0);
    clearFailedAttempts("10.0.0.3");
    expect(getTrackedRateLimitKeysCount()).toBe(0);
  });

  it("TECH-04: refuses unlocked upserts when a fresh sync_lock is already held", async () => {
    await syncVocabularyFromDisk({ force: true });
    const db = await getDb();

    // Hold a fresh lock as another worker
    await db
      .insert(syncMeta)
      .values({ key: "sync_lock", value: "other-worker", updatedAt: new Date() })
      .onConflictDoUpdate({
        target: syncMeta.key,
        set: { value: "other-worker", updatedAt: new Date() },
      });

    const skipped = await syncVocabularyFromDisk({
      force: true,
      lockRetries: 1,
      lockRetryDelayMs: 5,
    });
    expect(skipped.synced).toBe(false);
    expect(skipped.reason).toBe("concurrent_sync");
    expect(skipped.batchQueries).toBe(0);

    // On a brand-new DB without vocab_sha256, non-forced sync throws instead of writing unlocked
    resetDbForTest();
    resetSyncForTest();
    const freshDb = await getDb();
    await ensureSchema(freshDb);
    await freshDb.insert(syncMeta).values({
      key: "sync_lock",
      value: "boot-worker",
      updatedAt: new Date(),
    });

    await expect(
      syncVocabularyFromDisk({
        force: false,
        lockRetries: 1,
        lockRetryDelayMs: 5,
      })
    ).rejects.toThrow(/sincronización inicial/i);
  });
});

describe("TECH-01, FEAT-01 & FEAT-02: backup/restore round-trip, Cloze & filtered queues", () => {
  beforeEach(() => {
    process.env.PGLITE_MEMORY = "1";
    delete process.env.DATABASE_URL;
    resetDbForTest();
    resetSyncForTest();
  });

  it("TECH-01: validates backups and restores full state + PostgreSQL sequences cleanly on a fresh DB", async () => {
    expect(validateBackupPayload(null).ok).toBe(false);
    expect(validateBackupPayload({ schemaVersion: 1 }).ok).toBe(false);

    await syncVocabularyFromDisk({ force: true });
    const sourceDb = await getDb();

    await saveStudySettings({
      dailyNewLimit: 35,
      requestRetention: 0.85,
      stepPreset: "calm_10m",
      enablePhraseSelection: true,
    });
    await sourceDb
      .update(vocabEntries)
      .set({ deleteCandidate: true, deleteRequestedAt: new Date("2026-12-20T12:00:00Z") })
      .where(eq(vocabEntries.slug, "quite"));
    await sourceDb
      .update(vocabSenses)
      .set({
        fsrsState: 2,
        due: new Date("2026-12-30T12:00:00Z"),
        stability: 14.5,
        difficulty: 5.3,
        scheduledDays: 10,
        reps: 4,
        lapses: 1,
        version: 4,
        suspended: true,
        suspendedReason: "too_easy",
        suspendedAt: new Date("2026-12-20T12:00:00Z"),
      })
      .where(eq(vocabSenses.id, "quite-1"));
    await sourceDb.insert(reviewLogs).values({
      id: 42,
      senseId: "quite-1",
      rating: 3,
      stateBefore: 1,
      reviewedAt: new Date("2026-12-20T11:00:00Z"),
      durationMs: 3200,
      sessionId: "backup-sess",
      clientReviewId: "99999999-1111-4111-8111-111111111111",
    });
    await sourceDb.insert(webInbox).values({
      id: 17,
      word: "serendipity",
      normalizedWord: "serendipity",
      contextSentence: "A moment of serendipity.",
      status: "pending",
      createdAt: new Date("2026-12-20T10:00:00Z"),
    });

    const payload = await buildBackupPayload(sourceDb);
    const validated = validateBackupPayload(payload);
    expect(validated.ok).toBe(true);

    // Wipe to a brand-new empty PGlite DB and test dry-run + actual restore
    resetDbForTest();
    resetSyncForTest();
    const targetDb = await getDb();
    await syncVocabularyFromDisk({ force: true });

    const drySummary = await restoreBackupPayload(targetDb, payload, { dryRun: true });
    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.reviewLogsRestored).toBe(1);
    expect(drySummary.webInboxRestored).toBe(1);
    expect(await targetDb.select().from(reviewLogs)).toHaveLength(0);

    const applied = await restoreBackupPayload(targetDb, payload, { dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.reviewLogsRestored).toBe(1);
    expect(applied.webInboxRestored).toBe(1);

    const restoredSettings = await getStudySettings();
    expect(restoredSettings.dailyNewLimit).toBe(35);
    expect(restoredSettings.stepPreset).toBe("calm_10m");
    expect(restoredSettings.enablePhraseSelection).toBe(true);

    const [restoredEntry] = await targetDb
      .select()
      .from(vocabEntries)
      .where(eq(vocabEntries.slug, "quite"));
    expect(restoredEntry.deleteCandidate).toBe(true);

    const [restoredSense] = await targetDb
      .select()
      .from(vocabSenses)
      .where(eq(vocabSenses.id, "quite-1"));
    expect(restoredSense.reps).toBe(4);
    expect(restoredSense.lapses).toBe(1);
    expect(restoredSense.suspended).toBe(true);
    expect(restoredSense.stability).toBeCloseTo(14.5, 4);

    // Sequences were advanced past restored max IDs (42 and 17)
    const [newLog] = await targetDb
      .insert(reviewLogs)
      .values({ senseId: "quite-2", rating: 3, stateBefore: 0 })
      .returning({ id: reviewLogs.id });
    expect(newLog.id).toBeGreaterThan(42);

    const [newInbox] = await targetDb
      .insert(webInbox)
      .values({ word: "ephemeral", normalizedWord: "ephemeral" })
      .returning({ id: webInbox.id });
    expect(newInbox.id).toBeGreaterThan(17);
  });

  it("FEAT-01: extracts Cloze targets, masks hints, and computes character-level diffs", () => {
    const targets = extractClozeTargets("She **threw away** the old receipts.");
    expect(targets).toEqual(["threw away"]);
    expect(buildClozeHint(targets)).toBe("t···· a···");
    expect(buildClozeBlankWidthCh("go")).toBe(7);
    expect(buildClozeBlankWidthCh("provided that")).toBe(13);

    expect(normalizeClozeAnswer("  Don’t! ")).toBe("don't");
    const exact = compareClozeAnswer("Threw  away.", targets);
    expect(exact.isExact).toBe(true);
    expect(exact.diff.every((d) => d.status === "match")).toBe(true);

    const typo = compareClozeAnswer("thrw away", targets);
    expect(typo.isExact).toBe(false);
    expect(typo.diff.some((d) => d.status === "missing")).toBe(true);
  });

  it("FEAT-02: filters review queue by tags (AND), pos, and mastery (including leeches)", () => {
    const now = new Date("2026-12-22T12:00:00Z");
    const rows = [
      {
        entry: { slug: "a", pos: "phrasal verb", tags: ["work", "daily"] },
        sense: {
          id: "a-1",
          orderIndex: 0,
          fsrsState: 2,
          scheduledDays: 30,
          lapses: 3,
          due: new Date(now.getTime() + 86_400_000 * 5),
        },
      },
      {
        entry: { slug: "b", pos: "noun", tags: ["work"] },
        sense: {
          id: "b-1",
          orderIndex: 0,
          fsrsState: 0,
          scheduledDays: 0,
          lapses: 0,
          due: now,
        },
      },
      {
        entry: { slug: "c", pos: "phrasal verb", tags: ["daily"] },
        sense: {
          id: "c-1",
          orderIndex: 0,
          fsrsState: 1,
          scheduledDays: 0,
          lapses: 0,
          due: new Date(now.getTime() - 60_000),
        },
      },
    ];

    const byPos = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      filterPos: "phrasal verb",
      cramMode: false,
      practiceMode: true,
      newAllowance: 20,
    });
    expect(byPos.orderedQueue.map((r) => r.sense.id).sort()).toEqual(["a-1", "c-1"]);

    const byTagsAnd = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      filterTags: ["work", "daily"],
      cramMode: false,
      practiceMode: true,
      newAllowance: 20,
    });
    expect(byTagsAnd.orderedQueue.map((r) => r.sense.id)).toEqual(["a-1"]);

    // Leeches filter surfaces lapsed cards even if due in the future
    const leechesOnly = selectReviewQueue(rows, {
      now,
      filterSlug: null,
      filterMastery: "leeches",
      cramMode: false,
      practiceMode: false,
      newAllowance: 20,
    });
    expect(leechesOnly.orderedQueue.map((r) => r.sense.id)).toEqual(["a-1"]);
  });
});
