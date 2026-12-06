import { describe, expect, it } from 'vitest';
import {
  evaluateSettle,
  type ObligationSnapshot,
  type Resolution,
  type SettleArgs,
  type VendorFacts,
} from '../src/modules/commerce/domain/resolution.js';

/** [T4-G2][consult-3 Q2/Q3] the single resolution table: note code, external-ref prefix, vendor-fact precondition, order shape. */
const snap = (orderId: string | null): ObligationSnapshot => ({
  id: 'ob',
  kind: 'FULL_REFUND',
  status: 'MANUAL_PAYOUT_REQUIRED',
  orderId,
  paymentIntentId: null,
  opsResolution: 'CLAIM_IN_PROGRESS',
  attempts: 1,
  updatedAtText: 't',
});
const NONE: VendorFacts = { disputes: [], refunds: [] };
const lost: VendorFacts = { disputes: [{ status: 'lost' }], refunds: [] };
const won: VendorFacts = { disputes: [{ status: 'won' }], refunds: [] };

interface Row {
  resolution: Resolution;
  noteCode: SettleArgs['noteCode'];
  ref: string;
  badRef: string;
  facts: VendorFacts;
  badFacts: VendorFacts;
  order: boolean;
}
const ROWS: Row[] = [
  {
    resolution: 'PAID_MANUALLY',
    noteCode: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
    ref: 'wise:123456789',
    badRef: 're_abcdefgh12',
    facts: NONE,
    badFacts: lost,
    order: true,
  },
  {
    resolution: 'SETTLED_VIA_CHARGEBACK',
    noteCode: 'CHARGEBACK_LOSS_ACCEPTED',
    ref: 'dp_abcdefgh12',
    badRef: 'wise:123456789',
    facts: lost,
    badFacts: won,
    order: true,
  },
  {
    resolution: 'DISPUTE_WON_REFUND_ISSUED',
    noteCode: 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
    ref: 're_abcdefgh12',
    badRef: 'dp_abcdefgh12',
    facts: won,
    badFacts: lost,
    order: true,
  },
  {
    resolution: 'UNKNOWN_ORDER_REFUNDED',
    noteCode: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
    ref: 're_abcdefgh12',
    badRef: 'pi_abcdefgh12',
    facts: NONE,
    badFacts: NONE,
    order: false,
  },
  {
    resolution: 'UNKNOWN_ORDER_RETAINED',
    noteCode: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
    ref: 'pi_abcdefgh12',
    badRef: 're_abcdefgh12',
    facts: NONE,
    badFacts: NONE,
    order: false,
  },
];

describe('[T4-G2][R-7][R-11] resolution table', () => {
  const args = (r: Row, over: Partial<SettleArgs> = {}): SettleArgs => ({
    resolution: r.resolution,
    externalRef: r.ref,
    noteCode: r.noteCode,
    ticketRef: undefined,
    payeeVerifiedSameAsPayer: true,
    ...over,
  });
  it.each(ROWS)('$resolution accepts exactly its note code, ref prefix and vendor facts', (r) => {
    const s = snap(r.order ? 'order-1' : null);
    expect(evaluateSettle(s, args(r), r.facts)).toBeUndefined();
    const otherNote =
      r.noteCode === 'DUPLICATE_OR_TEST_UNKNOWN_ORDER'
        ? 'CHARGEBACK_LOSS_ACCEPTED'
        : 'DUPLICATE_OR_TEST_UNKNOWN_ORDER';
    expect(evaluateSettle(s, args(r, { noteCode: otherNote }), r.facts)).toBe('NOTE_CODE_MISMATCH');
    expect(evaluateSettle(s, args(r, { externalRef: r.badRef }), r.facts)).toBe(
      'EXTERNAL_REF_PREFIX_MISMATCH',
    );
    if (r.resolution !== 'UNKNOWN_ORDER_REFUNDED' && r.resolution !== 'UNKNOWN_ORDER_RETAINED') {
      const refused = evaluateSettle(s, args(r), r.badFacts);
      expect(refused === 'VENDOR_FACTS_MISMATCH' || refused === 'BLOCKED_BY_DISPUTE').toBe(true);
    }
  });
  it('PAID_MANUALLY can no longer be paired with the Stripe-dashboard note (contradicts R-7)', () => {
    expect(
      evaluateSettle(
        snap('o'),
        {
          ...ROWS[0]!,
          resolution: 'PAID_MANUALLY',
          externalRef: 're_abcdefgh12',
          noteCode: 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
          ticketRef: undefined,
          payeeVerifiedSameAsPayer: true,
        },
        NONE,
      ),
    ).toBe('NOTE_CODE_MISMATCH');
  });
  it('SETTLED_VIA_CHARGEBACK without a lost dispute and DISPUTE_WON without a won dispute are VENDOR_FACTS_MISMATCH', () => {
    expect(
      evaluateSettle(
        snap('o'),
        {
          resolution: 'SETTLED_VIA_CHARGEBACK',
          externalRef: 'dp_abcdefgh12',
          noteCode: 'CHARGEBACK_LOSS_ACCEPTED',
          ticketRef: undefined,
          payeeVerifiedSameAsPayer: true,
        },
        NONE,
      ),
    ).toBe('VENDOR_FACTS_MISMATCH');
    expect(
      evaluateSettle(
        snap('o'),
        {
          resolution: 'DISPUTE_WON_REFUND_ISSUED',
          externalRef: 're_abcdefgh12',
          noteCode: 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
          ticketRef: undefined,
          payeeVerifiedSameAsPayer: true,
        },
        NONE,
      ),
    ).toBe('VENDOR_FACTS_MISMATCH');
  });
  it('[Q3] order shape is checked in both directions', () => {
    const unknown = ROWS[3]!;
    expect(evaluateSettle(snap('order-1'), args(unknown), NONE)).toBe('RESOLUTION_REQUIRES_NO_ORDER');
    expect(evaluateSettle(snap(null), args(ROWS[0]!), NONE)).toBe('RESOLUTION_REQUIRES_ORDER');
  });
});
