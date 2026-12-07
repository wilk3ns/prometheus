import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PricingTier } from '@prometheus/contracts';
import { applyUpgradeCredits, type CreditHeadInput } from '../src/modules/commerce/domain/pricing.js';
import { planSwap, trimLegsOldestFirst, type PaymentLeg } from '../src/modules/commerce/domain/swap.js';

/**
 * [T5-G3][ENG-T5 section 0 rule 5][TECH_CONSULT-9 H7,H10] the oldest-first multi-leg card trim and the paid-upgrade credit
 * algorithm, as pure properties with a control (a broken twin) for each.
 */
const RUNS = 2_000;
const leg = (n: number, cardCents: bigint): PaymentLeg => ({
  orderId: `00000000-0000-7000-8000-00000000000${n}`,
  paymentIntentId: `pi_${n}`,
  cardCents,
});
const legsArb = fc
  .array(fc.bigInt({ min: 0n, max: 12_000n }), { minLength: 1, maxLength: 5 })
  .map((cards) => cards.map((c, i) => leg(i, c)));
const sum = (legs: readonly PaymentLeg[]) => legs.reduce((a, l) => a + l.cardCents, 0n);

describe('[T5-G3][B10][S-3] planSwap upgrade boundary: 1..49 cents waived, >= 50 paid', () => {
  const prices = { T1: 4900n, T2: 7200n, T3: 9500n };
  const origin = (entitled: bigint) => ({
    tier: 'T1' as PricingTier,
    unitPrice: 4900n,
    discount: 4900n - entitled,
    effectiveCash: entitled,
    entitled,
    promoBacked: 0n,
    legs: [leg(0, entitled)],
  });
  it.each([
    [9499n, 'UPGRADE_WAIVED', 1n],
    [9470n, 'UPGRADE_WAIVED', 30n],
    [9451n, 'UPGRADE_WAIVED', 49n],
    [9450n, 'UPGRADE_PAID', 50n],
    [4900n, 'UPGRADE_PAID', 4600n],
  ])('E = %s -> %s (delta %s)', (entitled, kind, delta) => {
    const plan = planSwap({ origin: origin(entitled), newTier: 'T3', prices, tier1Pct: 0n });
    expect(plan.kind).toBe(kind);
    if (plan.kind === 'UPGRADE_WAIVED') {
      expect(plan.delta).toBe(delta);
      expect(plan.item.entitled).toBe(entitled); // E, Pb and the legs are carried over unchanged
      expect(plan.item.legs).toEqual(origin(entitled).legs);
      expect(plan.credit).toBe(0n);
    } else if (plan.kind === 'UPGRADE_PAID') expect(plan.delta).toBe(delta);
  });
});

describe('[T5-G3][H7] oldest-first trim of multi-leg card cents', () => {
  it('sum fits the cap, legs[0] is retained, no later leg survives at 0n, no leg grows, order is preserved', () => {
    fc.assert(
      fc.property(legsArb, fc.bigInt({ min: -10n, max: 40_000n }), (legs, cap) => {
        const out = trimLegsOldestFirst(legs, cap);
        expect(sum(out)).toBeLessThanOrEqual(cap > 0n ? cap : 0n < sum(legs) ? 0n : sum(legs));
        expect(sum(out)).toBeLessThanOrEqual(sum(legs));
        expect(out[0]?.orderId).toBe(legs[0]?.orderId);
        expect(out.slice(1).every((l) => l.cardCents > 0n)).toBe(true);
        const byId = new Map(legs.map((l) => [l.orderId, l.cardCents]));
        for (const l of out) expect(l.cardCents).toBeLessThanOrEqual(byId.get(l.orderId) ?? -1n);
        // oldest first: a younger leg is only touched once every older leg is at 0
        for (let i = 1; i < out.length; i += 1) {
          if (
            (out[i]?.cardCents ?? 0n) < (legs.find((l) => l.orderId === out[i]?.orderId)?.cardCents ?? 0n)
          ) {
            expect(out.slice(0, i).every((l) => l.cardCents === 0n)).toBe(true);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('single leg: equals the T4 clamp min(card, cap) (existing single-leg behaviour is unchanged)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 20_000n }), fc.bigInt({ min: 0n, max: 20_000n }), (card, cap) => {
        const out = trimLegsOldestFirst([leg(0, card)], cap);
        expect(out).toEqual([leg(0, card < cap ? card : cap)]);
      }),
      { numRuns: RUNS },
    );
  });

  it('control: trimming only legs[0] (the T4 shortcut) leaves a multi-leg lineage above the cap', () => {
    let caught = 0;
    fc.assert(
      fc.property(legsArb, fc.bigInt({ min: 0n, max: 20_000n }), (legs, cap) => {
        const [first, ...rest] = legs;
        if (first === undefined) return;
        const shortcut = [{ ...first, cardCents: first.cardCents < cap ? first.cardCents : cap }, ...rest];
        if (sum(shortcut) > cap) caught += 1;
        expect(sum(trimLegsOldestFirst(legs, cap))).toBeLessThanOrEqual(cap < sum(legs) ? cap : sum(legs));
      }),
      { numRuns: RUNS },
    );
    expect(caught).toBeGreaterThan(0);
  });

  it("planSwap downgrade over three legs keeps Sigma card <= E' - Pb' (72 -> 95 -> 49 lineage)", () => {
    const origin = {
      tier: 'T3' as PricingTier,
      unitPrice: 9500n,
      discount: 0n,
      effectiveCash: 9500n,
      entitled: 9500n,
      promoBacked: 0n,
      legs: [leg(0, 7200n), leg(1, 2300n)],
    };
    const plan = planSwap({
      origin,
      newTier: 'T1',
      prices: { T1: 4900n, T2: 7200n, T3: 9500n },
      tier1Pct: 0n,
    });
    expect(plan.kind).toBe('DOWNGRADE');
    if (plan.kind !== 'DOWNGRADE') return;
    expect(sum(plan.item.legs)).toBe(4900n);
    expect(plan.item.legs.map((l) => l.cardCents)).toEqual([2600n, 2300n]);
    expect(plan.credit).toBe(4600n);
  });
});

const head = (id: string, type: CreditHeadInput['type'], amount: bigint): CreditHeadInput => ({
  id,
  type,
  amount,
  expiresAtMs: 1,
});
const heads = (swap: bigint, promo: bigint): CreditHeadInput[] => [
  ...(swap > 0n ? [head('a', 'SWAP_CREDIT', swap)] : []),
  ...(promo > 0n ? [head('b', 'PROMO_CREDIT', promo)] : []),
];

/** The H10 algorithm WITHOUT the back-off line: the control mutant. */
function withoutBackoff(delta: bigint, availSwap: bigint, availPromo: bigint) {
  const swap = availSwap < delta ? availSwap : delta;
  const rem = delta - swap;
  const half = rem / 2n;
  const cap = rem - 50n;
  const promo = rem >= 50n ? [availPromo, half, cap].reduce((a, b) => (a < b ? a : b)) : 0n;
  return { swap, promo, gross: rem - promo };
}

describe('[T5-G3][H10] paid-upgrade credits (delta >= 50)', () => {
  it('gross is 0 or >= 50, credits sum to delta, each within availability, promo <= floor(rem/2)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 50n, max: 4_000n }),
        fc.bigInt({ min: 0n, max: 4_000n }),
        fc.bigInt({ min: 0n, max: 4_000n }),
        (delta, availSwap, availPromo) => {
          const r = applyUpgradeCredits(delta, heads(availSwap, availPromo));
          expect(r.gross === 0n || r.gross >= 50n).toBe(true);
          expect(r.swapCreditUsed + r.promoCreditUsed + r.gross).toBe(delta);
          expect(r.swapCreditUsed).toBeLessThanOrEqual(availSwap);
          expect(r.promoCreditUsed).toBeLessThanOrEqual(availPromo);
          expect(r.promoCreditUsed).toBeLessThanOrEqual((delta - r.swapCreditUsed) / 2n);
          expect(r.allocations.reduce((a, x) => a + x.amount, 0n)).toBe(r.swapCreditUsed + r.promoCreditUsed);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('maximality (brute force, delta <= 300, avail <= 300): no feasible split uses more credit', () => {
    let cases = 0;
    for (let delta = 50; delta <= 300; delta += 9) {
      for (let s = 0; s <= 300; s += 23) {
        for (let p = 0; p <= 300; p += 29) {
          const r = applyUpgradeCredits(BigInt(delta), heads(BigInt(s), BigInt(p)));
          let best = 0;
          for (let ss = 0; ss <= Math.min(s, delta); ss += 1) {
            const rem = delta - ss;
            const ppMax = Math.min(p, Math.floor(rem / 2));
            // the best promo for this swap share is the largest pp whose gross is 0 or >= 50
            for (let pp = ppMax; pp >= 0; pp -= 1) {
              const gross = rem - pp;
              if (gross === 0 || gross >= 50) {
                best = Math.max(best, ss + pp);
                break;
              }
            }
          }
          expect(Number(r.swapCreditUsed + r.promoCreditUsed)).toBeGreaterThanOrEqual(best);
          cases += 1;
        }
      }
    }
    expect(cases).toBeGreaterThan(1_000);
  });

  it('control: without the back-off line, delta 60 with 30 swap credit yields a 30-cent gross (below the Stripe minimum)', () => {
    const mutant = withoutBackoff(60n, 30n, 0n);
    expect(mutant.gross).toBe(30n);
    const real = applyUpgradeCredits(60n, heads(30n, 0n));
    expect(real.gross).toBeGreaterThanOrEqual(50n);
    expect(real.swapCreditUsed).toBe(10n);
  });
});
