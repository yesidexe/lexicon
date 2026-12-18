import fs from "node:fs";
import path from "node:path";
import { syncVocabularyFromDisk } from "../src/db/sync";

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
  const force = !process.argv.includes("--if-changed");
  const result = await syncVocabularyFromDisk({ force });
  console.log(
    result.synced
      ? `Sincronización completada (${result.reason}): ${result.upsertedEntries} fichas, ${result.upsertedSenses} usos en ${result.batchQueries} lotes (${result.durationMs} ms).`
      : `Sin cambios (${result.reason}): ${result.entriesCount} fichas y ${result.sensesCount} usos (${result.durationMs} ms).`
  );
  process.exit(0);
}

main().catch((err) => {
  console.error("Error sincronizando base de datos:", err);
  process.exit(1);
});
