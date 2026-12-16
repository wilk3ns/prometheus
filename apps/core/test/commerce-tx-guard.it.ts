import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { assertNoL0, runTx, VendorCallUnderL0Error } from '@prometheus/db';
import type { PaymentPort } from '@prometheus/infra-ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { traceScenario, type TracedTx } from '../../../packages/db/test/tx-trace.js';
import { guardPaymentsAgainstL0 } from '../src/modules/commerce/infra/l0-guard.js';
import { lockApplicant, lockOrder } from '../src/modules/commerce/infra/locks.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import {
  baselineViolations,
  budgetViolations,
  commerceTxs,
  growthViolations,
  readBaseline,
  structuralViolations,
  toBaseline,
  updatingBaselines,
  writeBaseline,
  type ScenarioBudget,
} from './support/commerce-tx-guard.js';

/**
 * [ADR-S-T8-14] The structural guard over `commerceTx`: lock order, no vendor call under L0, a statement budget with no N+1 (2 items
 * against 8), and the hand-reviewed baselines in `test/sql-trace/`. Regenerate the baselines with `UPDATE_TRACE_BASELINES=1` (see
 * `scripts/sql-trace.mjs update`) and review the diff by hand. The mutation controls of the baseline comparator live in
 * `commerce-tx-guard.test.ts`; the controls that need a real transaction (lock order, N+1, vendor call) are here.
 */
const SMALL = 2;
const LARGE = 8;

/**
 * Declared per scenario. The two scenarios write one row per cart item today, so the declared growth is exactly those statements
 * (3 per item each): order-create = the budget read (`academic_profile`, a hoistable N+1 read), the `order_item` insert and the
 * `order_hold` insert; paid-commit = the shortlist reset, the `order_item` back-fill and the `application` insert. A fourth per-item
 * statement fails the guard. `maxStatementsPerTx` is the measured 8-item maximum plus headroom.
 */
const BUDGETS = {
  'order-create': { maxStatementsPerTx: 80, maxTxs: 2, growthPerItem: 3 },
  'paid-commit': { maxStatementsPerTx: 120, maxTxs: 8, growthPerItem: 3 },
} as const satisfies Record<string, ScenarioBudget>;
type Scenario = keyof typeof BUDGETS;

describe('[ADR-S-T8-14][ADR-S-T4 L0->L1->L2->L6][ADR-S-T7-23b] commerceTx structural guard', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness();
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const items = (n: number) => [cat.t2, cat.t3, cat.t3b, ...cat.more, cat.t1].slice(0, n);

  /** One scenario run with `n` items: its COMMERCE transactions (the setup around it is not traced). */
  async function run(scenario: Scenario, n: number): Promise<TracedTx[]> {
    const s = await c.buyer(`tg-${scenario}-${String(n)}-${randomUUID().slice(0, 6)}`);
    if (scenario === 'order-create') {
      const q = await c.quoteOk(s, items(n));
      const { value, txs } = await traceScenario(() => c.order(s, q['quote_id']));
      expect(value.status, JSON.stringify(value.body)).toBe(201);
      return commerceTxs(txs);
    }
    const placed = await c.placeOrder(s, items(n));
    const { txs } = await traceScenario(() => c.pay(placed.intentId));
    expect(await c.orderRow(placed.orderId)).toMatchObject({ status: 'PAID' });
    return commerceTxs(txs);
  }

  for (const scenario of Object.keys(BUDGETS) as Scenario[]) {
    it(`scenario ${scenario}: lock order, no vendor call under L0, budget, no N+1 (${String(SMALL)} vs ${String(LARGE)} items), baseline`, async () => {
      const small = await run(scenario, SMALL);
      const large = await run(scenario, LARGE);
      const budget = BUDGETS[scenario];
      expect(small.length, 'the scenario opened no commerce transaction: the probe is blind').toBeGreaterThan(
        0,
      );
      expect(structuralViolations([...small, ...large])).toEqual([]);
      expect(budgetViolations(small, budget)).toEqual([]);
      expect(growthViolations({ items: SMALL, txs: small }, { items: LARGE, txs: large }, budget)).toEqual(
        [],
      );
      const actual = toBaseline(scenario, small);
      if (updatingBaselines()) {
        writeBaseline(actual);
        return;
      }
      const expected = readBaseline(scenario);
      expect(
        expected,
        `no baseline test/sql-trace/${scenario}.json: run \`node scripts/sql-trace.mjs update\``,
      ).toBeDefined();
      if (expected !== undefined) expect(baselineViolations(expected, actual)).toEqual([]);
    }, 300_000);
  }

  it('CONTROL (a) locks taken in the wrong order (L2 before L1) fail with the order named', async () => {
    const { txs } = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async (trx) => {
        await lockOrder(trx, randomUUID());
        await lockApplicant(trx, randomUUID());
      }),
    );
    const found = structuralViolations(txs);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/lock order violated: L1 at statement #2 after L2 at statement #1/);
    // the right order is clean
    const ok = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async (trx) => {
        await lockApplicant(trx, randomUUID());
        await lockOrder(trx, randomUUID());
      }),
    );
    expect(structuralViolations(ok.txs)).toEqual([]);
  });

  it('CONTROL (b) an N+1 loop makes the statement count grow with the items and fails with the counts named', async () => {
    const loop = async (n: number) =>
      (
        await traceScenario(() =>
          runTx(h.runtime.db, 'COMMERCE', async (trx) => {
            for (let i = 0; i < n; i += 1)
              await sql`SELECT 1 FROM commerce."order" WHERE id = ${randomUUID()}::uuid`.execute(trx);
          }),
        )
      ).txs;
    const found = growthViolations(
      { items: SMALL, txs: await loop(SMALL) },
      { items: LARGE, txs: await loop(LARGE) },
      { maxStatementsPerTx: 100, maxTxs: 1, growthPerItem: 0 },
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /^N\+1: 3 statements at 2 items, 9 at 8 \(\+6, allowed \+0\)\n {4}\+6 x SELECT 1 FROM commerce\."order"/,
    );
  });

  it('CONTROL (c) a vendor port called while L0 is held fails, even when the caller swallows the error', async () => {
    const vendor = {
      createPaymentIntent: () => Promise.reject(new Error('the vendor must not be reached')),
    } as unknown as PaymentPort;
    const guarded = guardPaymentsAgainstL0(vendor);
    let thrown: unknown;
    const { txs } = await traceScenario(() =>
      runTx(h.runtime.db, 'COMMERCE', async () => {
        try {
          await guarded.createPaymentIntent({} as never);
        } catch (error) {
          thrown = error;
        }
      }),
    );
    expect(thrown).toBeInstanceOf(VendorCallUnderL0Error);
    expect(structuralViolations(txs)).toEqual([
      'tx #0 (COMMERCE): vendor call while L0 is held: payments.createPaymentIntent',
    ]);
    // outside any transaction the same call passes the hook
    expect(() => assertNoL0('outside')).not.toThrow();
  });
});
