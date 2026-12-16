import { randomUUID } from 'node:crypto';
import type { CartItem } from '@prometheus/contracts';
import { expect, it } from 'vitest';
import type { TracedTx } from '../../../../packages/db/test/tx-trace.js';
import type { Harness, Session } from './core-it.js';
import { commerceIt, type Catalog } from './commerce-it.js';
import {
  baselineViolations,
  budgetViolations,
  commerceTxs,
  growthViolations,
  otherMoneyTxs,
  readBaseline,
  statementCount,
  structuralViolations,
  toBaseline,
  updatingBaselines,
  writeBaseline,
  type GrowthEntry,
  type ScenarioBudget,
} from './commerce-tx-guard.js';

/**
 * One guarded scenario (ENG-T8 ADR-S-T8-14). `run(n)` drives the real flow with `n` items and returns every transaction the flow opened;
 * the suite judges the COMMERCE ones and records the other money-touching ones. A `sized` scenario runs at 2 and at 8 items and must show no
 * un-named growth; a fixed one runs once at 2.
 */
export interface GuardScenario {
  readonly name: string;
  readonly budget: ScenarioBudget;
  readonly sized: boolean;
  readonly run: (items: number) => Promise<TraceOutcome>;
}

/** What a scenario run hands the suite: every transaction it opened, and the count of non-text queries the probe could not trace. */
export interface TraceOutcome {
  readonly txs: readonly TracedTx[];
  readonly dropped: number;
}

export const SMALL = 2;
export const LARGE = 8;

/** Defines one `it` per scenario inside the caller's `describe`: structure, budget, growth, baseline. */
export function defineGuardScenarios(scenarios: readonly GuardScenario[]): void {
  for (const scenario of scenarios) {
    const sizes = scenario.sized ? `${String(SMALL)} vs ${String(LARGE)} items` : 'fixed size';
    it(`scenario ${scenario.name}: lock order, no vendor call under L0, budget, no N+1 (${sizes}), baseline`, async () => {
      const smallRun = await scenario.run(SMALL);
      const largeRun = scenario.sized ? await scenario.run(LARGE) : smallRun;
      expect(
        smallRun.dropped + largeRun.dropped,
        'queries without text were not traced: the trace is incomplete',
      ).toBe(0);
      const small = smallRun.txs;
      const large = largeRun.txs;
      const smallCommerce = commerceTxs(small);
      const largeCommerce = commerceTxs(large);
      expect(
        smallCommerce.length,
        'the scenario opened no commerce transaction: the probe is blind',
      ).toBeGreaterThan(0);
      // the COMMERCE transactions AND the other money-touching ones: only the latter hold no L0, so only they can really deadlock
      expect(
        structuralViolations(
          [...smallCommerce, ...largeCommerce, ...otherMoneyTxs(small), ...otherMoneyTxs(large)],
          scenario.name,
        ),
      ).toEqual([]);
      expect(budgetViolations(largeCommerce, scenario.budget)).toEqual([]);
      if (scenario.sized)
        expect(
          growthViolations(
            { items: SMALL, txs: smallCommerce },
            { items: LARGE, txs: largeCommerce },
            scenario.budget,
          ),
        ).toEqual([]);
      const actual = toBaseline(scenario.name, small);
      if (updatingBaselines()) {
        console.log(
          `[trace] ${scenario.name}: commerce txs ${String(smallCommerce.length)}/${String(largeCommerce.length)}, statements ${String(statementCount(smallCommerce))}/${String(statementCount(largeCommerce))}, max per tx ${String(Math.max(...largeCommerce.map((t) => t.statements.length)))}, other money txs ${String(actual.otherMoneyTxs.length)}`,
        );
        writeBaseline(actual);
        return;
      }
      const expected = readBaseline(scenario.name);
      expect(
        expected,
        `no baseline test/sql-trace/${scenario.name}.json: run \`node scripts/sql-trace.mjs update\``,
      ).toBeDefined();
      if (expected !== undefined) expect(baselineViolations(expected, actual)).toEqual([]);
    }, 300_000);
  }
}

/** What every guard IT needs from its harness: the commerce helpers, an 8-item cart builder and a unique buyer. */
export function guardKit(harness: () => Harness, catalog: () => Catalog) {
  const c = commerceIt(harness);
  /** 2..8 distinct sellable items; the first two (T2, T3) already clear the 2-application minimum. */
  const items = (n: number): CartItem[] => {
    const cat = catalog();
    return [cat.t2, cat.t3, cat.t3b, ...cat.more, cat.t1].slice(0, n);
  };
  const buyer = (tag: string, over: Record<string, unknown> = {}): Promise<Session> =>
    c.buyer(`tg-${tag}-${randomUUID().slice(0, 6)}`, over);
  return { c, items, buyer, h: harness, cat: catalog };
}

/** The per-item statements of an order create: the buyer's budget read (a known N+1 read, removed after gate R3), the item row and its programme hold. */
export const ORDER_CREATE_GROWTH: readonly GrowthEntry[] = [
  {
    match: 'from intake.academic_profile where applicant_id = $n',
    perItem: 1,
    why: 'the annual budget is read once per cart item',
    toBeRemoved: true,
  },
  { match: 'insert into commerce.order_item (', perItem: 1, why: 'one order_item row per cart item' },
  { match: 'insert into commerce.order_hold (', perItem: 1, why: 'one programme hold per cart item' },
];

/** The per-item statements of a paid commit: shortlist reset, the item back-fill and the application row. */
export const PAID_COMMIT_GROWTH: readonly GrowthEntry[] = [
  {
    match: 'update matching.eligibility_match m set is_shortlisted = false',
    perItem: 1,
    why: 'one shortlist reset per item',
  },
  {
    match: 'update commerce.order_item set promo_credit_backed_eur_cents',
    perItem: 1,
    why: 'one item back-fill per item',
  },
  { match: 'insert into apps.application (', perItem: 1, why: 'one application per paid item' },
];

/**
 * One guarded OPS-PLANE scenario (ENG-T8 P2): a back-office route driven as the real `ops_api_server` login. Its transactions are `admin-action` ones (not COMMERCE), so the judge is the money
 * transactions among them (`otherMoneyTxs`: those that touch a money table), plus the same budget and baseline. A scenario is fixed-size (no cart).
 */
export interface OpsGuardScenario {
  readonly name: string;
  readonly budget: ScenarioBudget;
  readonly run: () => Promise<TraceOutcome>;
}

/** Defines one `it` per ops-plane scenario: the money transactions' lock order, budget and baseline. */
export function defineOpsGuardScenarios(scenarios: readonly OpsGuardScenario[]): void {
  for (const scenario of scenarios) {
    it(`ops scenario ${scenario.name}: lock order of the money transactions, budget, baseline`, async () => {
      const run = await scenario.run();
      expect(run.dropped, 'queries without text were not traced: the trace is incomplete').toBe(0);
      const money = otherMoneyTxs(run.txs);
      expect(money.length, 'the route opened no money transaction: the probe is blind').toBeGreaterThan(0);
      expect(structuralViolations(money, scenario.name)).toEqual([]);
      expect(budgetViolations(money, scenario.budget)).toEqual([]);
      const actual = toBaseline(scenario.name, run.txs);
      if (updatingBaselines()) {
        writeBaseline(actual);
        return;
      }
      const expected = readBaseline(scenario.name);
      expect(
        expected,
        `no baseline test/sql-trace/${scenario.name}.json: run \`node scripts/sql-trace.mjs update\``,
      ).toBeDefined();
      if (expected !== undefined) expect(baselineViolations(expected, actual)).toEqual([]);
    }, 300_000);
  }
}
