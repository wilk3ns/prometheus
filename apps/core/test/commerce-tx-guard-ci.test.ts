import { describe, expect, it } from 'vitest';
import { BaselineUpdateInCiError, inCi, updatingBaselines } from './support/commerce-tx-guard.js';

/** [R3 M-1][ADR-S-T8-14] a green CI run can never be a baseline rewrite. */
describe('UPDATE_TRACE_BASELINES in CI', () => {
  it('is refused when CI or GITHUB_ACTIONS is set', () => {
    for (const ci of [{ CI: 'true' }, { CI: '1' }, { GITHUB_ACTIONS: 'true' }])
      expect(() => updatingBaselines({ UPDATE_TRACE_BASELINES: '1', ...ci }), JSON.stringify(ci)).toThrow(
        BaselineUpdateInCiError,
      );
  });

  it('CONTROL: allowed on a developer machine, and off without the variable (also in CI)', () => {
    expect(updatingBaselines({ UPDATE_TRACE_BASELINES: '1' })).toBe(true);
    expect(updatingBaselines({ UPDATE_TRACE_BASELINES: '1', CI: 'false' })).toBe(true);
    expect(updatingBaselines({})).toBe(false);
    expect(updatingBaselines({ CI: 'true' })).toBe(false);
    expect(updatingBaselines({ CI: 'true', UPDATE_TRACE_BASELINES: '0' })).toBe(false);
  });

  it('inCi reads the usual spellings', () => {
    expect(inCi({ CI: 'true' })).toBe(true);
    expect(inCi({ CI: '' })).toBe(false);
    expect(inCi({ CI: '0' })).toBe(false);
    expect(inCi({})).toBe(false);
  });
});
