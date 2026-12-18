import { NextResponse } from "next/server";
import { syncVocabularyFromDisk } from "@/db/sync";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  return withApiHandler("sync POST", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    const res = await syncVocabularyFromDisk({ force: true });
    return NextResponse.json(res, { headers: NO_STORE_HEADERS });
  });
}
