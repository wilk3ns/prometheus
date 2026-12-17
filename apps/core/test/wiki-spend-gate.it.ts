import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';

/**
 * [ENG-T8 P8a, ADR-S-T8-12 / F-8 / A1 M-9][guardrails: G8 the Wiki's rolling 24 h AI spend cap of USD 100 counts what was BOOKED, not only what was reserved]
 * the truth table of `econ.wiki_spend_gate()` (0036) over the REAL database. Every case runs inside ONE `DO` block that reads the gate, adds its rows, reads the gate again and aborts with
 * the measured delta, so no row survives (the cost ledger is write-once) and the rows other tests left in the window cancel out.
 */
describe('[ENG-T8 P8a][F-8] econ.wiki_spend_gate: per call key GREATEST(reserved, booked), plus ledger rows without a budget row', () => {
  const key = (p: string): string => `${p}${randomUUID().slice(0, 8)}`;
  const ledgerRow = (
    callKey: string | null,
    subsystem: string,
    usd: number | string,
    basis: 'MEASURED' | 'RESERVATION',
    age = '0 seconds',
  ): string =>
    `INSERT INTO econ.ai_usage_ledger (id, idempotency_key, call_key, subsystem, route, provider, family, model_or_sku, prompt_id, prompt_version, prompt_hash, estimated_cost_usd, outcome, cost_basis, created_at)
     VALUES ('${randomUUID()}', '${randomUUID()}', ${callKey === null ? 'NULL' : `'${callKey}'`}, '${subsystem}', 'r', 'openai', 'openai-gpt', 'm', 'p', '1', '${'a'.repeat(64)}', ${usd}, 'OK', '${basis}', now() - interval '${age}')`;
  const budgetRow = (callKey: string, cap: number, reserved: number, age = '0 seconds'): string =>
    `INSERT INTO econ.call_budget (call_key, route, cap_usd, reserved_usd, created_at) VALUES ('${callKey}', 'r', ${cap}, ${reserved}, now() - interval '${age}')`;

  /** The change of `spent_usd` the statements cause, exact to the micro-dollar. */
  const delta = (...statements: string[]): number => {
    let message = '';
    try {
      adminSql(
        `DO $x$ DECLARE a numeric; b numeric; BEGIN
           SELECT spent_usd INTO a FROM econ.wiki_spend_gate();
           ${statements.map((s) => `${s};`).join('\n           ')}
           SELECT spent_usd INTO b FROM econ.wiki_spend_gate();
           RAISE EXCEPTION 'DELTA=%', b - a;
         END $x$`,
      );
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    const m = /DELTA=(-?[0-9.]+)/.exec(message);
    if (m === null) throw new Error(`the gate probe failed: ${message}`);
    return Number(m[1]);
  };

  it('an empty window changes nothing (CONTROL)', () => {
    expect(delta('PERFORM 1')).toBe(0);
  });

  it('a reservation only (reserved 2, nothing booked) counts the reservation', () => {
    const k = key('baseline:tt-res-');
    expect(delta(budgetRow(k, 5, 2))).toBe(2);
  });

  it('a measured row only (reserved 0, ledger 2.5) counts the ledger', () => {
    const k = key('baseline:tt-meas-');
    expect(delta(budgetRow(k, 5, 0), ledgerRow(k, 'WIKI_BASELINE', 2.5, 'MEASURED'))).toBe(2.5);
  });

  it('never reserved + booked: reserved 2 with a ledger of 2 is 2, not 4', () => {
    const k = key('verify:tt-dbl-');
    expect(delta(budgetRow(k, 5, 2), ledgerRow(k, 'WIKI_DEEP_VERIFY', 2, 'MEASURED'))).toBe(2);
  });

  it('a hedge winner (MEASURED 1.2) and its lost loser (RESERVATION 0.8) are one call that cost 2.0, although the budget row was reconciled to 1.2', () => {
    const k = key('baseline:tt-hedge-');
    expect(
      delta(
        budgetRow(k, 5, 1.2),
        ledgerRow(k, 'WIKI_BASELINE', 1.2, 'MEASURED'),
        ledgerRow(k, 'WIKI_BASELINE', 0.8, 'RESERVATION'),
      ),
    ).toBe(2);
  });

  it('a budget row clamped at its cap (reserved 3 = cap) with 4.2 booked counts 4.2: the overspend the clamp hid', () => {
    const k = key('verify:tt-clamp-');
    expect(delta(budgetRow(k, 3, 3), ledgerRow(k, 'WIKI_DEEP_VERIFY', 4.2, 'MEASURED'))).toBe(4.2);
  });

  it('ledger rows of the two Wiki subsystems with NO budget row count, including a NULL call key; another subsystem does not', () => {
    expect(delta(ledgerRow(key('baseline:tt-orphan-'), 'WIKI_BASELINE', 1.5, 'MEASURED'))).toBe(1.5);
    expect(delta(ledgerRow(null, 'WIKI_DEEP_VERIFY', 0.5, 'MEASURED'))).toBe(0.5);
    expect(
      delta(ledgerRow(key('voice:tt-'), 'VOICE', 9, 'MEASURED'), ledgerRow(null, 'MATCHING', 9, 'MEASURED')),
    ).toBe(0);
  });

  it("a budget row of another family (no baseline:/verify: prefix) is not the Wiki's, even with a Wiki-subsystem ledger row against it", () => {
    const k = key('intake:tt-');
    expect(delta(budgetRow(k, 9, 5))).toBe(0);
    // [M-7] its ledger row has a budget row the budgeted arm does not take (another family): the dollar is counted once, as a ledger row without a taken budget row
    expect(delta(budgetRow(k, 9, 0), ledgerRow(k, 'WIKI_BASELINE', 4, 'MEASURED'))).toBe(4);
  });

  it('rows older than 24 h are outside the window (budget row and ledger row alike)', () => {
    const k = key('baseline:tt-old-');
    expect(
      delta(budgetRow(k, 5, 2, '25 hours'), ledgerRow(k, 'WIKI_BASELINE', 2, 'MEASURED', '25 hours')),
    ).toBe(0);
    expect(delta(ledgerRow(key('baseline:tt-old-orphan-'), 'WIKI_BASELINE', 3, 'MEASURED', '25 hours'))).toBe(
      0,
    );
    // CONTROL at 23 h
    expect(delta(ledgerRow(key('baseline:tt-in-orphan-'), 'WIKI_BASELINE', 3, 'MEASURED', '23 hours'))).toBe(
      3,
    );
  });

  it('[M-7] a call whose budget row is 25 h old but whose ledger rows are 1 h old is counted once (it was in neither arm before)', () => {
    const k = key('baseline:tt-stale-budget-');
    expect(
      delta(budgetRow(k, 5, 2, '25 hours'), ledgerRow(k, 'WIKI_BASELINE', 1.5, 'MEASURED', '1 hour')),
    ).toBe(1.5);
    // CONTROL: the same call with a budget row inside the window is counted once too (greatest, not the sum)
    const k2 = key('baseline:tt-fresh-budget-');
    expect(
      delta(budgetRow(k2, 5, 2, '1 hour'), ledgerRow(k2, 'WIKI_BASELINE', 1.5, 'MEASURED', '1 hour')),
    ).toBe(2);
  });

  it('[M-7] the 24 h edge is strict: a ledger row exactly 24 h old is outside, one a minute younger is inside', () => {
    expect(delta(ledgerRow(key('baseline:tt-edge-out-'), 'WIKI_BASELINE', 2, 'MEASURED', '24 hours'))).toBe(
      0,
    );
    expect(
      delta(ledgerRow(key('baseline:tt-edge-in-'), 'WIKI_BASELINE', 2, 'MEASURED', '23 hours 59 minutes')),
    ).toBe(2);
  });

  /** The gate's answer after `statements`, with the pause switch and the CB-06 breaker set as the test says (rolled back with everything else). */
  const gate = (
    state: { paused: boolean; breaker: 'GREEN' | 'RED' },
    topUp: boolean,
  ): { open: string; reason: string; spent: number; cap: number; before: number } => {
    let message = '';
    try {
      adminSql(
        `DO $x$ DECLARE r record; a record; BEGIN
           SET LOCAL session_replication_role = replica;
           UPDATE ops.system_feature_flag SET enabled = ${state.paused} WHERE flag_key = 'scale_pause';
           UPDATE econ.breaker_state SET state = '${state.breaker}', tripped_at = CASE WHEN '${state.breaker}' = 'GREEN' THEN NULL ELSE now() END WHERE breaker_id = 'CB-06';
           SELECT * INTO a FROM econ.wiki_spend_gate();
           IF a.spent_usd >= 100 THEN RAISE EXCEPTION 'PRECONDITION spent already %', a.spent_usd; END IF;
           ${topUp ? ledgerRow(null, 'WIKI_BASELINE', '(100 - a.spent_usd)', 'MEASURED') : ledgerRow(null, 'WIKI_BASELINE', '(100 - a.spent_usd - 0.000001)', 'MEASURED')};
           SELECT * INTO r FROM econ.wiki_spend_gate();
           RAISE EXCEPTION 'GATE=%|%|%|%|%', r.open, r.reason, r.spent_usd, r.cap_usd, a.spent_usd;
         END $x$`,
      );
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    const m = /GATE=(\w+)\|(\w+)\|([0-9.]+)\|([0-9.]+)\|([0-9.]+)/.exec(message);
    if (m === null) throw new Error(`the gate probe failed: ${message}`);
    return {
      open: m[1] ?? '',
      reason: m[2] ?? '',
      spent: Number(m[3]),
      cap: Number(m[4]),
      before: Number(m[5]),
    };
  };

  it('[M-7] with the switches set by the test itself (not whatever the cluster holds): OPEN one micro-dollar under the cap, WIKI_SPEND_CAP at the cap, SCALE_PAUSED over everything', () => {
    const under = gate({ paused: false, breaker: 'GREEN' }, false);
    expect([under.open, under.reason, under.cap]).toEqual(['t', 'OPEN', 100]);
    expect(under.spent).toBeCloseTo(99.999999, 6);
    const at = gate({ paused: false, breaker: 'GREEN' }, true);
    expect([at.open, at.reason, at.spent, at.cap]).toEqual(['f', 'WIKI_SPEND_CAP', 100, 100]);
    const paused = gate({ paused: true, breaker: 'GREEN' }, true);
    expect([paused.open, paused.reason]).toEqual(['f', 'SCALE_PAUSED']);
    const red = gate({ paused: false, breaker: 'RED' }, false);
    expect([red.open, red.reason]).toEqual(['f', 'SCALE_PAUSED']);
  });
});
