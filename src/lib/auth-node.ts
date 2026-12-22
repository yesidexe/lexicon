import crypto from "node:crypto";
import { cookies } from "next/headers";
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
  type SessionPayload,
} from "./auth-edge";

const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 8;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TRACKED_KEYS = 2000;

const failedAttempts = new Map<string, number[]>();
let lastPruneAt = 0;

export function pruneExpiredAttempts(now = Date.now()): void {
  for (const [key, timestamps] of failedAttempts.entries()) {
    const fresh = timestamps.filter((ts) => now - ts < ATTEMPT_WINDOW_MS);
    if (fresh.length === 0) {
      failedAttempts.delete(key);
    } else if (fresh.length !== timestamps.length) {
      failedAttempts.set(key, fresh);
    }
  }
  lastPruneAt = now;
}

function maybePrune(now: number): void {
  if (
    failedAttempts.size > 64 ||
    (failedAttempts.size > 0 && now - lastPruneAt >= PRUNE_INTERVAL_MS)
  ) {
    pruneExpiredAttempts(now);
  }
}

export function isRateLimited(clientKey: string, now = Date.now()): boolean {
  maybePrune(now);
  const existing = failedAttempts.get(clientKey);
  if (!existing) return false;
  const timestamps = existing.filter((ts) => now - ts < ATTEMPT_WINDOW_MS);
  if (timestamps.length === 0) {
    failedAttempts.delete(clientKey);
    return false;
  }
  if (timestamps.length !== existing.length) {
    failedAttempts.set(clientKey, timestamps);
  }
  return timestamps.length >= MAX_FAILED_ATTEMPTS;
}

export function recordFailedAttempt(clientKey: string, now = Date.now()): void {
  maybePrune(now);
  const timestamps = (failedAttempts.get(clientKey) ?? []).filter(
    (ts) => now - ts < ATTEMPT_WINDOW_MS
  );
  timestamps.push(now);
  if (!failedAttempts.has(clientKey) && failedAttempts.size >= MAX_TRACKED_KEYS) {
    pruneExpiredAttempts(now);
    if (failedAttempts.size >= MAX_TRACKED_KEYS) {
      const oldestKey = failedAttempts.keys().next().value;
      if (oldestKey !== undefined) {
        failedAttempts.delete(oldestKey);
      }
    }
  }
  failedAttempts.set(clientKey, timestamps);
}

export function clearFailedAttempts(clientKey: string): void {
  failedAttempts.delete(clientKey);
}

export function getTrackedRateLimitKeysCount(): number {
  return failedAttempts.size;
}

export function resetRateLimitForTest(): void {
  failedAttempts.clear();
  lastPruneAt = 0;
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
