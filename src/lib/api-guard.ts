import { NextResponse } from "next/server";
import { ensureDatabaseReady } from "@/db/sync";
import { isDemoSession } from "@/lib/auth-edge";
import { getServerSession } from "@/lib/auth-node";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sanitizeUuid(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

export function clampIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export async function requireAuthorizedDb(options?: { writable?: boolean }) {
  const session = await getServerSession();
  if (!session) {
    return {
      session: null,
      errorResponse: NextResponse.json(
        { error: "No autorizado" },
        { status: 401, headers: NO_STORE_HEADERS }
      ),
    };
  }
  if (options?.writable && isDemoSession(session)) {
    return {
      session,
      errorResponse: NextResponse.json(
        {
          error:
            "Modo demo (solo lectura): esta acción no modifica la base de datos.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      ),
    };
  }
  await ensureDatabaseReady();
  return { session, errorResponse: null };
}

export async function withApiHandler(
  routeName: string,
  fn: () => Promise<NextResponse>
): Promise<NextResponse> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[API ${routeName}] Error:`, err);
    return NextResponse.json(
      { error: "Error interno del servidor. Intenta de nuevo en unos segundos." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
