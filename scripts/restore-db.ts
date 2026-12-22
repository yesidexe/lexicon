import fs from "node:fs";
import path from "node:path";
import { getDb } from "../src/db";
import { restoreBackupPayload, validateBackupPayload } from "../src/db/backup";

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

function printUsage() {
  console.log(
    "Uso: npm run restore -- <ruta/al/lexicon-backup.json> [--dry-run] [--yes] [--allow-neon]"
  );
  console.log(
    "  Por defecto corre en modo simulación (--dry-run). Usa --yes para escribir en la base."
  );
  console.log(
    "  Si DATABASE_URL apunta a Neon/PostgreSQL remoto, exige además --allow-neon o ALLOW_NEON_RESTORE=1."
  );
}

async function main() {
  loadDotEnvLocal();

  const argv = process.argv.slice(2);
  const fileArg = argv.find((a) => !a.startsWith("-"));
  const hasYes = argv.includes("--yes");
  const hasDryRunFlag = argv.includes("--dry-run");
  const allowNeon =
    argv.includes("--allow-neon") || process.env.ALLOW_NEON_RESTORE === "1";

  if (!fileArg || argv.includes("--help") || argv.includes("-h")) {
    printUsage();
    process.exit(fileArg ? 0 : 1);
  }

  const backupPath = path.resolve(process.cwd(), fileArg);
  if (!fs.existsSync(backupPath)) {
    console.error(`Error: no existe el archivo de backup: ${backupPath}`);
    process.exit(1);
  }

  const dryRun = hasDryRunFlag || !hasYes;
  const targetIsRemote = Boolean(process.env.DATABASE_URL?.trim());

  if (!dryRun && targetIsRemote && !allowNeon) {
    console.error(
      "Bloqueado por seguridad: DATABASE_URL está configurada (Neon/PostgreSQL remoto)."
    );
    console.error(
      "Para confirmar la sobreescritura remota, añade --allow-neon o define ALLOW_NEON_RESTORE=1."
    );
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  } catch (err) {
    console.error("Error parseando JSON del backup:", err);
    process.exit(1);
  }

  const validation = validateBackupPayload(parsed);
  if (!validation.ok) {
    console.error("Backup inválido:");
    for (const msg of validation.errors) {
      console.error(` - ${msg}`);
    }
    process.exit(1);
  }

  const targetLabel = targetIsRemote
    ? "PostgreSQL remoto (DATABASE_URL)"
    : "PGlite local (.local-pg)";
  console.log(
    `${dryRun ? "[DRY-RUN]" : "[APLICANDO]"} Destino: ${targetLabel} · Backup del ${validation.payload.exportedAt}`
  );

  const db = await getDb();
  const summary = await restoreBackupPayload(db, validation.payload, { dryRun });

  console.log(
    [
      dryRun ? "Simulación completada (sin escribir cambios):" : "Restauración completada:",
      ` - Fichas (meta): ${summary.entriesMetaMatched} coincidentes (${summary.entriesMetaSkipped} omitidas)`,
      ` - Sentidos (FSRS/estado): ${summary.sensesProgressMatched} coincidentes (${summary.sensesProgressSkipped} omitidos)`,
      ` - Historial review_logs: ${summary.reviewLogsRestored} registros (${summary.reviewLogsSkipped} omitidos)`,
      ` - Web inbox: ${summary.webInboxRestored} registros`,
      ` - Ajustes / sync_meta: ${summary.syncMetaRestored} claves`,
    ].join("\n")
  );
  if (dryRun) {
    console.log("Ejecuta con --yes para aplicar esta restauración.");
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("Error restaurando backup:", err);
  process.exit(1);
});
