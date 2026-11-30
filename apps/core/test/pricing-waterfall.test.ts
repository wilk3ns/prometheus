import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AzVatRegime, PricingCatalog, PricingTier } from '@prometheus/contracts';
import {
  DEFAULT_MARGIN_ASSUMPTIONS,
  contributionMarginBps,
  largestRemainderSplit,
  priceCart,
  pricedSha256,
  type CreditHeadInput,
  type PriceTable,
  type WaterfallInput,
} from '../src/modules/commerce/index.js';

/**
 * [T4-G3] Waterfall & worst-case floor margin property suite (ENG-T4 §3, §6 Gate 3). >= 1,000 generated carts per
 * property across catalog x 1..8 items x promo code x SWAP / PROMO credits x AZ VAT regime.
 */
const PRICES: Readonly<Record<PricingCatalog, PriceTable>> = {
  BETA_PRE_VAT: { T1: 4500n, T2: 6500n, T3: 8500n },
  OPTION_C_VAT_INCLUSIVE: { T1: 4900n, T2: 7200n, T3: 9500n },
};
const ME = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';
const RUNS = 1_500;

const tierArb = fc.constantFrom<PricingTier>('T1', 'T2', 'T3');
const creditArb = fc.record({
  id: fc.uuid(),
  type: fc.constantFrom('SWAP_CREDIT' as const, 'PROMO_CREDIT' as const),
  amount: fc.bigInt({ min: 1n, max: 15_000n }),
  expiresAtMs: fc.integer({ min: 1_800_000_000_000, max: 1_900_000_000_000 }),
});

const inputArb = fc
  .record({
    catalog: fc.constantFrom<PricingCatalog>('BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE'),
    tiers: fc.array(tierArb, { minLength: 1, maxLength: 8 }),
    isAddOn: fc.boolean(),
    foundingBetaEnabled: fc.boolean(),
    paidBetaOrdersCount: fc.integer({ min: 0, max: 80 }),
    promo: fc.option(
      fc.record({
        kind: fc.constantFrom('PEER_REFERRAL' as const, 'IELTS_PARTNER' as const, 'AMBASSADOR' as const),
        active: fc.boolean(),
        mine: fc.boolean(),
      }),
      { nil: undefined },
    ),
    credits: fc.array(creditArb, { maxLength: 6 }),
    regime: fc.constantFrom<AzVatRegime>('PRE_STS_BETA', 'POST_STS_INCLUSIVE'),
    jurisdiction: fc.constantFrom('AZ', 'AZ', 'AZ', 'TM', 'KZ'),
  })
  .map((g): WaterfallInput => ({
    catalog: g.catalog,
    prices: PRICES[g.catalog],
    lines: g.tiers.map((tier, i) => ({ programId: `p${i}`, admissionSeason: '2027-FALL', tier })),
    applicantId: ME,
    isAddOn: g.isAddOn,
    foundingBetaEnabled: g.foundingBetaEnabled,
    paidBetaOrdersCount: g.paidBetaOrdersCount,
    promo:
      g.promo === undefined
        ? undefined
        : {
            code: 'CODE-1',
            kind: g.promo.kind,
            active: g.promo.active,
            ownerApplicantId: g.promo.kind === 'PEER_REFERRAL' ? (g.promo.mine ? ME : OTHER) : null,
          },
    promoUnknown: false,
    credits: g.credits,
    tax: { jurisdiction: g.jurisdiction, azVatRegime: g.regime, registrations: { KZ: { rateBps: 1200n } } },
  }));

const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);

describe('[T4-G3] pricing waterfall: non-stacking, conservation, VAT and Stripe minimum (fast-check)', () => {
  it('Founding Beta 30% never stacks with 10%/15% bundles or the -20 EUR code', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const r = priceCart(input);
        if (!r.ok || !r.priced.foundingBetaApplied) return;
        const p = r.priced;
        expect(p.catalog).toBe('BETA_PRE_VAT');
        expect(p.isAddOn).toBe(false);
        expect(p.tier1Kind).toBe('FOUNDING_BETA');
        expect(p.totals.promoDiscount).toBe(0n);
        expect(p.promoCode).toBeNull();
        for (const l of p.lines) expect(l.tier1Discount).toBe((l.unitPrice * 30n + 50n) / 100n);
      }),
      { numRuns: RUNS },
    );
  });

  it('at most ONE code (-2000 cents) ever applies, never on < 2 items, < 115 EUR, add-ons or self-referral', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const r = priceCart(input);
        if (!r.ok) return;
        const p = r.priced;
        expect([0n, 2000n]).toContain(p.totals.promoDiscount);
        expect(sum(p.lines.map((l) => l.promoDiscount))).toBe(p.totals.promoDiscount);
        if (p.totals.promoDiscount > 0n) {
          expect(p.lines.length).toBeGreaterThanOrEqual(2);
          expect(p.totals.listSubtotal).toBeGreaterThanOrEqual(11_500n);
          expect(p.isAddOn).toBe(false);
          expect(p.foundingBetaApplied).toBe(false);
          expect(input.promo?.active).toBe(true);
          expect(input.promo?.ownerApplicantId).not.toBe(ME);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('PROMO_CREDIT never applies on initial orders and never exceeds min(50% cash, cheapest line)', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const r = priceCart(input);
        if (!r.ok) return;
        const t = r.priced.totals;
        if (!r.priced.isAddOn) expect(t.promoCreditUsed).toBe(0n);
        const cheapest = r.priced.lines.reduce(
          (m, l) => (l.effectiveCash < m ? l.effectiveCash : m),
          t.cashBeforeCredits,
        );
        expect(t.promoCreditUsed * 2n).toBeLessThanOrEqual(t.cashBeforeCredits);
        expect(t.promoCreditUsed).toBeLessThanOrEqual(cheapest);
        expect(t.swapCreditUsed).toBeLessThanOrEqual(t.cashBeforeCredits);
      }),
      { numRuns: RUNS },
    );
  });

  it('gross = vat + net, Σ line effective cash = cash before credits, gross is 0 or >= 50 cents, 0 credit drift', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const r = priceCart(input);
        if (!r.ok) return;
        const { totals: t, lines, allocations } = r.priced;
        expect(t.gross).toBe(t.vat + t.net);
        expect(sum(lines.map((l) => l.effectiveCash))).toBe(t.cashBeforeCredits);
        expect(t.listSubtotal - t.tier1Discount - t.promoDiscount).toBe(t.cashBeforeCredits);
        expect(t.gross === 0n || t.gross >= 50n).toBe(true);
        expect(t.gross).toBe(t.cashBeforeCredits - t.swapCreditUsed - t.promoCreditUsed);
        // 0 credit drift: allocations equal the used totals, never exceed a head, never negative
        const byType = (ty: string) => sum(allocations.filter((a) => a.type === ty).map((a) => a.amount));
        expect(byType('SWAP_CREDIT')).toBe(t.swapCreditUsed);
        expect(byType('PROMO_CREDIT')).toBe(t.promoCreditUsed);
        for (const a of allocations) {
          const head = input.credits.find((c) => c.id === a.headId) as CreditHeadInput;
          expect(a.amount > 0n && a.amount <= head.amount && a.type === head.type).toBe(true);
        }
        for (const l of lines) expect(l.effectiveCash).toBeGreaterThan(0n);
      }),
      { numRuns: RUNS },
    );
  });

  it('VAT: AZ PRE_STS 0, AZ POST_STS = (gross*18+59)/118, KZ only with a registration', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const r = priceCart(input);
        if (input.tax.jurisdiction === 'AZ' && r.ok) {
          const t = r.priced.totals;
          if (input.tax.azVatRegime === 'PRE_STS_BETA') {
            expect(t.vat).toBe(0n);
            expect(t.vatBlockState).toBe('BETA_BANK_WITHHOLDING_NOTICE');
          } else {
            expect(t.vat).toBe((t.gross * 18n + 59n) / 118n);
            expect(t.vatBlockState).toBe('VAT_18_INCLUDED_BADGE');
          }
        }
        const unregistered = priceCart({
          ...input,
          tax: { ...input.tax, jurisdiction: 'UZ', registrations: {} },
        });
        if (unregistered.ok) expect.unreachable('UZ without a VAT registration must be refused');
        else expect(['VAT_REGISTRATION_PENDING', 'MIN_CART_2_APPS_115_EUR']).toContain(unregistered.error);
      }),
      { numRuns: RUNS },
    );
  });

  it('the priced hash is deterministic and ignores which equal-total credit heads fund the order', () => {
    fc.assert(
      fc.property(inputArb, (input) => {
        const a = priceCart(input);
        const again = priceCart(input);
        const b = priceCart({ ...input, credits: [...input.credits].reverse() });
        if (!a.ok || !again.ok || !b.ok) return;
        expect(pricedSha256(again.priced)).toBe(pricedSha256(a.priced));
        const ta = a.priced.totals;
        const tb = b.priced.totals;
        if (ta.swapCreditUsed === tb.swapCreditUsed && ta.promoCreditUsed === tb.promoCreditUsed) {
          expect(pricedSha256(b.priced)).toBe(pricedSha256(a.priced));
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('largest-remainder split conserves the amount exactly', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 100_000n }),
        fc.array(fc.bigInt({ min: 1n, max: 50_000n }), { minLength: 1, maxLength: 8 }),
        (amount, weights) => {
          const shares = largestRemainderSplit(amount, weights);
          expect(sum(shares)).toBe(amount);
          const total = sum(weights);
          shares.forEach((s, i) => {
            const exact = (amount * (weights[i] ?? 0n)) / total;
            expect(s === exact || s === exact + 1n).toBe(true);
          });
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('[T4-G3] worst-case OPTION_C floor margin >= 49% (post-VAT, card fee, max 35 EUR bounty)', () => {
  it('the 121 EUR micro-cart (49 + 72 - 20 = 101 EUR gross, AZ 18% inclusive) stays >= 49%', () => {
    const r = priceCart({
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      prices: PRICES.OPTION_C_VAT_INCLUSIVE,
      lines: [
        { programId: 'a', admissionSeason: '2027-FALL', tier: 'T1' },
        { programId: 'b', admissionSeason: '2027-FALL', tier: 'T2' },
      ],
      applicantId: ME,
      isAddOn: false,
      foundingBetaEnabled: false,
      paidBetaOrdersCount: 0,
      promo: { code: 'IELTS-1', kind: 'IELTS_PARTNER', active: true, ownerApplicantId: null },
      promoUnknown: false,
      credits: [],
      tax: { jurisdiction: 'AZ', azVatRegime: 'POST_STS_INCLUSIVE', registrations: {} },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.priced.totals.gross).toBe(10_100n);
    expect(r.priced.totals.vat).toBe(1_541n);
    const margin = contributionMarginBps(r.priced.totals, true, DEFAULT_MARGIN_ASSUMPTIONS);
    expect(margin).not.toBeNull();
    expect(Number(margin)).toBeGreaterThanOrEqual(4_900);
  });

  it('every generated cash OPTION_C cart (no credits, worst-case bounty) stays >= 49%', () => {
    fc.assert(
      fc.property(inputArb, fc.boolean(), (input, postSts) => {
        const r = priceCart({
          ...input,
          catalog: 'OPTION_C_VAT_INCLUSIVE',
          prices: PRICES.OPTION_C_VAT_INCLUSIVE,
          credits: [],
          tax: {
            jurisdiction: 'AZ',
            azVatRegime: postSts ? 'POST_STS_INCLUSIVE' : 'PRE_STS_BETA',
            registrations: {},
          },
        });
        if (!r.ok) return;
        const margin = contributionMarginBps(r.priced.totals, r.priced.promoCode !== null);
        expect(margin).not.toBeNull();
        expect(Number(margin)).toBeGreaterThanOrEqual(4_900);
      }),
      { numRuns: RUNS },
    );
  });
});
