import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applySwapStaleness, type Decision } from '../src/modules/commerce/domain/decide-payment.js';
import {
  CFO_MIN_LIST_CENTS,
  guard1Violated,
  guard2Violated,
  isUnresolved,
  listBasis,
  type LineageHead,
} from '../src/modules/commerce/domain/cfo-guards.js';
import { scenarioAStaleReason } from '../src/modules/commerce/domain/scenario-a.js';
import { planSwap, type SwapOrigin } from '../src/modules/commerce/domain/swap.js';
import { projectExams } from '../src/modules/apps/index.js';
import { RECORDING_CAPACITY, RecordingBlueprint } from './support/blueprint-recorder.js';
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
  it('M-4: a lineage parked for Ops review (OPS_REVIEW_REQ) is unresolved too; a resolved or cancelled one is not', () => {
    expect(isUnresolved(head({ applicationStatus: 'OPS_REVIEW_REQ' }))).toBe(true);
    expect(guard2Violated([head(), head({ applicationStatus: 'OPS_REVIEW_REQ' })])).toBe(true);
    for (const status of ['COLLECTING_DOCS', 'READY_TO_SUBMIT', 'CANCELLED_INELIGIBLE', null])
      expect(isUnresolved(head({ applicationStatus: status })), String(status)).toBe(false);
  });
  it('Q2: the guard counts a head at its tier list price in the ORIGIN catalogue (listBasis = unit price): exactly EUR 115 stands, one cent less does not', () => {
    expect(listBasis(head({ unitPriceCents: 4300n }))).toBe(4300n);
    expect(guard1Violated([head({ unitPriceCents: 4300n }), head({ unitPriceCents: 7200n })])).toBe(false);
    expect(guard1Violated([head({ unitPriceCents: 4299n }), head({ unitPriceCents: 7200n })])).toBe(true);
  });
});

describe('[T5-G3][Q2] every swap kind that makes a child item prices it from the origin catalogue', () => {
  const PRICES = { T1: 4900n, T2: 7200n, T3: 9500n } as const;
  const TIERS = ['T1', 'T2', 'T3'] as const;
  it('property: EQUAL, UPGRADE_WAIVED and DOWNGRADE children carry unit_price = prices[tier of the child]; UPGRADE_PAID has the new price and delta of that tier', () => {
    let kinds = new Set<string>();
    fc.assert(
      fc.property(
        fc.constantFrom(...TIERS),
        fc.constantFrom(...TIERS),
        fc.constantFrom(0n, 10n, 15n, 30n),
        fc.oneof(fc.integer({ min: -80, max: 80 }), fc.integer({ min: -9000, max: 9000 })),
        (from, to, pct, gap) => {
          const list = PRICES[from];
          const E = list - (list * pct + 50n) / 100n;
          const origin: SwapOrigin = {
            tier: from,
            unitPrice: list,
            discount: list - E,
            effectiveCash: E,
            entitled: E,
            promoBacked: 0n,
            legs: [{ orderId: 'o', paymentIntentId: 'pi', cardCents: E }],
          };
          // `gap` places the origin value around the new price so the waived band (1..49 cents below it) is reached as well
          const target = PRICES[to] - (PRICES[to] * pct + 50n) / 100n - BigInt(gap);
          const value = target > 0n ? target : 1n;
          const shifted: SwapOrigin = { ...origin, entitled: value, effectiveCash: value };
          const plan = planSwap({ origin: shifted, newTier: to, prices: PRICES, tier1Pct: pct });
          kinds = kinds.add(plan.kind);
          if (plan.kind === 'UPGRADE_PAID') {
            expect(plan.newPrice - shifted.entitled).toBe(plan.delta);
            return;
          }
          expect(plan.item.unitPrice).toBe(PRICES[plan.item.tier]);
        },
      ),
      { numRuns: 1500 },
    );
    expect(kinds).toEqual(new Set(['EQUAL', 'DOWNGRADE', 'UPGRADE_PAID', 'UPGRADE_WAIVED']));
  });
});

describe('[T5-G3][H-1] scenarioAStaleReason (the state CAS of enterScenarioA)', () => {
  const facts = {
    appStatus: 'PAID_RESOLVING_REQ',
    appItemId: 'item-1',
    lockedItemId: 'item-1',
    itemStatus: 'ACTIVE',
    frozenProfileVersion: 3,
    expectedProfileVersion: 3,
  };
  it('a resolving application with an ACTIVE item and the frozen profile version is not stale (OPS_REVIEW_REQ too)', () => {
    expect(scenarioAStaleReason(facts)).toBeUndefined();
    expect(scenarioAStaleReason({ ...facts, appStatus: 'OPS_REVIEW_REQ' })).toBeUndefined();
  });
  it.each(['COLLECTING_DOCS', 'READY_TO_SUBMIT', 'SWAPPED_CLOSED', 'CANCELLED_INELIGIBLE'])(
    'application status %s is APP_NOT_RESOLVING',
    (appStatus) => {
      expect(scenarioAStaleReason({ ...facts, appStatus })).toBe('APP_NOT_RESOLVING');
    },
  );
  it('an application pointing at another item, a non-ACTIVE item and a drifted or missing profile version each name their reason', () => {
    expect(scenarioAStaleReason({ ...facts, appItemId: 'other' })).toBe('APP_NOT_RESOLVING');
    for (const itemStatus of ['SWAPPED_PRE_PREFILL', 'CREDITED_INELIGIBLE', 'REFUND_PENDING', 'REFUNDED'])
      expect(scenarioAStaleReason({ ...facts, itemStatus }), itemStatus).toBe('ITEM_NOT_ACTIVE');
    expect(scenarioAStaleReason({ ...facts, frozenProfileVersion: 4 })).toBe('PROFILE_DRIFT');
    expect(scenarioAStaleReason({ ...facts, frozenProfileVersion: null })).toBe('SNAPSHOT_MISSING'); // TECH_CONSULT-11 Q1: no snapshot is not a drift
  });
});

describe('[T5-G3][M-5] projectExams: the profile snapshot keeps a typed whitelist of exam fields', () => {
  it('keeps type / status / score / examDate, drops every unknown key (a note, a candidate number, a name) and malformed entries', () => {
    const out = projectExams([
      {
        type: 'IELTS_ACADEMIC',
        status: 'OBTAINED',
        score: 7,
        examDate: '2026-05-01',
        candidateNumber: 'C123',
        note: 'Ali Aliyev',
      },
      { type: 'IELTS_ACADEMIC', status: 'PLANNED', score: 6.5 },
      { type: 'NOT_AN_EXAM', status: 'OBTAINED', score: 1 },
      'garbage',
      null,
    ]);
    expect(out).toEqual([
      { type: 'IELTS_ACADEMIC', status: 'OBTAINED', score: 7, examDate: '2026-05-01' },
      { type: 'IELTS_ACADEMIC', status: 'PLANNED', score: 6.5 },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/candidate|Aliyev|note/);
    expect(projectExams('not an array')).toEqual([]);
    expect(projectExams(null)).toEqual([]);
  });
});

describe('[T5-G3][M-3] RecordingBlueprint (test double) is bounded', () => {
  it('remembers each application once, in order, and at most RECORDING_CAPACITY of them (the oldest are dropped)', async () => {
    const port = new RecordingBlueprint();
    await port.start('a');
    await port.start('b');
    await port.start('a');
    expect(port.requests).toEqual(['a', 'b']);
    for (let i = 0; i < RECORDING_CAPACITY + 50; i += 1) await port.start(`app-${i}`);
    expect(port.requests).toHaveLength(RECORDING_CAPACITY);
    expect(port.requests.at(-1)).toBe(`app-${RECORDING_CAPACITY + 49}`);
    expect(port.requests).not.toContain('a');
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
    expect(applySwapStaleness(pay, { grossCents: 0n }, true)).toEqual({
      kind: 'CANCEL_STALE_ZERO',
      reason: 'SWAP_STALE',
    });
    expect(applySwapStaleness(pay, { grossCents: 5600n }, false)).toBe(pay);
    const done: Decision = { kind: 'DONE', reason: 'ALREADY_SETTLED' };
    expect(applySwapStaleness(done, { grossCents: 5600n }, true)).toBe(done);
  });
});
