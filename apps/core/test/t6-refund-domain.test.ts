import { describe, expect, it } from 'vitest';
import { parseRefundArgs, RefundUsageError } from '../src/cli/refund-args.js';
import {
  canApprove,
  paymentIntegrityAmount,
  refundApprovePayload,
  refundApprovePayloadSha256,
  requestGroupKey,
} from '../src/modules/commerce/domain/refund-approval.js';

/** [T6-M-A3][FO-T6-1][TC-21 B-4] pure rules of the refund-approval gate. */
describe('[T6-M-A3] canApprove mirrors the SQL authority', () => {
  const f = (over: Partial<Parameters<typeof canApprove>[0]>) =>
    canApprove({
      role: 'FINANCE_ANALYST',
      capCents: 10_000n,
      amountCents: 5_000n,
      hasFullRefundLeg: false,
      ...over,
    });
  it('SUPER_ADMIN always; others only under their cap with no FULL_REFUND leg and a known amount', () => {
    expect(f({ role: 'SUPER_ADMIN', capCents: null, amountCents: null, hasFullRefundLeg: true })).toBe(true);
    expect(f({})).toBe(true);
    expect(f({ amountCents: 10_000n })).toBe(true);
  });
  it('failing controls: over the cap, a NULL cap (fail-closed), an unknown amount and any FULL_REFUND leg all refuse a non-SUPER_ADMIN', () => {
    expect(f({ amountCents: 10_001n })).toBe(false);
    expect(f({ capCents: null })).toBe(false);
    expect(f({ amountCents: null })).toBe(false);
    expect(f({ hasFullRefundLeg: true })).toBe(false);
    expect(f({ role: 'OPS_MANAGER', capCents: 10n ** 12n, hasFullRefundLeg: true })).toBe(false);
  });
});

describe('[T6-M-A3] the step-up payload (JCS) and the PAYMENT_INTEGRITY amount', () => {
  it('canonical key order and a null amount; the hash is the sha256 of exactly that text', () => {
    const p = { requestId: '0190a3f4-0000-7000-8000-000000000001', groupKey: 'pi:pi_x', amountCents: null };
    expect(refundApprovePayload(p)).toBe(
      '{"amount_eur_cents":null,"group_key":"pi:pi_x","request_id":"0190a3f4-0000-7000-8000-000000000001"}',
    );
    expect(refundApprovePayloadSha256(p)).toMatch(/^[0-9a-f]{64}$/);
    expect(refundApprovePayloadSha256({ ...p, amountCents: 1n })).not.toBe(refundApprovePayloadSha256(p));
  });
  it('the vendor amount wins, then the order gross when the order owns the intent, else unknown; zero is never an amount', () => {
    expect(paymentIntegrityAmount({ factsAmountCents: 7n, orderGrossCents: 9n, orderOwnsIntent: true })).toBe(
      7n,
    );
    expect(
      paymentIntegrityAmount({ factsAmountCents: undefined, orderGrossCents: 9n, orderOwnsIntent: true }),
    ).toBe(9n);
    expect(
      paymentIntegrityAmount({ factsAmountCents: undefined, orderGrossCents: 9n, orderOwnsIntent: false }),
    ).toBeNull();
    expect(
      paymentIntegrityAmount({ factsAmountCents: 0n, orderGrossCents: 9n, orderOwnsIntent: true }),
    ).toBeNull();
  });
  it('group keys', () => {
    expect(requestGroupKey.item('i')).toBe('item:i');
    expect(requestGroupKey.paymentIntent('pi_1')).toBe('pi:pi_1');
    expect(requestGroupKey.ops('r')).toBe('ops:r');
  });
});

describe('[T6-M-A3] ops:refund command line', () => {
  const id = '0190a3f4-0000-7000-8000-000000000001';
  it('list and approve parse; everything else is a usage error that never echoes input', () => {
    expect(parseRefundArgs(['list'])).toEqual({ action: 'LIST' });
    expect(parseRefundArgs(['approve', id, '--operator', 'finance.anna', '--ticket', 'OPS-12'])).toEqual({
      action: 'APPROVE',
      requestId: id,
      operator: 'finance.anna',
      ticketRef: 'OPS-12',
    });
  });
  it.each([
    [[]],
    [['approve', id]],
    [['approve', id, '--operator', 'finance.anna']],
    [['approve', 'not-a-uuid', '--operator', 'finance.anna', '--ticket', 'OPS-1']],
    [['approve', id, '--operator', 'Finance Anna', '--ticket', 'OPS-1']],
    [['approve', id, '--operator', 'finance.anna', '--ticket', 'T-1']],
    [['deny', id, '--operator', 'finance.anna', '--ticket', 'OPS-1']],
    [['approve', id, 'extra', '--operator', 'finance.anna', '--ticket', 'OPS-1']],
  ])('refuses %j (approve-only: there is no deny)', (argv) => {
    expect(() => parseRefundArgs(argv)).toThrow(RefundUsageError);
  });
});
