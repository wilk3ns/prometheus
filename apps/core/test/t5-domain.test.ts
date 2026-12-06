import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applySwapStaleness, type Decision } from '../src/modules/commerce/domain/decide-payment.js';
import {
  CFO_MIN_LIST_CENTS,
  guard1Violated,
  guard2Violated,
  type LineageHead,
} from '../src/modules/commerce/domain/cfo-guards.js';
import { PRM_ALPHABET, peerCodeFromBytes } from '../src/modules/commerce/domain/prm-code.js';
import { computeVatCreditNoteReduction } from '../src/modules/commerce/domain/vat-credit-note.js';

/** [T5-G3] the pure domain rules of M-A: NEW-10 VAT credit note, CFO guards, PRM code alphabet, rule-10 staleness. */
describe('[T5-G3][NEW-10] computeVatCreditNoteReduction', () => {
  const az = (gross: bigint, vat: bigint) => ({
    grossCents: gross,
    vatCents: vat,
    taxJurisdiction: 'AZ',
    azVatRegime: 'POST_STS_INCLUSIVE' as const,
  });
  it('exact cents: 167.00 with 25.47 VAT, 95.00 refunded -> 14.49 credited (VAT kept = VAT of the 72.00 that stays)', () => {
    expect(computeVatCreditNoteReduction(az(16700n, 2547n), 9500n)).toBe(1449n);
  });
  it('0 refunded = 0; everything refunded = the whole VAT', () => {
    expect(computeVatCreditNoteReduction(az(16700n, 2547n), 0n)).toBe(0n);
    expect(computeVatCreditNoteReduction(az(16700n, 2547n), 16700n)).toBe(2547n);
  });
  it('an order that carried no VAT owes no credit note (AZ before the STS registration, unregistered jurisdictions)', () => {
    expect(computeVatCreditNoteReduction({ ...az(16700n, 0n), azVatRegime: 'PRE_STS_BETA' }, 9500n)).toBe(0n);
    expect(computeVatCreditNoteReduction({ ...az(16700n, 0n), taxJurisdiction: 'KG' }, 9500n)).toBe(0n);
  });
  it('property: 0 <= reduction <= vat, monotone in the refunded amount, computed from the CUMULATIVE sum (never per refund)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 500_000 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        (g, a, b) => {
          const gross = BigInt(g);
          const vat = (gross * 1800n + 5900n) / 11800n;
          const order = az(gross, vat);
          const x = (gross * BigInt(Math.min(a, b))) / 100n;
          const y = (gross * BigInt(Math.max(a, b))) / 100n;
          const rx = computeVatCreditNoteReduction(order, x);
          const ry = computeVatCreditNoteReduction(order, y);
          expect(rx).toBeGreaterThanOrEqual(0n);
          expect(ry).toBeLessThanOrEqual(vat);
          expect(ry).toBeGreaterThanOrEqual(rx);
        },
      ),
      { numRuns: 2000 },
    );
  });
});

describe('[T5-G3][CFO] guards 1 and 2 (pure)', () => {
  const head = (over: Partial<LineageHead> = {}): LineageHead => ({
    itemId: 'i',
    itemStatus: 'ACTIVE',
    refundedCents: 0n,
    unitPriceCents: 7200n,
    applicationStatus: 'COLLECTING_DOCS',
    scenarioAChoicePending: false,
    ...over,
  });
  it('two heads worth >= EUR 115 stand; one head, or two cheap ones, do not', () => {
    expect(guard1Violated([head(), head({ unitPriceCents: 4300n })])).toBe(false);
    expect(guard1Violated([head()])).toBe(true);
    expect(guard1Violated([head({ unitPriceCents: 4900n }), head({ unitPriceCents: 4900n })])).toBe(true);
    expect(CFO_MIN_LIST_CENTS).toBe(11_500n);
  });
  it('guard 1 excludes ONLY card-refunding lineages: REFUND_PENDING or refunded > 0, never a SWAP_CREDIT choice (REFUNDED, refunded 0)', () => {
    const swapCreditChoice = head({ itemStatus: 'REFUNDED', refundedCents: 0n });
    expect(guard1Violated([head(), swapCreditChoice])).toBe(false);
    expect(guard1Violated([head(), head({ itemStatus: 'REFUND_PENDING' })])).toBe(true);
    expect(guard1Violated([head(), head({ itemStatus: 'REFUNDED', refundedCents: 9500n })])).toBe(true);
  });
  it('guard 2 additionally excludes unresolved lineages (PAID_RESOLVING_REQ or a pending Scenario A choice)', () => {
    const open = head({ applicationStatus: 'PAID_RESOLVING_REQ' });
    const pending = head({ scenarioAChoicePending: true, applicationStatus: 'CANCELLED_INELIGIBLE' });
    expect(guard2Violated([head(), head()])).toBe(false);
    expect(guard2Violated([head(), open])).toBe(true);
    expect(guard2Violated([head(), pending])).toBe(true);
    expect(guard1Violated([head(), open])).toBe(false); // an unresolved lineage is not a refund
  });
});

describe('[T5-G3][L3] peerCodeFromBytes', () => {
  it('maps every byte value onto the 32-letter alphabet with `byte & 31` (zero modulo bias: each letter 8 of 256)', () => {
    expect(PRM_ALPHABET).toHaveLength(32);
    expect(new Set(PRM_ALPHABET).size).toBe(32);
    expect(PRM_ALPHABET).not.toMatch(/[01IO]/);
    const count = new Map<string, number>();
    for (let b = 0; b < 256; b += 1) {
      const code = peerCodeFromBytes(new Uint8Array(8).fill(b));
      const ch = code.charAt(4);
      count.set(ch, (count.get(ch) ?? 0) + 1);
    }
    expect([...count.values()].every((n) => n === 8)).toBe(true);
    expect(peerCodeFromBytes(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]))).toBe('PRM-23456789');
    expect(() => peerCodeFromBytes(new Uint8Array(7))).toThrow(RangeError);
  });
});

describe('[T5-G3][rule 10] applySwapStaleness', () => {
  const pay: Decision = { kind: 'PAY', late: false, evidence: undefined };
  it('a stale charged order FAILS with SWAP_STALE; a stale credit-only order is cancelled; a fresh one and every other decision pass through', () => {
    expect(applySwapStaleness(pay, { grossCents: 5600n }, true)).toMatchObject({
      kind: 'FAIL',
      reason: 'SWAP_STALE',
    });
    expect(applySwapStaleness(pay, { grossCents: 0n }, true)).toEqual({ kind: 'CANCEL_STALE_ZERO' });
    expect(applySwapStaleness(pay, { grossCents: 5600n }, false)).toBe(pay);
    const done: Decision = { kind: 'DONE', reason: 'ALREADY_SETTLED' };
    expect(applySwapStaleness(done, { grossCents: 5600n }, true)).toBe(done);
  });
});
