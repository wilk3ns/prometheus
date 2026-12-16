import { PRODUCTION_WEBHOOK_AWAIT_MAX_MS } from '@prometheus/config';
import { CLOSE_RESERVE_MS, DRAIN_DEADLINE_MS } from '@prometheus/serve';
import { describe, expect, it } from 'vitest';
import { SETTLEMENT_DRAIN_MS } from '../src/composition/commerce.js';

/**
 * [T8-P5c, R1 early read M-8 rest] the settlement driver's own drain wait (`drainMs`) and the second `driver.stop()` inside `runtime.close()` must fit inside the 20 s process deadline. The managed
 * server cuts `stopClaiming` at `DRAIN_DEADLINE_MS - CLOSE_RESERVE_MS`; the driver's wait has to END before that cut, or the second `stop()` waits again after the first was abandoned.
 */
describe("[T8-P5c] the settlement driver's drain nests inside the process deadline", () => {
  const stopClaimingBudget = DRAIN_DEADLINE_MS - CLOSE_RESERVE_MS;

  it("the driver's wait ends before the budget the server gives stopClaiming, which ends before the process deadline", () => {
    expect(SETTLEMENT_DRAIN_MS).toBeLessThan(stopClaimingBudget);
    expect(stopClaimingBudget).toBeLessThan(DRAIN_DEADLINE_MS);
    expect(SETTLEMENT_DRAIN_MS).toBeGreaterThan(0);
  });

  it('control: the old fixed 20 s wait does NOT nest (it is the whole process deadline, and the second stop() could add 20 s more)', () => {
    const oldDrainMs = 20_000;
    expect(oldDrainMs).not.toBeLessThan(stopClaimingBudget);
    expect(oldDrainMs + oldDrainMs).toBeGreaterThan(DRAIN_DEADLINE_MS);
  });

  it('[M-8] a production webhook await ends before the budget the drain gives stopClaiming (so an in-flight webhook is not cut at the hard exit)', () => {
    expect(PRODUCTION_WEBHOOK_AWAIT_MAX_MS).toBeLessThan(stopClaimingBudget);
    // control: the dev ceiling (30 s) does not fit, which is why a production profile refuses it
    expect(30_000).toBeGreaterThan(stopClaimingBudget);
  });
});
