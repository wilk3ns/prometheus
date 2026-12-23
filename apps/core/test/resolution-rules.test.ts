import { describe, expect, it } from 'vitest';
import {
  evaluateRetryNow,
  evaluateSettle,
  containsValidIban,
  isValidExternalRef,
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
  consecutiveFailures: 0,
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

describe('[T4-G2][R-6][M-s] resolution vs obligation kind, and the IBAN filter', () => {
  const paid = (over: Partial<SettleArgs> = {}): SettleArgs => ({
    resolution: 'PAID_MANUALLY',
    externalRef: 'wise:123456789',
    noteCode: 'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
    ticketRef: undefined,
    payeeVerifiedSameAsPayer: true,
    ...over,
  });
  it.each(['FULL_REFUND', 'PARTIAL_REFUND'])('PAID_MANUALLY is accepted for a %s', (kind) => {
    expect(evaluateSettle({ ...snap('o'), kind }, paid(), NONE)).toBeUndefined();
  });
  it.each(['CANCEL_INTENT', 'CLOSE_ORDER', 'ORDER_PAID', 'DISPUTE', 'SEND_RECEIPT', 'RECORD_VAT_EVIDENCE'])(
    'PAID_MANUALLY on a %s owes no money to a person: RESOLUTION_KIND_MISMATCH (failing control)',
    (kind) => {
      expect(evaluateSettle({ ...snap('o'), kind }, paid(), NONE)).toBe('RESOLUTION_KIND_MISMATCH');
    },
  );
  it('UNKNOWN_ORDER_* only on a null-order row, PAID_MANUALLY never on one', () => {
    expect(
      evaluateSettle(
        snap('o'),
        paid({
          resolution: 'UNKNOWN_ORDER_REFUNDED',
          externalRef: 're_abcdefgh12',
          noteCode: 'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
        }),
        NONE,
      ),
    ).toBe('RESOLUTION_REQUIRES_NO_ORDER');
    expect(evaluateSettle(snap(null), paid(), NONE)).toBe('RESOLUTION_REQUIRES_ORDER');
  });
  it.each([
    'lhv:EE38-2200-2210-2014-5685',
    'lhv:EE38.2200.2210.2014.5685',
    'lhv:EE38 2200 2210 2014 5685',
    'lhv:EE382200221020145685',
    'lhv:ee38_2200_2210_2014_5685',
    'wise:EE382200221020145685',
    // L1 (TECH_CONSULT-9): an IBAN hidden behind a prefix is found by the mod-97 window scan
    'lhv:wire-EE382200221020145685',
    // U-T4-6: the colon-less prefixes carry the same guard
    're_EE382200221012345678',
    'dp_EE38-2200-2210-1234-5678',
  ])('refuses the bank identifier %s however it is grouped', (ref) => {
    expect(isValidExternalRef(ref)).toBe(false);
  });
  it('L1: a 15..34 character window that fails mod-97 is NOT an IBAN (control for the scan)', () => {
    expect(containsValidIban('wire-EE382200221020145685')).toBe(true);
    expect(containsValidIban('wire-EE382200221020145686')).toBe(false);
    expect(isValidExternalRef('lhv:2026120612345')).toBe(true);
  });
  it.each(['wise:123456789', 'lhv:REF20261206', 're_abcdefgh12', 'pi_abcdefgh12', 'dp_abcdefgh12'])(
    'accepts the reference %s',
    (ref) => {
      expect(isValidExternalRef(ref)).toBe(true);
    },
  );
});

/** [T8-P13][ARCHITECT-P12-BE2-EXIT section 2, B] the same refusals as `commerce.api_retry_obligation_now` (`t8-p13-retry-now.it.ts` runs both over one table of rows). */
describe('[T8-P13] evaluateRetryNow', () => {
  it('only an open, unclaimed obligation in backoff may be retried now', () => {
    const inBackoff = { status: 'PENDING', opsResolution: null, consecutiveFailures: 3 };
    expect(evaluateRetryNow(inBackoff)).toBeUndefined();
    expect(evaluateRetryNow({ ...inBackoff, status: 'VENDOR_PENDING' })).toBeUndefined();
    for (const status of ['SUCCEEDED', 'MANUAL_PAYOUT_REQUIRED', 'AWAITING_APPROVAL'])
      expect(evaluateRetryNow({ ...inBackoff, status })).toBe('NOT_OPEN');
    expect(evaluateRetryNow({ ...inBackoff, opsResolution: 'CLAIM_IN_PROGRESS' })).toBe('ALREADY_CLAIMED');
    expect(evaluateRetryNow({ ...inBackoff, consecutiveFailures: 0 })).toBe('NOT_IN_BACKOFF');
  });
});
