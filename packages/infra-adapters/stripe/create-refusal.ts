/**
 * Which PaymentIntent create failures are a DEFINITE refusal (the order may close) and which leave the outcome UNKNOWN (the order stays open, the same key is replayed).
 * Duck-typed on the SDK error's own fields (`type`, `code`, `statusCode`) so this file needs no SDK import and is testable without one.
 * A definite refusal is a 4xx that is not a timeout (408), a conflict (409: a concurrent request under the same key) or a rate limit (429), carries no
 * retryable code, and is not an idempotency error. Anything else (5xx, connection failure, no status) is unknown.
 */
const UNDECIDED_CODES: ReadonlySet<string> = new Set([
  'idempotency_key_in_use',
  'lock_timeout',
  'rate_limit',
]);

export function definiteRefusal(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const e = error as { type?: unknown; code?: unknown; statusCode?: unknown };
  if (typeof e.type !== 'string' || !e.type.startsWith('Stripe') || e.type === 'StripeIdempotencyError')
    return undefined;
  const status = e.statusCode;
  if (typeof status !== 'number' || status < 400 || status >= 500 || [408, 409, 429].includes(status))
    return undefined;
  const code = typeof e.code === 'string' ? e.code : undefined;
  if (code !== undefined && UNDECIDED_CODES.has(code)) return undefined;
  return code ?? `http_${String(status)}`;
}
