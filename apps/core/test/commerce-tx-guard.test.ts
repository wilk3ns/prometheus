import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { L0_ACQUIRE_SQL } from '@prometheus/db';
import { describe, expect, it } from 'vitest';
import type { TracedStatement, TracedTx } from '../../../packages/db/test/tx-trace.js';
import {
  baselineViolations,
  growthViolations,
  LOCK_ORDER_EXEMPTIONS,
  shapeOf,
  readBaseline,
  structuralViolations,
  toBaseline,
} from './support/commerce-tx-guard.js';

/**
 * [ADR-S-T8-14] The guard's own tests, without a database: the rules over synthetic traces, and the three mutation controls of the
 * baseline comparator over the committed baselines (an added statement in `paid-commit`, two swapped statements, an extra UPDATE in the
 * [M-3] intent-attach path of `order-create`). Each failure must name its scenario.
 */
const st = (sql: string, params: string[] = []): TracedStatement => ({ sql, prelude: false, params });
const tx = (...statements: TracedStatement[]): TracedTx => ({
  cls: 'COMMERCE',
  label: undefined,
  vendorCalls: [],
  connections: 1,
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
      'tx #0 (COMMERCE): lock order violated: L1 at statement #2 after L2 at statement #1 (order is L0 -> L1 -> L2 -> L3 -> L4 -> L5 | L6; L4 / L5 after the L6 fence only in swap-delta, scenario-a-card-refund)',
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

const ALL = readdirSync(join(dirname(fileURLToPath(import.meta.url)), 'sql-trace'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -'.json'.length));

describe('[ADR-S-T8-14][architect 2026-12-16] L4 / L5 after the L6 fence, outside L0, second connections, growth entries', () => {
  const L4 = st('select "id" from "apps"."application" where "id" = $1 for update', ['p']);
  const L5 = st('select * from "commerce"."order_item" where "id" = $1 for update', ['i']);
  const L3 = st('select "status" from "commerce"."parent_pay_link" where "id" = $1 for update', ['l']);
  const dflt = (...statements: TracedStatement[]): TracedTx => ({
    ...tx(...statements),
    cls: 'DEFAULT',
    statements: [{ sql: 'SET LOCAL x = 1', prelude: true, params: [] }, ...statements],
  });

  it('the exemption is pinned: exactly L4 and L5, in exactly the scenarios that measured it', () => {
    expect([...LOCK_ORDER_EXEMPTIONS.levelsAfterL6]).toEqual(['L4', 'L5']);
    expect([...LOCK_ORDER_EXEMPTIONS.scenarios]).toEqual(['swap-delta', 'scenario-a-card-refund']);
  });
  it('under L0, L4 / L5 after the L6 fence pass in an exempt scenario and fail anywhere else; L3 after L6 never passes', () => {
    const t = tx(L1, L2, L6, L4, L5);
    expect(structuralViolations([t], 'swap-delta')).toEqual([]);
    expect(structuralViolations([t], 'scenario-a-card-refund')).toEqual([]);
    expect(structuralViolations([t], 'paid-commit')).toHaveLength(2);
    expect(structuralViolations([t])).toHaveLength(2);
    expect(structuralViolations([tx(L1, L2, L6, L3)], 'swap-delta')[0]).toMatch(
      /L3 at statement #4 after L6/,
    );
  });
  it('CONTROL (M-1) a transaction WITHOUT L0 is judged too: L6 while holding L4 / L5 fails, L2 after L6 fails', () => {
    const found = structuralViolations([dflt(L1, L2, L4, L6)]);
    expect(found).toEqual([
      'tx #0 (DEFAULT): L6 at statement #4 taken while holding L4 (statement #3) outside L0: an AB-BA with the L6 -> L4 commits',
    ]);
    expect(structuralViolations([dflt(L1, L2, L6, st(L2.sql, ['other']))])).toHaveLength(1);
    expect(structuralViolations([dflt(L1, L2, L4, L5)])).toEqual([]);
    // under L0 the same L4 -> L6 order is the ratified one
    expect(structuralViolations([tx(L1, L2, L4, L6)])).toEqual([]);
  });
  it('CONTROL (M-6) statements on more than one connection are named; a non-COMMERCE transaction needs no L0 prelude', () => {
    expect(structuralViolations([{ ...tx(L1), connections: 2 }])).toEqual([
      'tx #0 (COMMERCE): statements went out on 2 connections: a query inside the unit of work bypassed the transaction handle',
    ]);
    expect(structuralViolations([dflt(L1)])).toEqual([]);
  });

  const stmt = (sql: string): TracedTx['statements'][number] => st(sql);
  const run = (n: number, ...sqls: string[]): TracedTx =>
    tx(...Array.from({ length: n }, () => sqls.map(stmt)).flat());
  const entry = (match: string) => ({ match, perItem: 1, why: 'control' });
  const budget = (growth: ReturnType<typeof entry>[]) => ({ maxStatementsPerTx: 99, maxTxs: 9, growth });
  const A = 'insert into commerce.order_item (id) values ($1)';
  const B = 'insert into commerce.order_hold (id) values ($1)';
  it('CONTROL: an un-named per-item statement fails, a named one passes, and swapping one growing statement for another fails', () => {
    const at = (n: number, ...q: string[]) => ({ items: n, txs: [run(n, ...q)] });
    expect(growthViolations(at(2, A), at(8, A), budget([entry('insert into commerce.order_item')]))).toEqual(
      [],
    );
    const unnamed = growthViolations(
      at(2, A, B),
      at(8, A, B),
      budget([entry('insert into commerce.order_item')]),
    );
    expect(unnamed).toHaveLength(1);
    expect(unnamed[0]).toMatch(/N\+1: \+6 x insert into commerce\.order_hold/);
    const swapped = growthViolations(at(2, B), at(8, B), budget([entry('insert into commerce.order_item')]));
    expect(swapped).toHaveLength(1);
    expect(swapped[0]).toMatch(/N\+1: \+6 x insert into commerce\.order_hold/);
    const tooMany = growthViolations(
      at(2, A, A),
      at(8, A, A),
      budget([entry('insert into commerce.order_item')]),
    );
    expect(tooMany[0]).toMatch(/"insert into commerce.order_item" grew by 12 for 6 added items, allowed 6/);
  });
  it('a growing parameter list or OR chain is one shape, not growth', () => {
    expect(shapeOf('select 1 from t where id in ($1, $2, $3)')).toBe(
      shapeOf('select 1 from t where id in ($1, $2)'),
    );
    expect(shapeOf('select 1 from t where (a = $1 and b = $2) or (a = $3 and b = $4)')).toBe(
      shapeOf('select 1 from t where (a = $1 and b = $2) or (a = $3 and b = $4) or (a = $5 and b = $6)'),
    );
  });
});

describe('[ADR-S-T8-14] the committed baselines', () => {
  const load = (scenario: string) => {
    const b = readBaseline(scenario);
    if (b === undefined) throw new Error(`baseline ${scenario} is missing`);
    return b;
  };
  const clone = (b: ReturnType<typeof load>) =>
    JSON.parse(JSON.stringify(b)) as {
      scenario: string;
      txs: Array<{ cls: string; statements: string[] }>;
      otherMoneyTxs: Array<{ cls: string; statements: string[] }>;
    };

  it('compare clean against themselves', () => {
    for (const s of ALL) expect(baselineViolations(load(s), load(s))).toEqual([]);
  });

  it('are themselves lock-order clean, money-touching DEFAULT transactions included (the campaign leaf is not checked here: a baseline carries no parameter values)', () => {
    for (const s of ALL) {
      const b = load(s);
      const traced: TracedTx[] = [...b.txs, ...b.otherMoneyTxs].map((t) => ({
        cls: t.cls as TracedTx['cls'],
        label: undefined,
        vendorCalls: [],
        connections: 1,
        statements: t.statements.map((text, i) => ({
          sql: i === 0 && t.cls === 'COMMERCE' ? L0_ACQUIRE_SQL : text.slice(text.indexOf('| ') + 2),
          prelude: i === 0,
          params: [],
        })),
      }));
      expect(structuralViolations(traced, s), s).toEqual([]);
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
      /^scenario paid-commit \(COMMERCE\): a COMMERCE transaction differs from its baseline at statement #12/,
    );
  });

  it('CONTROL: two swapped statements in one transaction are named', () => {
    const mutated = clone(load('paid-commit'));
    const list = mutated.txs[0]?.statements ?? [];
    [list[16], list[17]] = [list[17] as string, list[16] as string];
    const found = baselineViolations(load('paid-commit'), mutated);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^scenario paid-commit \(COMMERCE\): .* at statement #16/);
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
    expect(found[0]).toMatch(/^scenario order-create \(COMMERCE\): .*differs from its baseline/);
  });

  it('a missing or extra whole transaction is named too', () => {
    const mutated = clone(load('order-create'));
    mutated.txs.pop();
    expect(baselineViolations(load('order-create'), mutated)[0]).toMatch(
      /^scenario order-create \(COMMERCE\): a baseline transaction is gone/,
    );
    expect(toBaseline('x', [])).toEqual({ scenario: 'x', txs: [], otherMoneyTxs: [] });
  });
});
