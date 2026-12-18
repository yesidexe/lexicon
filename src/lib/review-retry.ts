export interface PendingReviewAttempt {
  senseId: string;
  rating: 1 | 2 | 3 | 4;
  clientReviewId: string;
  durationMs: number;
}

export interface ReviewFailureInfo {
  senseId: string;
  rating: 1 | 2 | 3 | 4;
  clientReviewId: string;
  message: string;
  status: number | null;
  /** True when the server may have committed the review without returning HTTP 200. */
  isAmbiguous: boolean;
}

/**
 * Reuses the pending `clientReviewId` while the same card remains on screen so
 * retries after lost responses or transient failures remain idempotent.
 */
export function resolvePendingReviewAttempt(
  currentPending: PendingReviewAttempt | null,
  params: {
    senseId: string;
    rating: 1 | 2 | 3 | 4;
    durationMs: number;
    generateId: () => string;
  }
): PendingReviewAttempt {
  if (currentPending && currentPending.senseId === params.senseId) {
    return {
      senseId: params.senseId,
      rating: params.rating,
      clientReviewId: currentPending.clientReviewId,
      durationMs: currentPending.durationMs,
    };
  }
  return {
    senseId: params.senseId,
    rating: params.rating,
    clientReviewId: params.generateId(),
    durationMs: params.durationMs,
  };
}

/**
 * Distinguishes definite non-saved rejections (4xx) from ambiguous network or
 * 5xx failures where the server might have committed before the response arrived.
 */
export function classifyReviewPostError(
  err: unknown,
  attempt: PendingReviewAttempt
): ReviewFailureInfo {
  const status =
    err &&
    typeof err === "object" &&
    "status" in err &&
    typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : null;

  const rawMessage =
    err instanceof Error && err.message
      ? err.message
      : "No se pudo guardar la calificación.";

  const isDefiniteRejection = status !== null && status >= 400 && status < 500;
  if (isDefiniteRejection) {
    return {
      senseId: attempt.senseId,
      rating: attempt.rating,
      clientReviewId: attempt.clientReviewId,
      status,
      isAmbiguous: false,
      message: `No se guardó la calificación: ${rawMessage}`,
    };
  }

  return {
    senseId: attempt.senseId,
    rating: attempt.rating,
    clientReviewId: attempt.clientReviewId,
    status,
    isAmbiguous: true,
    message:
      status === null
        ? "No llegó la respuesta del servidor (pudo haberse guardado). Pulsa Reintentar para sincronizar sin duplicar."
        : `El servidor respondió con error (${status}) y la calificación pudo haberse guardado. Pulsa Reintentar para sincronizar sin duplicar.`,
  };
}
