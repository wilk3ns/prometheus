import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { completedAccount, openHarness, type Harness } from './support/core-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-G5][consult-2 Q5] The one-off `503 contention: retry` of 6 parallel signups was the zero-backoff serializable
 * retry of `completeProfile`. Probe: loops of 8 parallel completed accounts must never 503 with the jittered default
 * backoff (the failing control, `backoffMs: 0`, lives in packages/db/test/serializable-backoff.it.ts).
 */
describe('[T4-G5] parallel signup burst', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('30 loops of 8 parallel completed accounts: 0 failures, 0 TX_RETRIES_EXHAUSTED', async () => {
    const events = captureEvents();
    const failures: string[] = [];
    try {
      for (let loop = 0; loop < 30; loop += 1) {
        const results = await Promise.allSettled(
          Array.from({ length: 8 }, (_, i) => completedAccount(h, `burst-${loop}-${i}`)),
        );
        for (const r of results) if (r.status === 'rejected') failures.push(String(r.reason).slice(0, 160));
      }
    } finally {
      events.restore();
    }
    expect(failures).toEqual([]);
    expect(events.named('TX_RETRIES_EXHAUSTED')).toEqual([]);
  }, 300_000);
});
