import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { buildBackupPayload } from "@/db/backup";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { toBogotaDateKey } from "@/lib/dates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withApiHandler("backup GET", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    const db = await getDb();
    const now = new Date();
    const dateStamp = toBogotaDateKey(now);
    const payload = await buildBackupPayload(db, now);

    return new NextResponse(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="lexicon-backup-${dateStamp}.json"`,
      },
    });
  });
}
