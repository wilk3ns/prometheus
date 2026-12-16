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
    usd: number,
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
    // its ledger row has a budget row, so the orphan arm skips it and the budgeted arm does not take its prefix: the documented boundary
    expect(delta(budgetRow(k, 9, 0), ledgerRow(k, 'WIKI_BASELINE', 4, 'MEASURED'))).toBe(0);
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

  it('the answer closes at the USD 100 cap (WIKI_SPEND_CAP) once the booked spend reaches it, with the cap and the spent amount reported', () => {
    let message = '';
    try {
      adminSql(
        `DO $x$ DECLARE r record; a record; BEGIN
           SELECT * INTO a FROM econ.wiki_spend_gate();
           ${ledgerRow(null, 'WIKI_BASELINE', 100, 'MEASURED')};
           SELECT * INTO r FROM econ.wiki_spend_gate();
           RAISE EXCEPTION 'GATE=%|%|%|%', r.open, r.reason, r.cap_usd, a.reason;
         END $x$`,
      );
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    const m = /GATE=(\w+)\|(\w+)\|([0-9.]+)\|(\w+)/.exec(message);
    expect(m, message).not.toBeNull();
    expect(m?.[1]).toBe('f');
    // a switched-off cluster says SCALE_PAUSED before it says the cap; a running one says the cap
    expect(m?.[2]).toBe(m?.[4] === 'SCALE_PAUSED' ? 'SCALE_PAUSED' : 'WIKI_SPEND_CAP');
    expect(Number(m?.[3])).toBe(100);
  });
});
