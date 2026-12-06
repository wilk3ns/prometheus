import type { PaymentLeg } from './swap.js';

/**
 * `commerce.order_item.source_payment_legs_json` (I9/I10, M-15): the payment legs a swap lineage is funded from. Parsing is
 * FAIL-CLOSED: one malformed entry makes the whole value unusable (`undefined`) instead of silently dropping the leg,
 * because a swap that proceeded with fewer legs would write a lineage that no dispute lock can see (R-14).
 */
export function parseLegs(json: unknown): PaymentLeg[] | undefined {
  if (!Array.isArray(json)) return undefined;
  const legs: PaymentLeg[] = [];
  for (const x of json as unknown[]) {
    if (typeof x !== 'object' || x === null) return undefined;
    const r = x as Record<string, unknown>;
    const pi = r['payment_intent_id'];
    const cents = r['card_cents'];
    if (
      typeof r['order_id'] !== 'string' ||
      !(pi === null || typeof pi === 'string') ||
      typeof cents !== 'number' ||
      !Number.isSafeInteger(cents) ||
      cents < 0
    )
      return undefined;
    legs.push({ orderId: r['order_id'], paymentIntentId: pi, cardCents: BigInt(cents) });
  }
  return legs;
}

export const legsJson = (legs: readonly PaymentLeg[]): string =>
  JSON.stringify(
    legs.map((l) => ({
      order_id: l.orderId,
      payment_intent_id: l.paymentIntentId,
      card_cents: Number(l.cardCents),
    })),
  );
