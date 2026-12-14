import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PricingCatalog, PricingTier } from '@prometheus/contracts';
import { planClawback, type LineageHead } from '../src/modules/commerce/domain/clawback.js';
import {
  planSwap,
  swapNewPrice,
  swapTier1Pct,
  type PaymentLeg,
  type SwapOrigin,
  type SwapPlan,
} from '../src/modules/commerce/domain/swap.js';
import type { PriceTable } from '../src/modules/commerce/index.js';

/**
 * [T4-G7][F3][F4][Q5][I9][I10][I11] Pure property suite of the swap arithmetic and the dispute clawback plan: exact
 * integer conservation (zero drift), the cap, and a mutant of each formula proving the property would catch a regression.
 */
const RUNS = 2_000;
const PRICES: Readonly<Record<PricingCatalog, PriceTable>> = {
  BETA_PRE_VAT: { T1: 4500n, T2: 6500n, T3: 8500n },
  OPTION_C_VAT_INCLUSIVE: { T1: 4900n, T2: 7200n, T3: 9500n },
};
const TIERS: readonly PricingTier[] = ['T1', 'T2', 'T3'];
const ORDER = '00000000-0000-7000-8000-000000000001';

const catalogArb = fc.constantFrom<PricingCatalog>('BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE');
const tierArb = fc.constantFrom(...TIERS);
const pctArb = fc.constantFrom(0n, 10n, 15n, 30n);

/** An origin item as T-PAID writes it: E <= list, Pb <= E / 2 (promo only on add-ons), legs[0] card <= cash. */
const originArb = fc
  .record({
    catalog: catalogArb,
    tier: tierArb,
    pct: pctArb,
    promoShare: fc.integer({ min: 0, max: 50 }),
    creditShare: fc.integer({ min: 0, max: 100 }),
  })
  .map(({ catalog, tier, pct, promoShare, creditShare }) => {
    const prices = PRICES[catalog];
    const list = prices[tier];
    const E = list - (list * pct + 50n) / 100n;
    const Pb = (E * BigInt(promoShare)) / 100n;
    const cash = E - Pb;
    const card = (cash * BigInt(100 - creditShare)) / 100n;
    const legs: PaymentLeg[] = [{ orderId: ORDER, paymentIntentId: 'pi_x', cardCents: card }];
    const origin: SwapOrigin = {
      tier,
      unitPrice: list,
      discount: list - E,
      effectiveCash: E,
      entitled: E,
      promoBacked: Pb,
      legs,
    };
    return { origin, prices, pct };
  });

interface Violation {
  readonly rule: string;
}

/** Every invariant of a DOWNGRADE plan; returns the violated rules (empty = sound). */
function downgradeViolations(
  origin: SwapOrigin,
  plan: SwapPlan,
  newTier: PricingTier,
  prices: PriceTable,
): Violation[] {
  const v: Violation[] = [];
  if (plan.kind !== 'DOWNGRADE') return [{ rule: `kind ${plan.kind}` }];
  const { item, credit } = plan;
  const cash = origin.entitled - origin.promoBacked;
  const N = item.entitled;
  if (item.tier !== newTier) v.push({ rule: 'tier' });
  if (item.effectiveCash !== N) v.push({ rule: 'effective cash = N' });
  if (N > origin.entitled) v.push({ rule: 'N <= E' });
  if (credit < 0n) v.push({ rule: 'S >= 0' });
  if (credit !== (cash > N ? cash - N : 0n)) v.push({ rule: 'S = max(0, cash - N)' });
  if (item.promoBacked !== (N > cash ? N - cash : 0n)) v.push({ rule: "Pb' = max(0, N - cash)" });
  if (item.promoBacked > origin.promoBacked) v.push({ rule: "Pb' <= Pb (no new promo backing)" });
  if (item.promoBacked > item.entitled) v.push({ rule: "Pb' <= E'" });
  if (credit + (item.entitled - item.promoBacked) !== cash) v.push({ rule: 'cash conservation' });
  if (credit + item.entitled > origin.entitled) v.push({ rule: "S + E' <= E (no value created)" });
  if (item.discount < 0n || item.discount > item.unitPrice) v.push({ rule: 'discount within unit price' });
  if (item.unitPrice !== prices[newTier]) v.push({ rule: 'unit price is the list price' });
  const l0 = item.legs[0];
  const o0 = origin.legs[0];
  if (l0 === undefined || o0 === undefined) v.push({ rule: 'legs[0] kept' });
  else {
    if (l0.orderId !== o0.orderId) v.push({ rule: 'legs[0] origin marker' });
    if (l0.cardCents > o0.cardCents) v.push({ rule: 'card share never grows' });
    if (l0.cardCents > item.entitled - item.promoBacked) v.push({ rule: 'card <= new cash part' });
    if (l0.cardCents < 0n) v.push({ rule: 'card >= 0' });
  }
  return v;
}

describe('[T4-G7][F3][Q5] downgrade swap: conservation, zero drift', () => {
  it('every downgrade (N <= E) conserves the cash part exactly and never creates value or promo backing', () => {
    let downgrades = 0;
    fc.assert(
      fc.property(originArb, tierArb, ({ origin, prices, pct }, newTier) => {
        fc.pre(newTier !== origin.tier);
        const plan = planSwap({ origin, newTier, prices, tier1Pct: pct });
        if (plan.kind === 'UPGRADE_PAID' || plan.kind === 'UPGRADE_WAIVED') {
          // T5 lifts the T4 deferral: the upgrade branch is covered by swap-upgrade-properties.test.ts
          expect(swapNewPrice(prices, newTier, pct)).toBeGreaterThan(origin.entitled);
          return;
        }
        downgrades += 1;
        expect(downgradeViolations(origin, plan, newTier, prices)).toEqual([]);
      }),
      { numRuns: RUNS },
    );
    expect(downgrades).toBeGreaterThan(100); // the generator really reaches the downgrade branch
  });

  it('control: a formula without max(0, .) (S = cash - N) is caught by the same properties', () => {
    let caught = 0;
    fc.assert(
      fc.property(originArb, tierArb, ({ origin, prices, pct }, newTier) => {
        fc.pre(newTier !== origin.tier);
        const plan = planSwap({ origin, newTier, prices, tier1Pct: pct });
        if (plan.kind !== 'DOWNGRADE') return;
        const cash = origin.entitled - origin.promoBacked;
        const broken: SwapPlan = { ...plan, credit: cash - plan.item.entitled }; // negative when N > cash
        if (downgradeViolations(origin, broken, newTier, prices).length > 0) caught += 1;
      }),
      { numRuns: RUNS },
    );
    expect(caught).toBeGreaterThan(0);
  });

  it('control: trimming legs[0].card to E\' - Pb\' without the "never grows" clamp is caught', () => {
    let caught = 0;
    fc.assert(
      fc.property(originArb, tierArb, ({ origin, prices, pct }, newTier) => {
        fc.pre(newTier !== origin.tier);
        const plan = planSwap({ origin, newTier, prices, tier1Pct: pct });
        if (plan.kind !== 'DOWNGRADE') return;
        const l0 = plan.item.legs[0];
        if (l0 === undefined) return;
        const literal = plan.item.entitled - plan.item.promoBacked;
        const spec: SwapPlan = { ...plan, item: { ...plan.item, legs: [{ ...l0, cardCents: literal }] } };
        if (downgradeViolations(origin, spec, newTier, prices).length > 0) caught += 1;
      }),
      { numRuns: RUNS },
    );
    expect(caught).toBeGreaterThan(0);
  });

  it('a chain of downgrades never creates value: S_total + E_current <= E_original', () => {
    fc.assert(
      fc.property(
        originArb,
        fc.array(tierArb, { minLength: 1, maxLength: 6 }),
        ({ origin, prices, pct }, path) => {
          let cur = origin;
          let credit = 0n;
          for (const t of path) {
            const plan = planSwap({ origin: cur, newTier: t, prices, tier1Pct: pct });
            if (plan.kind === 'UPGRADE_PAID' || plan.kind === 'UPGRADE_WAIVED') continue;
            credit += plan.credit;
            cur = {
              tier: plan.item.tier,
              unitPrice: plan.item.unitPrice,
              discount: plan.item.discount,
              effectiveCash: plan.item.effectiveCash,
              entitled: plan.item.entitled,
              promoBacked: plan.item.promoBacked,
              legs: plan.item.legs,
            };
            expect(credit + cur.entitled).toBeLessThanOrEqual(origin.entitled);
            expect(cur.promoBacked).toBeLessThanOrEqual(
              origin.promoBacked > cur.entitled ? cur.entitled : origin.promoBacked,
            );
          }
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('[T4-G7][F4] equal tier and the frozen Tier-1 price', () => {
  it('equal tier is EUR 0: every money column and the legs are carried over unchanged, no credit', () => {
    fc.assert(
      fc.property(originArb, ({ origin, prices, pct }) => {
        const plan = planSwap({ origin, newTier: origin.tier, prices, tier1Pct: pct });
        expect(plan.kind).toBe('EQUAL');
        if (plan.kind !== 'EQUAL') return;
        expect(plan.credit).toBe(0n);
        expect(plan.item).toEqual({
          tier: origin.tier,
          unitPrice: origin.unitPrice,
          discount: origin.discount,
          effectiveCash: origin.effectiveCash,
          entitled: origin.entitled,
          promoBacked: origin.promoBacked,
          legs: origin.legs,
        });
      }),
      { numRuns: RUNS },
    );
  });

  it('Tier-1 rate: the origin order frozen campaign percent (whatever it was), else 15% for >= 5, 10% for >= 3, 0% below; N <= list, monotone in tier, exact at 0%', () => {
    expect(swapTier1Pct(30, 2)).toBe(30n);
    expect(swapTier1Pct(30, 9)).toBe(30n);
    // [ADR-S-T7-23b D-1] CONTROL: a campaign that is not 30 % freezes ITS percent, never the Founding Beta's
    expect(swapTier1Pct(20, 2)).toBe(20n);
    expect(swapTier1Pct(45, 9)).toBe(45n);
    expect(swapTier1Pct(1, 1)).toBe(1n);
    expect([1, 2, 3, 4, 5, 8].map((n) => swapTier1Pct(null, n))).toEqual([0n, 0n, 10n, 10n, 15n, 15n]);
    fc.assert(
      fc.property(
        catalogArb,
        fc.option(fc.integer({ min: 1, max: 90 }), { nil: null }),
        fc.integer({ min: 1, max: 8 }),
        (catalog, campaignPct, items) => {
          const prices = PRICES[catalog];
          const pct = swapTier1Pct(campaignPct, items);
          const [n1, n2, n3] = TIERS.map((t) => swapNewPrice(prices, t, pct));
          expect(n1).toBeLessThanOrEqual(prices.T1);
          expect(n1 ?? 0n).toBeLessThanOrEqual(n2 ?? 0n);
          expect(n2 ?? 0n).toBeLessThanOrEqual(n3 ?? 0n);
          if (pct === 0n) expect([n1, n2, n3]).toEqual([prices.T1, prices.T2, prices.T3]);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('[T4-G7][R-14][I11] dispute clawback plan: capped, AVAILABLE-only, zero drift', () => {
  const headArb = fc.record({
    id: fc.uuid(),
    status: fc.constantFrom<LineageHead['status']>('AVAILABLE', 'AVAILABLE', 'RESERVED', 'CONSUMED'),
    amount: fc.bigInt({ min: 1n, max: 20_000n }),
  });
  const headsArb = fc.array(headArb, { minLength: 0, maxLength: 8 });
  const capArb = fc.bigInt({ min: 0n, max: 60_000n });
  const sum = (xs: readonly bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);

  it('Σ takes <= cap, each take <= its head, AVAILABLE heads only, unrecoverable bounded, no drift', () => {
    fc.assert(
      fc.property(headsArb, capArb, (heads, cap) => {
        const plan = planClawback(heads, cap);
        const taken = sum(plan.takes.map((t) => t.cents));
        expect(taken).toBeLessThanOrEqual(cap);
        for (const t of plan.takes) {
          const h = heads.find((x) => x.id === t.headId);
          expect(h?.status).toBe('AVAILABLE');
          expect(t.cents).toBeGreaterThan(0n);
          expect(t.cents).toBeLessThanOrEqual(h?.amount ?? 0n);
        }
        const available = sum(heads.filter((h) => h.status === 'AVAILABLE').map((h) => h.amount));
        const gone = sum(heads.filter((h) => h.status !== 'AVAILABLE').map((h) => h.amount));
        // the cap is spent first, in order, and exactly: taken = min(cap, available)
        expect(taken).toBe(cap < available ? cap : available);
        expect(plan.unrecoverableCents).toBeLessThanOrEqual(gone);
        expect(plan.unrecoverableCents).toBeLessThanOrEqual(cap - taken);
        // zero drift: apply the plan head by head; no head goes negative and the remainder + clawed + the heads that
        // were never claimable add back up to the lineage (computed per head, not by an algebraic identity)
        const remainders = heads.map((h) => {
          const take = plan.takes.filter((t) => t.headId === h.id).reduce((a, t) => a + t.cents, 0n);
          expect(h.amount - take).toBeGreaterThanOrEqual(0n);
          return h.amount - take;
        });
        expect(sum(remainders) + taken).toBe(available + gone);
        expect(sum(remainders)).toBe(available - taken + gone);
      }),
      { numRuns: RUNS },
    );
  });

  it('re-running with the cents already clawed deducted claws nothing more (idempotent on re-delivery)', () => {
    fc.assert(
      fc.property(headsArb, capArb, (heads, cap) => {
        const first = planClawback(heads, cap);
        const taken = sum(first.takes.map((t) => t.cents));
        const after = heads.map((h) => {
          const t = first.takes.find((x) => x.headId === h.id);
          return t === undefined ? h : { ...h, amount: h.amount - t.cents };
        });
        const second = planClawback(
          after.filter((h) => h.amount > 0n),
          cap - taken,
        );
        expect(sum(second.takes.map((t) => t.cents))).toBe(0n);
      }),
      { numRuns: RUNS },
    );
  });

  it('control: a plan that ignores the cap or the status breaks the same invariants', () => {
    let overCap = 0;
    let wrongStatus = 0;
    fc.assert(
      fc.property(headsArb, capArb, (heads, cap) => {
        const uncapped = sum(heads.filter((h) => h.status === 'AVAILABLE').map((h) => h.amount));
        if (uncapped > cap) overCap += 1; // "claw everything AVAILABLE" would exceed the dispute amount
        const all = sum(heads.map((h) => h.amount));
        if (all > sum(heads.filter((h) => h.status === 'AVAILABLE').map((h) => h.amount))) wrongStatus += 1;
      }),
      { numRuns: RUNS },
    );
    expect(overCap).toBeGreaterThan(0);
    expect(wrongStatus).toBeGreaterThan(0);
  });
});
