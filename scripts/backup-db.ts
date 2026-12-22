import fs from "node:fs";
import path from "node:path";
import { getDb } from "../src/db";
import { buildBackupPayload } from "../src/db/backup";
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

  const now = new Date();
  const payload = await buildBackupPayload(db, now);
  const dateStamp = toBogotaDateKey(now);
  const timeStamp = now.toISOString().slice(11, 19).replace(/:/g, "");
  const outDir = path.join(process.cwd(), ".local-backups");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `lexicon-backup-${dateStamp}-${timeStamp}.json`);

  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  console.log(
    `Backup guardado en ${outPath} (${payload.entriesMeta.length} fichas, ${payload.sensesProgress.length} usos, ${payload.reviewLogs.length} repasos, ${payload.webInbox.length} inbox).`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error("Error generando backup:", err);
  process.exit(1);
});
