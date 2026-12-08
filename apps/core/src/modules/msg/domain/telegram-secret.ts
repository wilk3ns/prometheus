import { createHash, timingSafeEqual } from 'node:crypto';

/** Telegram's webhook body limit for this route: 256 KB (updates are small; a larger body is never Telegram). */
export const TELEGRAM_WEBHOOK_BODY_LIMIT_BYTES = 256 * 1024;

/**
 * `X-Telegram-Bot-Api-Secret-Token` check. Both sides are hashed with SHA-256 first, so the constant-time comparison runs over two buffers
 * of equal length whatever the caller sent (the length of the real secret never leaks through an early return).
 */
export function verifySecretToken(expected: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(given).digest();
  return timingSafeEqual(a, b);
}
