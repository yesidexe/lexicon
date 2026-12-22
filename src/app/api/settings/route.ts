import { NextResponse, type NextRequest } from "next/server";
import { getStudySettings, saveStudySettings } from "@/db/settings";
import {
  NO_STORE_HEADERS,
  requireAuthorizedDb,
  withApiHandler,
} from "@/lib/api-guard";
import { isDemoSession } from "@/lib/auth-edge";
import { DEFAULT_STUDY_SETTINGS } from "@/lib/study-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return withApiHandler("settings GET", async () => {
    const { session, errorResponse } = await requireAuthorizedDb();
    if (errorResponse) return errorResponse;

    const settings = isDemoSession(session)
      ? DEFAULT_STUDY_SETTINGS
      : await getStudySettings();
    return NextResponse.json(settings, { headers: NO_STORE_HEADERS });
  });
}

export async function PUT(request: NextRequest) {
  return withApiHandler("settings PUT", async () => {
    const { errorResponse } = await requireAuthorizedDb({ writable: true });
    if (errorResponse) return errorResponse;

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "JSON inválido" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const saved = await saveStudySettings(body);
    return NextResponse.json(saved, { headers: NO_STORE_HEADERS });
  });
}
