import { describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ORIGIN } from '../src/modules/commerce/domain/campaign-hold.js';
import { refusalBeforeClose } from '../src/modules/commerce/app/checkout-guards.js';
import type {
  Buyer,
  OpenOrderScope,
  OpenOrderState,
  PricingOutcome,
  QuoteRow,
} from '../src/modules/commerce/app/ports.js';
import { paymentPendingRetimeMs } from '../src/modules/commerce/settlement/handlers.js';

/** [T8-P12][ADR-S-T8-11][H-6] The guard before a close that cannot be rolled back. The same precedence of the order transaction: `t8-p12-refused-create.it.ts`. */
const buyer = { applicantId: 'a1' } as Buyer;
const quote = { inputs: { kind: 'CART' }, pricedSha256: 'quoted' } as QuoteRow;
const CART: OpenOrderScope = { kind: 'CART' };
const SWAP: OpenOrderScope = { kind: 'SWAP_DELTA', applicationId: 'app1' };
const open = (id: string, hasIntent: boolean): OpenOrderState => ({ id, hasIntent, paying: false });
const cart = (sha: string, campaign: boolean): PricingOutcome =>
  ({
    ok: true,
    cart: { pricedSha256: sha, priced: { campaign: campaign ? { id: 'c', pct: 30 } : null } },
  }) as unknown as PricingOutcome;
const failed: PricingOutcome = { ok: false, failure: { kind: 'EMPTY_CART' } };

const run = async (o: {
  readonly scope?: OpenOrderScope;
  readonly open?: readonly OpenOrderState[];
  readonly priced: PricingOutcome;
  readonly humanVerified?: boolean;
}) => {
  const price = vi.fn(() => Promise.resolve(o.priced));
  const refusal = await refusalBeforeClose(
    { openOrders: () => Promise.resolve([...(o.open ?? [open('o1', true)])]), price },
    {
      buyer,
      quote,
      scope: o.scope ?? CART,
      origin: UNKNOWN_ORIGIN,
      humanVerified: o.humanVerified ?? false,
    },
  );
  return { kind: refusal?.kind, price };
};

describe('[T8-P12] refusalBeforeClose', () => {
  it('refuses in the order of the order transaction: PRICING_FAILED, PRICE_CHANGED, HUMAN_CHECK_REQUIRED', async () => {
    expect((await run({ priced: failed })).kind).toBe('PRICING_FAILED');
    expect((await run({ priced: cart('other', true) })).kind).toBe('PRICE_CHANGED');
    expect((await run({ priced: cart('quoted', true) })).kind).toBe('HUMAN_CHECK_REQUIRED');
    expect((await run({ priced: cart('quoted', true), humanVerified: true })).kind).toBeUndefined();
    expect((await run({ priced: cart('quoted', false) })).kind).toBeUndefined();
  });

  it('prices with every replaced order set aside, and only when a close could not be rolled back', async () => {
    const mixed = await run({ open: [open('o1', false), open('o2', true)], priced: failed });
    expect(mixed.price).toHaveBeenCalledWith(buyer, quote.inputs, ['o1', 'o2'], UNKNOWN_ORIGIN);
    for (const harmless of [[], [open('o1', false)]]) {
      const r = await run({ open: harmless, priced: failed });
      expect(r.kind).toBeUndefined();
      expect(r.price).not.toHaveBeenCalled();
    }
    expect((await run({ scope: SWAP, open: [open('o1', false)], priced: failed })).kind).toBe(
      'PRICING_FAILED',
    );
    expect((await run({ scope: SWAP, open: [], priced: failed })).price).not.toHaveBeenCalled();
  });
});

describe('[T8-P12][R4-M1] a close waiting for the paid commit', () => {
  it('looks again every 5 s while it is younger than 2 minutes, then every 60 s', () => {
    expect([0, 119_999, 120_000, 86_400_000].map(paymentPendingRetimeMs)).toEqual([
      5_000, 5_000, 60_000, 60_000,
    ]);
  });
});
