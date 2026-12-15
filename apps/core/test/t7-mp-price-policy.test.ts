import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PRICE_MAX_CENTS,
  PRICE_MIN_CENTS,
  tierMultisets,
  validatePriceSet,
  worstMargin,
  type PriceSetViolation,
} from '../src/modules/commerce/index.js';

/** [T7 M-P][ADR-S-T7-23 (c)][guardrails: ENG-T4 Gate 3 margin floor, finance/02 section 3 115 EUR cart floor] the pure price-list policy: every violation has a failing control, the seed passes, the proof is the worst margin over 164 baskets. */
const ACTIVE = { T1: 4_900n, T2: 7_200n, T3: 9_500n };
const NOW = new Date('2027-01-10T10:00:00.000Z');
const LATER = new Date('2027-01-12T10:00:00.000Z');
const check = (
  t1: bigint,
  t2: bigint,
  t3: bigint,
  effectiveFrom = LATER,
  catalog: 'OPTION_C_VAT_INCLUSIVE' | 'BETA_PRE_VAT' = 'OPTION_C_VAT_INCLUSIVE',
) =>
  validatePriceSet(
    { catalog, prices: { T1: t1, T2: t2, T3: t3 }, effectiveFrom },
    { active: ACTIVE, now: NOW },
  );

describe('[T7-M-P][ADR-23] validatePriceSet', () => {
  it('the list in force and a small honest move pass, with the worst margin above its floor', () => {
    for (const [a, b, c] of [
      [4_900n, 7_200n, 9_500n],
      [5_100n, 7_400n, 9_700n],
      [4_700n, 6_900n, 9_100n],
    ] as const) {
      const v = check(a, b, c);
      expect(v.violations, `${a}/${b}/${c}`).toEqual([]);
      expect(v.worstMargin?.bps).toBeGreaterThanOrEqual(Number(v.worstMargin?.floorBps));
    }
  });

  it.each<[PriceSetViolation, [bigint, bigint, bigint], Date?]>([
    ['TIER_ORDER', [7_400n, 7_300n, 9_500n]],
    ['NOT_WHOLE_EURO', [5_150n, 7_200n, 9_500n]],
    ['OUT_OF_BOUNDS', [1_900n, 7_200n, 9_500n]],
    ['OUT_OF_BOUNDS', [4_900n, 7_200n, 20_100n]],
    ['MAX_STEP_25', [4_900n, 7_200n, 12_000n]],
    ['MIN_CART_UNREACHABLE', [4_900n, 5_600n, 5_700n]],
    ['MARGIN_FLOOR', [2_000n, 2_100n, 6_800n]],
    ['EFFECTIVE_TOO_SOON', [4_900n, 7_200n, 9_500n], new Date('2027-01-10T09:59:59.000Z')],
  ])('%s is named for the list %#', (violation, [a, b, c], at) => {
    expect(check(a, b, c, at).violations).toContain(violation);
  });

  it('the frozen BETA catalogue is never editable; the margin proof is skipped for prices out of order and run for the rest', () => {
    expect(check(4_500n, 6_500n, 8_500n, LATER, 'BETA_PRE_VAT').violations).toContain('CATALOG_FROZEN');
    expect(check(7_400n, 7_300n, 9_500n).worstMargin).toBeNull();
    expect(check(5_100n, 7_400n, 9_700n).worstMargin).not.toBeNull();
  });

  it('the margin proof covers every tier multiset of 1..8 lines: 3 + 6 + ... + 45 = 164 baskets, and the worst basket is named', () => {
    expect(tierMultisets(1, 8)).toHaveLength(164);
    const w = worstMargin(ACTIVE);
    expect(w?.basket.length).toBeGreaterThan(0);
    expect(w?.scenario).toMatch(/UA|AZ/);
  });

  it('PROPERTY: a list in bounds, in order, whole-euro and within 25% of the list in force has no structural violation; any list that has none and passes the proof is a real margin pass', () => {
    const euro = (lo: number, hi: number) => fc.integer({ min: lo, max: hi }).map((e) => BigInt(e) * 100n);
    fc.assert(
      fc.property(euro(37, 61), euro(54, 90), euro(72, 118), (t1, t2, t3) => {
        const v = check(t1, t2, t3);
        const structural = v.violations.filter((x) => x !== 'MARGIN_FLOOR');
        const ordered = t1 < t2 && t2 < t3;
        if (ordered) expect(structural, `${t1}/${t2}/${t3}`).toEqual([]);
        else expect(structural).toContain('TIER_ORDER');
        if (v.worstMargin !== null)
          expect(v.violations.includes('MARGIN_FLOOR')).toBe(v.worstMargin.bps < v.worstMargin.floorBps);
        expect(t1 >= PRICE_MIN_CENTS && t3 <= PRICE_MAX_CENTS).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});
