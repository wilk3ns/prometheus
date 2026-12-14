import { describe, expect, it } from 'vitest';
import {
  holdConflicts,
  holdStateOf,
  purchaseRefusalCode,
  type ProgramHold,
} from '../src/modules/commerce/domain/purchase-holds.js';
import { attemptsView, orderRead, paymentStateOf } from '../src/modules/commerce/app/order-read.js';
import { FAILED_CONFIRM_CAP } from '../src/modules/commerce/domain/rules.js';
import type { OrderView } from '../src/modules/commerce/app/ports.js';

/**
 * [T7-M-Q][R4c H-1, M-21][guardrails: no double purchase of one programme and season, ADR-S-T7-21 failed-confirmation cap] the pure rules: which holds stop a new order, which refusal names them, and
 * what payment state an order reports.
 */
const hold = (
  orderId: string,
  status: ProgramHold['orderStatus'],
  programId: string,
  season = '2027-FALL',
): ProgramHold => ({
  orderId,
  orderStatus: status,
  programId,
  admissionSeason: season,
});
const item = (programId: string, season = '2027-FALL') => ({
  program_id: programId,
  admission_season: season,
});

describe('[T7-M-Q][H-1] holdConflicts', () => {
  const holds = [
    hold('o-paid', 'PAID', 'p1'),
    hold('o-open', 'PENDING_PAYMENT', 'p2'),
    hold('o-open', 'PENDING_PAYMENT', 'p3'),
    hold('o-parent', 'PENDING_PARENT', 'p4'),
    hold('o-disp', 'DISPUTED', 'p5'),
    hold('o-part', 'PARTIALLY_REFUNDED', 'p6'),
    hold('o-paid', 'PAID', 'p7', '2028-FALL'),
  ];

  it('a paid, partly refunded or disputed programme always stops the order (PURCHASED), even when its order is "replaced"', () => {
    const c = holdConflicts(
      holds,
      [item('p1'), item('p5'), item('p6')],
      new Set(['o-paid', 'o-disp', 'o-part']),
    );
    expect(c.map((x) => [x.programId, x.state])).toEqual([
      ['p1', 'PURCHASED'],
      ['p5', 'PURCHASED'],
      ['p6', 'PURCHASED'],
    ]);
    expect(purchaseRefusalCode(c)).toBe('PROGRAM_ALREADY_PURCHASED');
  });

  it('an open order stops a different order (IN_OPEN_ORDER) but not the order the new one replaces (the failing control: the same cart again is allowed)', () => {
    const other = holdConflicts(holds, [item('p2'), item('p4')], new Set());
    expect(other.map((x) => [x.programId, x.state, x.orderId])).toEqual([
      ['p2', 'IN_OPEN_ORDER', 'o-open'],
      ['p4', 'IN_OPEN_ORDER', 'o-parent'],
    ]);
    expect(purchaseRefusalCode(other)).toBe('PROGRAM_IN_OPEN_ORDER');
    expect(
      holdConflicts(holds, [item('p2'), item('p3'), item('p4')], new Set(['o-open', 'o-parent'])),
    ).toEqual([]);
  });

  it('only the programme AND the season named conflict; PURCHASED wins the code when both kinds are present, every conflict is still listed', () => {
    expect(holdConflicts(holds, [item('p7')], new Set())).toEqual([]);
    expect(holdConflicts(holds, [item('p7', '2028-FALL')], new Set()).map((x) => x.programId)).toEqual([
      'p7',
    ]);
    const both = holdConflicts(holds, [item('p1'), item('p2')], new Set());
    expect(both).toHaveLength(2);
    expect(purchaseRefusalCode(both)).toBe('PROGRAM_ALREADY_PURCHASED');
  });

  it('holdStateOf: the two open statuses are IN_OPEN_ORDER, every other held status is PURCHASED', () => {
    expect(['PENDING_PAYMENT', 'PENDING_PARENT'].map((s) => holdStateOf(s as OrderView['status']))).toEqual([
      'IN_OPEN_ORDER',
      'IN_OPEN_ORDER',
    ]);
    expect(
      ['PAID', 'PARTIALLY_REFUNDED', 'DISPUTED'].map((s) => holdStateOf(s as OrderView['status'])),
    ).toEqual(['PURCHASED', 'PURCHASED', 'PURCHASED']);
  });
});

const baseOrder = (over: Partial<OrderView> = {}): OrderView => ({
  id: '11111111-1111-4111-8111-111111111111',
  orderRef: 'PRM-2027-AAAAAAAAAA',
  applicantId: '22222222-2222-4222-8222-222222222222',
  status: 'PENDING_PAYMENT',
  paidByRole: 'STUDENT',
  seasonCode: '2027-FALL',
  catalogUsed: 'OPTION_C_VAT_INCLUSIVE',
  foundingBetaApplied: false,
  campaign: null,
  promoCode: null,
  inputs: { kind: 'CART', items: [], promoCode: null, seasonCode: '2027-FALL' },
  pricedSha256: 'a'.repeat(64),
  taxJurisdiction: 'AZ',
  azVatRegime: 'POST_STS_INCLUSIVE',
  listSubtotal: 12_000n,
  tier1Discount: 0n,
  promoDiscount: 0n,
  swapCreditUsed: 0n,
  promoCreditUsed: 0n,
  gross: 12_000n,
  vat: 1_831n,
  net: 10_169n,
  providerPaymentIntentId: 'pi_x',
  requiresGuardian: false,
  guardianName: null,
  guardianEmail: null,
  paymentWindowExpiresAt: new Date('2027-01-01T00:00:00Z'),
  closeReason: null,
  orderKind: 'CART',
  swapFromOrderItemId: null,
  swapTargetApplicationId: null,
  vatCreditNote: 0n,
  processingRearmCount: 0,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  paidAt: null,
  vos55DeliveredAt: null,
  items: [],
  ...over,
});

describe('[T7-M-Q][M-21] paymentStateOf / attemptsView', () => {
  it('open orders: no intent -> NOT_STARTED, intent -> AWAITING_PAYMENT, a failed confirmation -> DECLINED, a deferred close for a processing payment -> PROCESSING, a parent order -> AWAITING_PARENT', () => {
    expect(paymentStateOf(baseOrder({ providerPaymentIntentId: null }), 0)).toBe('NOT_STARTED');
    expect(paymentStateOf(baseOrder(), 0)).toBe('AWAITING_PAYMENT');
    expect(paymentStateOf(baseOrder(), 1)).toBe('DECLINED');
    expect(paymentStateOf(baseOrder({ processingRearmCount: 1 }), 3)).toBe('PROCESSING');
    expect(paymentStateOf(baseOrder({ status: 'PENDING_PARENT', paidByRole: 'PARENT' }), 0)).toBe(
      'AWAITING_PARENT',
    );
  });

  it('settled and closed orders report the money state, whatever failed before', () => {
    const s = (status: OrderView['status']) => paymentStateOf(baseOrder({ status }), 4);
    expect([
      s('PAID'),
      s('PARTIALLY_REFUNDED'),
      s('DISPUTED'),
      s('REFUNDED'),
      s('FAILED'),
      s('CANCELLED'),
    ]).toEqual(['PAID', 'PAID', 'PAID', 'REFUNDED', 'CLOSED', 'CLOSED']);
  });

  it('the attempts view counts down to the cap and never goes below zero (the control: at the cap there is nothing left)', () => {
    expect(attemptsView(0)).toEqual({
      failed_confirms_24h: 0,
      max_failed_confirms_24h: FAILED_CONFIRM_CAP,
      remaining: FAILED_CONFIRM_CAP,
    });
    expect(attemptsView(FAILED_CONFIRM_CAP - 1).remaining).toBe(1);
    expect(attemptsView(FAILED_CONFIRM_CAP).remaining).toBe(0);
    expect(attemptsView(FAILED_CONFIRM_CAP + 5).remaining).toBe(0);
  });
});

describe('[T7-M-Q] orderRead', () => {
  it('names the lines from the Wiki facts, carries the link state but never a token, and shows an EXPIRED state for an ACTIVE link past its expiry', () => {
    const o = baseOrder({
      status: 'PENDING_PARENT',
      paidByRole: 'PARENT',
      providerPaymentIntentId: null,
      items: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          programId: 'u1:bsc',
          programSeasonSpecId: '44444444-4444-4444-8444-444444444444',
          admissionSeason: '2027-FALL',
          pricingTier: 'T2',
          unitPrice: 7_200n,
          discount: 0n,
          effectiveCash: 7_200n,
          refunded: 0n,
          itemStatus: 'ACTIVE',
          scenarioAChoicePending: false,
          refundState: 'NONE',
        },
      ],
    });
    const names = new Map([
      ['u1:bsc', { programName: 'BSc Computing', universityName: 'Uni One', sourceUrl: 'https://x.example' }],
    ]);
    const link = {
      orderId: o.id,
      status: 'ACTIVE' as const,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      expiresAt: new Date('2026-12-03T00:00:00Z'),
    };
    const live = orderRead(o, { names, link, failedConfirms: 0, now: new Date('2026-12-02T00:00:00Z') });
    expect(live.items[0]).toMatchObject({ program_name: 'BSc Computing', university_name: 'Uni One' });
    expect(live.parent_link).toEqual({
      state: 'ACTIVE',
      created_at: '2026-12-01T00:00:00.000Z',
      expires_at: '2026-12-03T00:00:00.000Z',
    });
    expect(JSON.stringify(live)).not.toMatch(/token|share_url/);
    const late = orderRead(o, { names, link, failedConfirms: 0, now: new Date('2026-12-04T00:00:00Z') });
    expect(late.parent_link?.state).toBe('EXPIRED');
    // control: a self-pay order never reports a link, and an unnamed programme is an empty string, not a crash
    const self = orderRead(baseOrder({ items: o.items }), {
      names: new Map(),
      link,
      failedConfirms: 0,
      now: new Date(),
    });
    expect(self.parent_link).toBeNull();
    expect(self.items[0]?.program_name).toBe('');
  });
});
