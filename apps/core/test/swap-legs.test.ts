import { describe, expect, it } from 'vitest';
import { legsJson, parseLegs } from '../src/modules/commerce/domain/swap-legs.js';

describe('[T4-G7][I9][I10][R-14] parseLegs fails closed on a corrupt source_payment_legs_json', () => {
  const ok = { order_id: 'o1', payment_intent_id: 'pi_1', card_cents: 7200 };

  it('round-trips a well-formed lineage, including a promo-only leg without a PaymentIntent', () => {
    const legs = [
      { orderId: 'o1', paymentIntentId: 'pi_1', cardCents: 7200n },
      { orderId: 'o2', paymentIntentId: null, cardCents: 0n },
    ];
    expect(parseLegs(JSON.parse(legsJson(legs)))).toEqual(legs);
  });

  it('an empty array is readable (the caller refuses it for a PAID item)', () => {
    expect(parseLegs([])).toEqual([]);
  });

  it.each([
    ['not an array', { order_id: 'o1' }],
    ['null', null],
    ['an entry that is not an object', [ok, 'x']],
    ['an entry without a string order_id', [ok, { payment_intent_id: null, card_cents: 1 }]],
    ['a non-string PaymentIntent', [{ ...ok, payment_intent_id: 5 }]],
    ['a missing PaymentIntent key', [{ order_id: 'o1', card_cents: 1 }]],
    ['non-integer cents', [{ ...ok, card_cents: 1.5 }]],
    ['negative cents', [{ ...ok, card_cents: -1 }]],
    ['string cents', [{ ...ok, card_cents: '7200' }]],
  ])('%s -> undefined (never a silently shortened lineage)', (_name, json) => {
    expect(parseLegs(json)).toBeUndefined();
  });
});
