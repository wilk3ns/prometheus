import { describe, expect, it } from 'vitest';
import { refundStateOf, type RefundLegFacts } from '../src/modules/commerce/domain/refund-state.js';

const leg = (
  status: string,
  opsResolution: string | null = null,
  kind = 'PARTIAL_REFUND',
): RefundLegFacts => ({
  kind,
  status,
  opsResolution,
});

/**
 * [T6-M-A3b][MA3A-C1 ruling 5][TC-20 2.9] `refund_state` of an order item: one unit test per branch of the ruling, the precedence between the
 * branches, and a failing control for each (the rule written the wrong way round).
 */
describe('[T6-M-A3b][ruling 5] refundStateOf', () => {
  it('NONE: no refund leg at all, and legs of other kinds do not count (control: the same status on a refund kind does)', () => {
    expect(refundStateOf([])).toBe('NONE');
    expect(
      refundStateOf([leg('AWAITING_APPROVAL', null, 'SEND_RECEIPT'), leg('PENDING', null, 'DISPUTE')]),
    ).toBe('NONE');
    expect(refundStateOf([leg('AWAITING_APPROVAL', null, 'FULL_REFUND')])).toBe('AWAITING_APPROVAL');
  });

  it('AWAITING_APPROVAL: any leg still waiting, even next to a succeeded one', () => {
    expect(refundStateOf([leg('AWAITING_APPROVAL')])).toBe('AWAITING_APPROVAL');
    expect(refundStateOf([leg('SUCCEEDED'), leg('AWAITING_APPROVAL')])).toBe('AWAITING_APPROVAL');
  });

  it('ACTION_NEEDED: a manual payout ops has not settled (resolution NULL or CLAIM_IN_PROGRESS); control: a settled one is not', () => {
    expect(refundStateOf([leg('MANUAL_PAYOUT_REQUIRED')])).toBe('ACTION_NEEDED');
    expect(refundStateOf([leg('MANUAL_PAYOUT_REQUIRED', 'CLAIM_IN_PROGRESS')])).toBe('ACTION_NEEDED');
    expect(refundStateOf([leg('MANUAL_PAYOUT_REQUIRED', 'PAID_MANUALLY')])).toBe('REFUNDED');
    expect(refundStateOf([leg('MANUAL_PAYOUT_REQUIRED', 'SETTLED_VIA_CHARGEBACK')])).toBe('REFUNDED');
  });

  it('IN_PROGRESS: a PENDING or VENDOR_PENDING leg', () => {
    expect(refundStateOf([leg('PENDING')])).toBe('IN_PROGRESS');
    expect(refundStateOf([leg('SUCCEEDED'), leg('VENDOR_PENDING')])).toBe('IN_PROGRESS');
  });

  it('REFUNDED: every leg succeeded (or settled by ops)', () => {
    expect(refundStateOf([leg('SUCCEEDED')])).toBe('REFUNDED');
    expect(refundStateOf([leg('SUCCEEDED'), leg('MANUAL_PAYOUT_REQUIRED', 'PAID_MANUALLY')])).toBe(
      'REFUNDED',
    );
  });

  it('precedence: AWAITING_APPROVAL > ACTION_NEEDED > IN_PROGRESS (the order of the ruling)', () => {
    expect(refundStateOf([leg('MANUAL_PAYOUT_REQUIRED'), leg('AWAITING_APPROVAL')])).toBe(
      'AWAITING_APPROVAL',
    );
    expect(refundStateOf([leg('PENDING'), leg('MANUAL_PAYOUT_REQUIRED')])).toBe('ACTION_NEEDED');
    expect(refundStateOf([leg('PENDING'), leg('SUCCEEDED')])).toBe('IN_PROGRESS');
  });
});
