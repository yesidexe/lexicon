import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import vocabularyJson from "../data/vocabulary.json";
import { getDb, resetDbForTest } from "@/db";
import { reviewLogs, vocabEntries, vocabSenses } from "@/db/schema";
import { getStudySettings, saveStudySettings } from "@/db/settings";
import { resetSyncForTest, syncVocabularyFromDisk } from "@/db/sync";
import { signSessionToken, verifySessionToken } from "@/lib/auth-edge";
import { verifyCredentials, verifyScryptHash } from "@/lib/auth-node";
import {
  getCachedCatalogRuntime,
  getCachedExternalDict,
  resetCatalogRuntimeCacheForTest,
} from "@/lib/catalog-cache";
import {
  computeStreaksFromDayKeys,
  getBogotaDayStart,
  toBogotaDateKey,
} from "@/lib/dates";
import { formatIntervalEs, previewSenseRatings, scheduleSenseReview } from "@/lib/fsrs";
import { DeckInboxMatcher } from "@/lib/inbox-matcher";
import { interleaveNewByEntry, selectReviewQueue, spreadConsecutiveEntries } from "@/lib/review-queue";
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

    // Nuevos campos de sesión variada y captura de frases (off por defecto)
    const defaultSanitized = sanitizeStudySettings({});
    expect(defaultSanitized.sessionMode).toBe("varied");
    expect(defaultSanitized.maxAgainPerSession).toBe(2);
    expect(defaultSanitized.againGapCards).toBe(4);
    expect(defaultSanitized.learningCooldownMinutes).toBe(240);
    expect(defaultSanitized.enablePhraseSelection).toBe(false);

    const variedCustom = sanitizeStudySettings({
      sessionMode: "standard",
      maxAgainPerSession: 3,
      againGapCards: 6,
      learningCooldownMinutes: 480,
      enablePhraseSelection: true,
    });
    expect(variedCustom.sessionMode).toBe("standard");
    expect(variedCustom.enablePhraseSelection).toBe(true);
    expect(variedCustom.maxAgainPerSession).toBe(3);
    expect(variedCustom.againGapCards).toBe(6);
    expect(variedCustom.learningCooldownMinutes).toBe(480);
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
