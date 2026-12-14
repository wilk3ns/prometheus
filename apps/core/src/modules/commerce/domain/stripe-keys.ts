/**
 * Stripe `Idempotency-Key` derivations (founder directive FD 2026-12-17). Every key is a PURE function of a durable record
 * of ours (ids and counters that are already persisted before the call), never a random per-call value: a restarted
 * process re-derives the same key and sends the same parameters, so Stripe replays the one result instead of acting twice.
 * Keys carry ids only (no PII) and stay far below Stripe's 255-character limit.
 */
export const STRIPE_KEY_MAX = 255;

const checked = (key: string): string => {
  if (key.length > STRIPE_KEY_MAX) throw new RangeError('stripe idempotency key too long');
  return key;
};

/** PaymentIntent create: the order, its price hash and how many of its intents were already written off. */
export const piCreateKey = (orderId: string, pricedSha256: string, attemptNo: number): string =>
  checked(`pi-create:${orderId}:${pricedSha256.slice(0, 16)}:${attemptNo}`);

/** Refund create: the refund obligation and its leg (the obligation row is the durable record). */
export const refundCreateKey = (obligationId: string, leg = 0): string =>
  checked(`refund:${obligationId}:a${leg}`);

/**
 * PaymentIntent cancel (order close or orphan write-off): a cancel has no parameters, so ONE key per intent is the whole
 * truth: every retry, from any claim or process, replays the same cancel.
 */
export const piCancelKey = (intentId: string): string => checked(`cancel:${intentId}`);
