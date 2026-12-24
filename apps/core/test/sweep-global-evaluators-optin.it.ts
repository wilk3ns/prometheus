import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SWEEP_JOB_NAMES } from '../src/bootstrap.js';
import { openHarness, type Harness } from './support/core-it.js';
import { cb06State, scalePause, trippingRows, WF15_CLAIM_KEY } from './support/wf15-tripping-rows.js';

/**
 * [R1 cycle 2] The opt-in half of `sweep-global-evaluators.it.ts`: a file that NAMES the global evaluators (`sweepJobs`) gets them in `sweep()`, so the same rows trip CB-06 and its kill switch
 * (which proves the first file's rows would have tripped), and the sweep then carries every job of the production job table (`SWEEP_JOB_NAMES`, the type of that table).
 */
describe('[R1 cycle 2] a file that names WF-15 and the assertion auditor gets them from sweep()', () => {
  let restore: () => void;
  let h: Harness;

  beforeAll(async () => {
    restore = trippingRows();
    h = await openHarness({}, undefined, { sweepJobs: ['breakers', 'assertionAudit', 'curatorRejections'] });
  });

  afterAll(async () => {
    await h.close();
    restore();
  });

  it('the due claim and the tripping rows turn CB-06 RED and enable scale_pause through sweep(), and every production job is in the report', async () => {
    await h.runtime.adapters.rateLimit.endCooldown(WF15_CLAIM_KEY);
    const report = await h.runtime.sweep();
    expect(cb06State()).toBe('RED');
    expect(scalePause()).toBe('true|BREAKER');
    const reported = Object.keys(report);
    for (const job of SWEEP_JOB_NAMES)
      expect(reported.includes(job) || reported.includes(`${job}Error`), job).toBe(true);
  });
});
