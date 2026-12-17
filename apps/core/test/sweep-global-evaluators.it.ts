import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openHarness, type Harness } from './support/core-it.js';
import {
  cb06State,
  cleanBreakersAndKillSwitch,
  scalePause,
  trippingRows,
  WF15_CLAIM_KEY,
} from './support/wf15-tripping-rows.js';

/**
 * [R1 cycle 2][guardrails: a breaker is arithmetic over measured rows, WF-15 runs once per five minutes cluster-wide; the integration files share ONE database]
 * The full integration run failed two files that never mention a breaker (`t5-vault-erasure.it.ts`, `t6-telegram.it.ts`): both call `runtime.sweep()` for other jobs, and `sweep()` runs WF-15
 * too. Whichever file's `sweep()` came when the five-minute claim was due evaluated the real rows the dispute files had left and tripped CB-06 (and its kill switch `scale_pause`) INSIDE that file.
 *
 * The harness `sweep()` leaves the global evaluators out unless a file names them. This file is the failing control with the claim DUE and tripping rows present: before the change the second
 * test fails (CB-06 RED, `scale_pause` enabled by BREAKER, the global-state guard names this file); the first shows the rows ARE tripping rows. Its twin `sweep-global-evaluators-optin.it.ts`
 * shows that a file that names the job gets it (one harness per file: DBOS launches once per process).
 */
describe('[R1 cycle 2] a harness sweep() does not run the jobs that evaluate the whole database', () => {
  let restore: () => void;
  let h: Harness;

  beforeAll(async () => {
    restore = trippingRows();
    h = await openHarness();
  });

  afterAll(async () => {
    await h.close();
    restore();
  });

  it('CONTROL: the rows are tripping rows (WF-15 over the same database, run directly with its claim due, turns CB-06 RED and enables scale_pause)', async () => {
    await h.runtime.adapters.rateLimit.endCooldown(WF15_CLAIM_KEY);
    const report = await h.runtime.scheduled.breakers.run();
    expect(report.ran).toBe(true);
    expect(cb06State()).toBe('RED');
    expect(scalePause()).toBe('true|BREAKER');
    cleanBreakersAndKillSwitch();
  });

  it('with the claim DUE and the tripping rows present, h.runtime.sweep() runs neither WF-15 nor the assertion auditor, and leaves breakers and kill switches as they were', async () => {
    await h.runtime.adapters.rateLimit.endCooldown(WF15_CLAIM_KEY);
    const report = await h.runtime.sweep();
    expect(report).not.toHaveProperty('breakers');
    expect(report).not.toHaveProperty('assertionAudit');
    expect(report).toHaveProperty('voicePolicy');
    expect(cb06State()).toBe('GREEN');
    expect(scalePause()).toBe('false|SEED');
  });
});
