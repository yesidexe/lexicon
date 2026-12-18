import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { syncMeta } from "@/db/schema";
import {
  DEFAULT_STUDY_SETTINGS,
  sanitizeStudySettings,
  type StudySettings,
} from "@/lib/study-settings";

const SETTINGS_KEY = "study_settings";

export async function getStudySettings(): Promise<StudySettings> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(syncMeta)
    .where(eq(syncMeta.key, SETTINGS_KEY))
    .limit(1);

  if (!rows[0]?.value) {
    return DEFAULT_STUDY_SETTINGS;
  }
  try {
    const parsed = JSON.parse(rows[0].value) as Partial<StudySettings>;
    return sanitizeStudySettings(parsed);
  } catch {
    return DEFAULT_STUDY_SETTINGS;
  }
}

export async function saveStudySettings(
  next: Partial<StudySettings>
): Promise<StudySettings> {
  const current = await getStudySettings();
  const clean = sanitizeStudySettings({ ...current, ...next });
  const db = await getDb();
  await db
    .insert(syncMeta)
    .values({
      key: SETTINGS_KEY,
      value: JSON.stringify(clean),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: syncMeta.key,
      set: {
        value: JSON.stringify(clean),
        updatedAt: new Date(),
      },
    });
  return clean;
}
