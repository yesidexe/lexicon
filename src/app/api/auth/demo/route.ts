import { NextResponse } from "next/server";
import {
  DEMO_SESSION_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from "@/lib/auth-edge";
import { NO_STORE_HEADERS } from "@/lib/api-guard";

export const runtime = "nodejs";

export async function POST() {
  if (process.env.DEMO_MODE_DISABLED === "1") {
    return NextResponse.json(
      { error: "El modo demo está deshabilitado en este entorno." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const token = await signSessionToken("demo", DEMO_SESSION_TTL_SECONDS, "demo");
    const response = NextResponse.json(
      { ok: true, username: "demo", role: "demo" },
      { headers: NO_STORE_HEADERS }
    );
    response.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: DEMO_SESSION_TTL_SECONDS,
    });
    return response;
  } catch (err) {
    console.error("Demo auth error:", err);
    return NextResponse.json(
      { error: "No se pudo iniciar la sesión demo." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
