import { NextResponse, type NextRequest } from "next/server";
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  signSessionToken,
} from "@/lib/auth-edge";
import {
  clearFailedAttempts,
  isRateLimited,
  recordFailedAttempt,
  verifyCredentials,
} from "@/lib/auth-node";

export const runtime = "nodejs";

function getClientIp(request: NextRequest): string {
  // Prioriza cabeceras confiables inyectadas por Vercel/proxy antes que x-forwarded-for editable
  const vercelIp = request.headers.get("x-vercel-forwarded-for");
  if (vercelIp) return vercelIp.split(",")[0].trim();
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xff = request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",").at(-1)?.trim() || xff.split(",")[0].trim();
  return "local";
}

export async function POST(request: NextRequest) {
  const clientIp = getClientIp(request);
  if (isRateLimited(clientIp)) {
    return NextResponse.json(
      { error: "Demasiados intentos fallidos. Espera 15 minutos." },
      { status: 429 }
    );
  }

  let body: { username?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Cuerpo JSON inválido" }, { status: 400 });
  }

  const username = body.username ?? "";
  const password = body.password ?? "";

  try {
    const valid = verifyCredentials(username, password);
    if (!valid) {
      recordFailedAttempt(clientIp);
      return NextResponse.json(
        { error: "Usuario o clave incorrectos" },
        { status: 401 }
      );
    }

    clearFailedAttempts(clientIp);
    const canonicalUser = process.env.AUTH_USERNAME?.trim() || username.trim();
    const token = await signSessionToken(canonicalUser);

    const response = NextResponse.json({ ok: true, username: canonicalUser });
    response.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });
    return response;
  } catch (err) {
    console.error("Auth error:", err);
    return NextResponse.json(
      { error: "Error de configuración de autenticación en el servidor" },
      { status: 500 }
    );
  }
}
