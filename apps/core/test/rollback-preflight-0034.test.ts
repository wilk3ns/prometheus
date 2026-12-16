import { describe, expect, it } from 'vitest';
import { runPreflight } from '../../../scripts/db-rollback-preflights.mjs';

/**
 * [ENG-T8 P2, A1 H-2] the 0034 down drops `ops.deployment_marker`, the durable fact "a rehearsal ever ran in this database". Its preflight refuses the rollback once the marker is set,
 * unless the database is a scratch one (`_it`, `_migcheck`). A fake query function stands in for the database: the check reads one count.
 */
const V0034 = '2026121900034';
const marker = (set: boolean) => (): string => (set ? '1' : '0');

describe('[ENG-T8 P2] the 0034 rollback preflight', () => {
  it('refuses a real database whose marker says a rehearsal ran, with the closed code and no data', () => {
    expect(runPreflight(marker(true), 'prometheus', V0034)).toEqual({
      code: 'ROLLBACK_PREFLIGHT_0034_REHEARSAL_MARKER_SET',
      detail: expect.stringContaining('rehearsal_ever is true') as string,
    });
  });
  it('CONTROL: allows the same database while the marker is unset, and a scratch database even with it set', () => {
    expect(runPreflight(marker(false), 'prometheus', V0034)).toBeUndefined();
    expect(runPreflight(marker(true), 'prometheus_it', V0034)).toBeUndefined();
    expect(runPreflight(marker(true), 'prometheus_migcheck', V0034)).toBeUndefined();
    expect(runPreflight(marker(true), 'prometheus_t8_migcheck_at0033', V0034)).toBeUndefined();
  });
});
