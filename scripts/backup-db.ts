import fs from "node:fs";
import path from "node:path";
import { asc, desc } from "drizzle-orm";
import { getDb } from "../src/db";
import { reviewLogs, syncMeta, vocabEntries, vocabSenses, webInbox } from "../src/db/schema";
import { getStudySettings } from "../src/db/settings";
import { ensureDatabaseReady } from "../src/db/sync";
import { toBogotaDateKey } from "../src/lib/dates";

function loadDotEnvLocal() {
  const envPath = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

async function main() {
  loadDotEnvLocal();
  await ensureDatabaseReady();
  const db = await getDb();

  const [settings, entries, senses, logs, inbox, meta] = await Promise.all([
    getStudySettings(),
    db.select().from(vocabEntries).orderBy(asc(vocabEntries.orderIndex)),
    db.select().from(vocabSenses).orderBy(asc(vocabSenses.id)),
    db.select().from(reviewLogs).orderBy(desc(reviewLogs.id)),
    db.select().from(webInbox).orderBy(desc(webInbox.id)),
    db.select().from(syncMeta),
  ]);

  const now = new Date();
  const dateStamp = toBogotaDateKey(now);
  const timeStamp = now.toISOString().slice(11, 19).replace(/:/g, "");
  const outDir = path.join(process.cwd(), ".local-backups");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `lexicon-backup-${dateStamp}-${timeStamp}.json`);

  const payload = {
    exportedAt: now.toISOString(),
    schemaVersion: 3,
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
      suspendedAt: s.suspendedAt
        ? new Date(s.suspendedAt).toISOString()
        : null,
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

  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  console.log(
    `Backup guardado en ${outPath} (${entries.length} fichas, ${senses.length} usos, ${logs.length} repasos, ${inbox.length} inbox).`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error("Error generando backup:", err);
  process.exit(1);
});
