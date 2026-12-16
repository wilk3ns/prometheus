import { L0_ACQUIRE_SQL } from '@prometheus/db';
import { describe, expect, it } from 'vitest';
import type { TracedTx } from '../../../packages/db/test/tx-trace.js';
import {
  baselineViolations,
  readBaseline,
  structuralViolations,
  toBaseline,
} from './support/commerce-tx-guard.js';

/**
 * [ADR-S-T8-14] The guard's own tests, without a database: the rules over synthetic traces, and the three mutation controls of the
 * baseline comparator over the committed baselines (an added statement in `paid-commit`, two swapped statements, an extra UPDATE in the
 * [M-3] intent-attach path of `order-create`). Each failure must name its scenario.
 */
const st = (sql: string, params: string[] = []) => ({ sql, prelude: false, params });
const tx = (...statements: Array<ReturnType<typeof st>>): TracedTx => ({
  cls: 'COMMERCE',
  label: undefined,
  vendorCalls: [],
  statements: [{ sql: `SET LOCAL x = 1; ${L0_ACQUIRE_SQL}`, prelude: true, params: [] }, ...statements],
});
const L1 = st('select "id" from "identity"."applicant" where "id" = $1 for no key update', ['a']);
const L2 = st('select "status" from "commerce"."order" where "id" = $1 for update', ['o']);
const L6 = st('select "attempts" from "commerce"."settlement_obligation" where "id" = $1 for update', ['b']);
const CAMPAIGN = st('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
  'commerce.price_campaign:c',
]);

describe('[ADR-S-T8-14] lock rules over a trace', () => {
  it('L0 (prelude) -> L1 -> L2 -> L6 is clean, and re-locking a held row is not a new acquisition', () => {
    expect(structuralViolations([tx(L1, L2, L6, L1, L2)])).toEqual([]);
  });
  it('CONTROL (a) L1 after L2 and L2 after L6 are named with their statement numbers', () => {
    expect(structuralViolations([tx(L2, L1)])).toEqual([
      'tx #0 (COMMERCE): lock order violated: L1 at statement #2 after L2 at statement #1 (order is L0 -> L1 -> L2 -> L3 -> L4 -> L5 -> L6)',
    ]);
    expect(structuralViolations([tx(L1, L6, st(L2.sql, ['other']))])).toHaveLength(1);
  });
  it('no L1 / L2 after the campaign leaf; the leaf after L1 / L2 is clean', () => {
    expect(structuralViolations([tx(L1, L2, CAMPAIGN)])).toEqual([]);
    expect(structuralViolations([tx(L1, CAMPAIGN, st(L2.sql, ['other']))])[0]).toMatch(
      /L2 lock at statement #3 after the campaign leaf lock \(statement #2\)/,
    );
  });
  it('CONTROL (c) a vendor call recorded under L0 fails; a COMMERCE transaction without L0 in its prelude fails', () => {
    expect(structuralViolations([{ ...tx(L1), vendorCalls: ['payments.createRefund'] }])).toEqual([
      'tx #0 (COMMERCE): vendor call while L0 is held: payments.createRefund',
    ]);
    const bare = tx(L1);
    expect(
      structuralViolations([
        { ...bare, statements: [{ sql: 'SET LOCAL x = 1', prelude: true, params: [] }] },
      ])[0],
    ).toMatch(/L0 is not taken by the prelude/);
  });
});

describe('[ADR-S-T8-14] the committed baselines', () => {
  const load = (scenario: string) => {
    const b = readBaseline(scenario);
    if (b === undefined) throw new Error(`baseline ${scenario} is missing`);
    return b;
  };
  const clone = (b: ReturnType<typeof load>) =>
    JSON.parse(JSON.stringify(b)) as { scenario: string; txs: Array<{ cls: string; statements: string[] }> };

  it('compare clean against themselves', () => {
    for (const s of ['paid-commit', 'order-create']) expect(baselineViolations(load(s), load(s))).toEqual([]);
  });

  it('are themselves lock-order clean', () => {
    for (const s of ['paid-commit', 'order-create']) {
      const traced: TracedTx[] = load(s).txs.map((t) => ({
        cls: 'COMMERCE',
        label: undefined,
        vendorCalls: [],
        statements: t.statements.map((text, i) => ({
          sql: i === 0 ? L0_ACQUIRE_SQL : text.slice(text.indexOf('| ') + 2),
          prelude: i === 0,
          params: [],
        })),
      }));
      expect(structuralViolations(traced)).toEqual([]);
    }
  });

  it('CONTROL: one added statement in paid-commit is named', () => {
    const mutated = clone(load('paid-commit'));
    mutated.txs[0]?.statements.splice(
      12,
      0,
      '2 | update "commerce"."order" set "status" = $1 where "id" = $2',
    );
    const found = baselineViolations(load('paid-commit'), mutated);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /^scenario paid-commit: a COMMERCE transaction differs from its baseline at statement #12/,
    );
  });

  it('CONTROL: two swapped statements in one transaction are named', () => {
    const mutated = clone(load('paid-commit'));
    const list = mutated.txs[0]?.statements ?? [];
    [list[16], list[17]] = [list[17] as string, list[16] as string];
    const found = baselineViolations(load('paid-commit'), mutated);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^scenario paid-commit: .* at statement #16/);
  });

  it('CONTROL: an extra UPDATE in the [M-3] intent-attach path is named', () => {
    const mutated = clone(load('order-create'));
    const attach = mutated.txs.find((t) =>
      t.statements.some((s) => s.includes('provider_payment_intent_id" = $1')),
    );
    expect(attach, 'the intent-attach transaction is in the baseline').toBeDefined();
    attach?.statements.push('2 | update "commerce"."order" set "net_eur_cents" = $1 where "id" = $2');
    const found = baselineViolations(load('order-create'), mutated);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^scenario order-create: .*differs from its baseline/);
  });

  it('a missing or extra whole transaction is named too', () => {
    const mutated = clone(load('order-create'));
    mutated.txs.pop();
    expect(baselineViolations(load('order-create'), mutated)[0]).toMatch(
      /^scenario order-create: a baseline transaction is gone/,
    );
    expect(toBaseline('x', [])).toEqual({ scenario: 'x', txs: [] });
  });
});
