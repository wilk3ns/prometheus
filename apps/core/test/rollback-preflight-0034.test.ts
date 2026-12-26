import { describe, expect, it } from 'vitest';
import { assertMayRollBack0034, runPreflight } from '../../../scripts/db-rollback-preflights.mjs';

/**
 * [ENG-T8 P2, A1 H-2, reviewer P2 N-1] the 0034 down drops `ops.deployment_marker`, the durable fact "a rehearsal ever ran in this database"; the 0035 down drops the erasure ledger. Each
 * preflight refuses once that state exists, unless the database is a scratch one: an `_it` / `_migcheck` NAME and no order. A fake query function answers by the SQL it is given.
 */
const V0034 = '2026121900034';
const fake =
  (state: { marker?: boolean; orders?: number }) =>
  (_db: string, text: string): string => {
    if (text.includes('commerce."order"')) return String(state.orders ?? 0);
    if (text.includes('ops.deployment_marker')) return state.marker === true ? '1' : '0';
    throw new Error(`unexpected statement: ${text}`);
  };

describe('[ENG-T8 P2] the 0034 rollback preflight', () => {
  it('refuses a real database whose marker says a rehearsal ran, with the closed code and no data', () => {
    expect(runPreflight(fake({ marker: true }), 'prometheus', V0034)).toEqual({
      code: 'ROLLBACK_PREFLIGHT_0034_REHEARSAL_MARKER_SET',
      detail: expect.stringContaining('rehearsal_ever is true') as string,
    });
  });
  it('CONTROL: allows the same database while the marker is unset, and an empty scratch database even with it set', () => {
    expect(runPreflight(fake({}), 'prometheus', V0034)).toBeUndefined();
    expect(runPreflight(fake({ marker: true }), 'prometheus_it', V0034)).toBeUndefined();
    expect(runPreflight(fake({ marker: true }), 'prometheus_migcheck', V0034)).toBeUndefined();
    expect(runPreflight(fake({ marker: true }), 'prometheus_t8_migcheck_at0033', V0034)).toBeUndefined();
  });
  it('N-1: a name alone is not enough: a scratch-named database that holds an order is a real one and is refused', () => {
    expect(runPreflight(fake({ marker: true, orders: 3 }), 'prometheus_it', V0034)?.code).toBe(
      'ROLLBACK_PREFLIGHT_0034_REHEARSAL_MARKER_SET',
    );
  });
});

describe('[ENG-T8 P2] a rollback of 0034 refuses the shared dev Postgres', () => {
  it('refuses with no PG_CONTAINER (the compose Postgres), unless CI or the explicit override is set', () => {
    expect(() => assertMayRollBack0034({})).toThrow(/ROLLBACK_0034_ON_SHARED_CLUSTER/);
    expect(() => assertMayRollBack0034({ PG_CONTAINER: '' })).toThrow(/ROLLBACK_0034_ON_SHARED_CLUSTER/);
    expect(() => assertMayRollBack0034({ CI: 'false' })).toThrow(/ROLLBACK_0034_ON_SHARED_CLUSTER/);
  });
  it('CONTROL: a named throwaway container, a CI runner and the override each pass', () => {
    expect(() => assertMayRollBack0034({ PG_CONTAINER: 'prometheus-probe-pg' })).not.toThrow();
    expect(() => assertMayRollBack0034({ CI: 'true' })).not.toThrow();
    expect(() => assertMayRollBack0034({ ALLOW_SHARED_ROLE_ROLLBACK: '1' })).not.toThrow();
  });
});
