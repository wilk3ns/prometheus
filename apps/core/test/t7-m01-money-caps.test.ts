import { describe, expect, it } from 'vitest';
import {
  MANUAL_REFUND_MAX_CENTS,
  MANUAL_REFUND_REASON_CODES,
  ManualRefundPayload,
  PARTNER_PAYOUT_SINGLE_ITEM_MAX_CENTS,
  manualRefundOrderCapCents,
  manualRefundRoomCents,
  manualRefundSelfApproveCeilingCents,
  partnerPayoutCents,
  payoutTierOf,
  selfApproval,
  selfApprovalCapCents,
} from '@prometheus/contracts';
import {
  guard1Violated,
  guard2Violated,
  guardBasisOfPayout,
  type LineageHead,
} from '../src/modules/commerce/domain/cfo-guards.js';

/** [T7 M-0.1][finance U-7 + U-6, COMM-ARCH-T7-RULINGS section 2] the pure halves of the manual-refund ceilings and the partner payout tier; the SQL halves are proved in t7-m01-money.it.ts. */
const UUID = '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e';

describe('[T7-U7] manual refund ceiling and reason set', () => {
  it('the ceiling is EUR 1,000 and the reason set is exactly the six finance codes (the old interim five are gone)', () => {
    expect(MANUAL_REFUND_MAX_CENTS).toBe(100_000);
    expect([...MANUAL_REFUND_REASON_CODES]).toEqual([
      'GOODWILL_DELAY',
      'DUPLICATE_CHARGE',
      'TECH_FAILURE_VOICE_OR_VAULT',
      'WIKI_ERROR_POST_PAY',
      'OPS_ESCALATION_APPROVED',
      'LEGAL_WITHDRAWAL',
    ]);
    const base = {
      request_id: UUID,
      order_id: UUID,
      amount_eur_cents: 100_000,
      reason_code: 'LEGAL_WITHDRAWAL',
    };
    expect(ManualRefundPayload.safeParse(base).success).toBe(true);
    // failing controls: one cent over the new ceiling, and each interim code the old contract accepted
    expect(ManualRefundPayload.safeParse({ ...base, amount_eur_cents: 100_001 }).success).toBe(false);
    for (const old of [
      'SERVICE_FAILURE',
      'DUPLICATE_PAYMENT',
      'POST_PAYMENT_INELIGIBILITY',
      'GOODWILL',
      'OTHER_SEE_TICKET',
    ])
      expect(ManualRefundPayload.safeParse({ ...base, reason_code: old }).success, old).toBe(false);
  });

  it('role ceilings: OPS_MANAGER 150, SUPER_ADMIN 500, every other role (and an unknown one) 0', () => {
    expect(manualRefundSelfApproveCeilingCents('OPS_MANAGER')).toBe(15_000);
    expect(manualRefundSelfApproveCeilingCents('SUPER_ADMIN')).toBe(50_000);
    for (const role of ['FINANCE_ANALYST', 'STUDENT_SUPPORT', 'WIKI_EDITOR', 'toString', '__proto__', ''])
      expect(manualRefundSelfApproveCeilingCents(role), role).toBe(0);
  });

  it('cap = LEAST(personal cap, ceiling); a SUPER_ADMIN without a personal cap has its ceiling, any other role without one has nothing', () => {
    expect(selfApprovalCapCents('SUPER_ADMIN', null)).toBe(50_000);
    expect(selfApprovalCapCents('SUPER_ADMIN', 1_000_000)).toBe(50_000); // the uncapped T6 behaviour is gone
    expect(selfApprovalCapCents('SUPER_ADMIN', 20_000)).toBe(20_000);
    expect(selfApprovalCapCents('OPS_MANAGER', 1_000_000)).toBe(15_000);
    expect(selfApprovalCapCents('OPS_MANAGER', null)).toBe(0);
    expect(selfApprovalCapCents('FINANCE_ANALYST', 1_000_000)).toBe(0);
  });

  it('selfApproval edges: exactly at the ceiling is SELF, one cent over queues; a role without a ceiling always queues', () => {
    const op = {
      role: 'OPS_MANAGER',
      holdsRefundApprove: true,
      personalCapCents: 1_000_000,
      priorSelfApprovedCents: 0,
    };
    expect(selfApproval({ ...op, amountCents: 15_000 })).toBe('SELF');
    expect(selfApproval({ ...op, amountCents: 15_001 })).toBe('CAP_EXCEEDED');
    const sa = {
      role: 'SUPER_ADMIN',
      holdsRefundApprove: true,
      personalCapCents: null,
      priorSelfApprovedCents: 0,
    };
    expect(selfApproval({ ...sa, amountCents: 50_000 })).toBe('SELF');
    expect(selfApproval({ ...sa, amountCents: 50_001 })).toBe('CAP_EXCEEDED');
    expect(selfApproval({ ...sa, amountCents: 100_000 })).toBe('CAP_EXCEEDED');
    expect(
      selfApproval({
        role: 'FINANCE_ANALYST',
        holdsRefundApprove: true,
        personalCapCents: 1_000_000,
        priorSelfApprovedCents: 0,
        amountCents: 1,
      }),
    ).toBe('CAP_EXCEEDED');
    expect(selfApproval({ ...sa, holdsRefundApprove: false, amountCents: 1 })).toBe('ROLE_REQUEST_ONLY');
  });

  it('[U-7][R1] the self-approval cap is a TOTAL per order: what the creator already self-approved counts, so a split refund queues once the cap is used (control: per-request reading would approve all)', () => {
    const op = { role: 'OPS_MANAGER', holdsRefundApprove: true, personalCapCents: 1_000_000 };
    expect(selfApproval({ ...op, amountCents: 15_000, priorSelfApprovedCents: 0 })).toBe('SELF');
    expect(selfApproval({ ...op, amountCents: 10_000, priorSelfApprovedCents: 5_000 })).toBe('SELF');
    expect(selfApproval({ ...op, amountCents: 100, priorSelfApprovedCents: 15_000 })).toBe('CAP_EXCEEDED');
    expect(selfApproval({ ...op, amountCents: 10_001, priorSelfApprovedCents: 5_000 })).toBe('CAP_EXCEEDED');
    const sa = { role: 'SUPER_ADMIN', holdsRefundApprove: true, personalCapCents: null };
    expect(selfApproval({ ...sa, amountCents: 50_000, priorSelfApprovedCents: 50_000 })).toBe('CAP_EXCEEDED');
    expect(selfApproval({ ...sa, amountCents: 1, priorSelfApprovedCents: 49_999 })).toBe('SELF');
  });

  it('order ceiling is min(card-paid, EUR 1,000); the room left never goes negative', () => {
    expect(manualRefundOrderCapCents(16_700)).toBe(16_700);
    expect(manualRefundOrderCapCents(250_000)).toBe(100_000);
    expect(manualRefundRoomCents(250_000, 60_000)).toBe(40_000);
    expect(manualRefundRoomCents(250_000, 100_000)).toBe(0);
    expect(manualRefundRoomCents(16_700, 20_000)).toBe(0);
    expect(manualRefundRoomCents(16_700, 0)).toBe(16_700);
  });
});

const head = (over: Partial<LineageHead> = {}): LineageHead => ({
  itemId: 'i',
  itemStatus: 'ACTIVE',
  refundedCents: 0n,
  unitPriceCents: 5_750n,
  applicationStatus: 'SUBMITTED',
  scenarioAChoicePending: false,
  ...over,
});

describe('[T7-U6] partner payout tier', () => {
  it('pays min(bounty, EUR 15) unless the order has >= 2 items AND >= EUR 115 list; each edge of the pair', () => {
    const o = { bountyCents: 3_500 };
    expect(partnerPayoutCents({ ...o, activeItems: 1, listSubtotalCents: 50_000 })).toBe(1_500);
    expect(partnerPayoutCents({ ...o, activeItems: 2, listSubtotalCents: 11_499 })).toBe(1_500);
    expect(partnerPayoutCents({ ...o, activeItems: 2, listSubtotalCents: 11_500 })).toBe(3_500);
    expect(partnerPayoutCents({ ...o, activeItems: 3, listSubtotalCents: 11_500 })).toBe(3_500);
    expect(partnerPayoutCents({ ...o, activeItems: 0, listSubtotalCents: 11_500 })).toBe(1_500);
    // a bounty that is already within the tier is never raised, and a EUR 16 bounty on a single item is cut to EUR 15
    expect(partnerPayoutCents({ bountyCents: 1_200, activeItems: 1, listSubtotalCents: 5_000 })).toBe(1_200);
    expect(partnerPayoutCents({ bountyCents: 1_500, activeItems: 1, listSubtotalCents: 5_000 })).toBe(1_500);
    expect(partnerPayoutCents({ bountyCents: 1_600, activeItems: 1, listSubtotalCents: 5_000 })).toBe(
      PARTNER_PAYOUT_SINGLE_ITEM_MAX_CENTS,
    );
  });

  it('the tier of an amount: <= 1500 is single-item, 1501 and above keeps Guard 1', () => {
    expect(payoutTierOf(1)).toBe('SINGLE_ITEM');
    expect(payoutTierOf(1_500)).toBe('SINGLE_ITEM');
    expect(payoutTierOf(1_501)).toBe('GUARD_1');
    expect(guardBasisOfPayout(1_500)).toBe('SINGLE_ITEM');
    expect(guardBasisOfPayout(1_600)).toBe('GUARD_1');
  });

  it('vest rules: a EUR 15 payout stays earned with ONE lineage still standing, a larger one is all-or-nothing on Guard 1', () => {
    const two = [head(), head({ itemStatus: 'REFUND_PENDING' })]; // one lineage is being card-refunded
    expect(guard1Violated(two, 'SINGLE_ITEM')).toBe(false);
    expect(guard1Violated(two, 'GUARD_1')).toBe(true);
    // failing control: every lineage refunded to the card claws even the small payout back
    const none = [
      head({ itemStatus: 'REFUNDED', refundedCents: 5_750n }),
      head({ itemStatus: 'REFUND_PENDING' }),
    ];
    expect(guard1Violated(none, 'SINGLE_ITEM')).toBe(true);
    // a single unrefunded head below EUR 115 list still vests the small payout
    expect(guard1Violated([head()], 'SINGLE_ITEM')).toBe(false);
    expect(guard1Violated([head()])).toBe(true);
    // guard 2: the only standing lineage is unresolved -> hold (re-arm), not vest
    const open = head({ applicationStatus: 'PAID_RESOLVING_REQ' });
    expect(guard2Violated([open], 'SINGLE_ITEM')).toBe(true);
    expect(guard2Violated([open, head()], 'SINGLE_ITEM')).toBe(false);
  });
});
