import { describe, expect, it } from 'vitest';
import {
  VOICE_CALL_CEILING_USD,
  overspentCalls,
  voiceCallBreaches,
  type CallSpend,
} from '../src/modules/econ/index.js';

/**
 * [ENG-T8 P8a][guardrails: GR-CB-008 per-call voice ceiling USD 0.79; docs/09 per-call AI caps; WF-15] `AI_BUDGET_OVERSPEND` and `VOICE_CALL_BUDGET_BREACH` are P1 pages raised by WF-15 over measured ledger facts
 * (the router and the voice meter only logged them). One page per call key, no breaker moves, a failing read gives the claim back.
 */
const call = (callKey: string, bookedUsd: number, capUsd: number | null): CallSpend => ({
  callKey,
  bookedUsd,
  capUsd,
});

describe('[ENG-T8 P8a] the two per-call spend signals (pure)', () => {
  it("overspend: strictly above the cap of the key's own budget row; at the cap, below it, or without a row is not", () => {
    const calls = [
      call('b', 1.01, 1),
      call('a', 5, 2),
      call('at', 1, 1),
      call('under', 0.5, 1),
      call('norow', 99, null),
    ];
    expect(overspentCalls(calls)).toEqual([
      { callKey: 'a', bookedUsd: 5, limitUsd: 2 },
      { callKey: 'b', bookedUsd: 1.01, limitUsd: 1 },
    ]);
    expect(overspentCalls([])).toEqual([]);
  });
  it('voice breach: strictly above USD 0.79', () => {
    expect(VOICE_CALL_CEILING_USD).toBe(0.79);
    expect(
      voiceCallBreaches([call('v1', 0.79, null), call('v2', 0.7901, null), call('v0', 0.1, null)]),
    ).toEqual([{ callKey: 'v2', bookedUsd: 0.7901, limitUsd: 0.79 }]);
  });
});
