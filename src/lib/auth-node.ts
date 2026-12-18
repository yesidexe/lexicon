import crypto from "node:crypto";
import { cookies } from "next/headers";
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
  type SessionPayload,
} from "./auth-edge";

const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 8;

const failedAttempts = new Map<string, number[]>();

export function isRateLimited(clientKey: string): boolean {
  const now = Date.now();
  const timestamps = (failedAttempts.get(clientKey) ?? []).filter(
    (ts) => now - ts < ATTEMPT_WINDOW_MS
  );
  failedAttempts.set(clientKey, timestamps);
  return timestamps.length >= MAX_FAILED_ATTEMPTS;
}

export function recordFailedAttempt(clientKey: string): void {
  const now = Date.now();
  const timestamps = (failedAttempts.get(clientKey) ?? []).filter(
    (ts) => now - ts < ATTEMPT_WINDOW_MS
  );
  timestamps.push(now);
  failedAttempts.set(clientKey, timestamps);
}

export function clearFailedAttempts(clientKey: string): void {
  failedAttempts.delete(clientKey);
}

function constantTimeEquals(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a).digest();
  const digestB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function verifyScryptHash(password: string, storedHash: string): boolean {
  const sep = storedHash.includes(":") ? ":" : "$";
  const parts = storedHash.split(sep);
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function verifyCredentials(username: string, password: string): boolean {
  const expectedUser = process.env.AUTH_USERNAME?.trim();
  const expectedHash = process.env.AUTH_PASSWORD_HASH?.trim();

  if (!expectedUser || !expectedHash) {
    throw new Error(
      "AUTH_USERNAME and AUTH_PASSWORD_HASH must be configured in environment variables."
    );
  }

  const userMatches = constantTimeEquals(username.trim(), expectedUser);
  const passwordMatches = verifyScryptHash(password, expectedHash);
  return userMatches && passwordMatches;
}

export async function getServerSession(): Promise<SessionPayload | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(token);
}
