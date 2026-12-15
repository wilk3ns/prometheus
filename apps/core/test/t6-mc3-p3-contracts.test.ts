import { describe, expect, it } from 'vitest';
import {
  MANUAL_REFUND_MAX_CENTS,
  PROMO_BOUNTY_MAX_CENTS,
  PromoCodeShape,
  STEP_UP_ACTIONS,
  TicketCloseInput,
  TicketClaimInput,
} from '@prometheus/contracts';
import { CAPABILITIES_WITHOUT_ROUTE_YET, PENDING_STEP_UP_CAPABILITIES } from '../src/modules/admin/index.js';

const UUID = '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e';
const UUID2 = '5f1d0f1e-3b7d-4c52-8f5c-2a0d1c9b7e11';

/**
 * [T6-M-C3][P3 item 2][architect RBAC-MATRIX 4.3] the payloads the economics passkeys sign: bounds, closed sets, and that the capability of each action moved out of the
 * pending list when its payload and route landed.
 */
describe('[T6-M-C3][P3] economics step-up payloads', () => {
  const refund = STEP_UP_ACTIONS.MANUAL_REFUND_REQUEST.payload;
  const base = { request_id: UUID, order_id: UUID2, amount_eur_cents: 5000, reason_code: 'GOODWILL_DELAY' };

  it('a manual refund is a whole positive amount up to the ceiling, with a reason from the closed set', () => {
    expect(refund.safeParse(base).success).toBe(true);
    for (const bad of [
      { amount_eur_cents: 0 },
      { amount_eur_cents: -1 },
      { amount_eur_cents: 50.5 },
      { amount_eur_cents: MANUAL_REFUND_MAX_CENTS + 1 },
      { reason_code: 'BECAUSE_I_SAID_SO' },
      { reason_code: 'goodwill' },
      { request_id: 'not-a-uuid' },
    ])
      expect(refund.safeParse({ ...base, ...bad }).success, JSON.stringify(bad)).toBe(false);
    expect(refund.safeParse({ ...base, amount_eur_cents: MANUAL_REFUND_MAX_CENTS }).success).toBe(true);
  });

  it("a sibling override needs a reason of at least 20 characters, a promo code is upper-case without the peer prefix, and the bounty is capped at the column's EUR 35", () => {
    const sibling = STEP_UP_ACTIONS.SIBLING_CARD_OVERRIDE.payload;
    expect(sibling.safeParse({ order_id: UUID, reason: 'x'.repeat(19) }).success).toBe(false);
    expect(sibling.safeParse({ order_id: UUID, reason: 'x'.repeat(20) }).success).toBe(true);
    for (const ok of ['IELTS-BAKU-2027', 'AMB2027', 'A1B2']) expect(PromoCodeShape.test(ok), ok).toBe(true);
    for (const bad of ['PRM-ABCD2345', 'lower', 'AB', 'A--', '-ABC', 'ABC-', 'A B C D', 'X'.repeat(33)])
      expect(PromoCodeShape.test(bad), bad).toBe(false);
    const promo = STEP_UP_ACTIONS.PROMO_MINT.payload;
    const p = {
      code: 'AMB2027',
      kind: 'AMBASSADOR',
      beneficiary_ref: 'ambassador-01',
      reason: 'agreed by the founder',
    };
    expect(promo.safeParse(p).success).toBe(true);
    expect(promo.safeParse({ ...p, partner_bounty_cents: PROMO_BOUNTY_MAX_CENTS }).success).toBe(true);
    expect(promo.safeParse({ ...p, partner_bounty_cents: PROMO_BOUNTY_MAX_CENTS + 1 }).success).toBe(false);
    expect(promo.safeParse({ ...p, kind: 'PEER_REFERRAL' }).success).toBe(false);
    expect(promo.safeParse({ ...p, discount_eur_cents: 1000 }).success, 'the discount is not a field').toBe(
      false,
    );
  });

  it('a ticket is claimed with no body and closed with a note CODE, never a sentence', () => {
    expect(TicketClaimInput.safeParse({}).success).toBe(true);
    expect(TicketClaimInput.safeParse({ x: 1 }).success).toBe(false);
    expect(TicketCloseInput.safeParse({ note_code: 'CONTACTED_STUDENT' }).success).toBe(true);
    for (const bad of ['contacted the student', 'lower_case', 'X', 'A'.repeat(65), ''])
      expect(TicketCloseInput.safeParse({ note_code: bad }).success, bad).toBe(false);
  });

  it('the six economics capabilities have a route now: none is pending, none is listed as without a route; no step-up capability waits for a payload any more (DOC_OVERRIDE landed in P4)', () => {
    expect(PENDING_STEP_UP_CAPABILITIES.map((c) => c.key)).toEqual([]);
    for (const key of [
      'MANUAL_REFUND_REQUEST',
      'SIBLING_CARD_OVERRIDE',
      'PROMO_MINT',
      'ORDER_PII_REDACT',
      'OPS_MAIL_RESEND',
      'SETTLEMENT_RESOLVE',
      'INBOX_READ',
      'INBOX_WORK',
      'PORTALS_HEALTH_READ',
    ])
      expect(CAPABILITIES_WITHOUT_ROUTE_YET, key).not.toHaveProperty(key);
  });
});
