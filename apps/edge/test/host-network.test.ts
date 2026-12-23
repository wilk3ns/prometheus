import { describe, expect, it } from 'vitest';
import { hostNetworkSettled, hostNetworkSnapshot } from './support/host-network.js';

/** A host whose snapshot at time t is `at(t)`, on a clock only `sleep` moves. */
const host = (at: (t: number) => string) => {
  let t = 0;
  return {
    elapsed: () => t,
    options: {
      quietMs: 3_000,
      pollMs: 100,
      deadlineMs: 30_000,
      snapshot: () => at(t),
      now: () => t,
      sleep: (ms: number) => {
        t += ms;
        return Promise.resolve();
      },
    },
  };
};

describe('[ADR-S-T8-04] the browser image test navigates only on a settled host network', () => {
  it('a quiet host settles after the quiet window', async () => {
    const h = host(() => 'same');
    await hostNetworkSettled(h.options);
    expect(h.elapsed()).toBe(3_000);
  });

  it('an address that becomes usable 1.9 s after the start restarts the window; control: a 1 s window would have let the browser go before it', async () => {
    const late = (t: number): string => (t < 1_900 ? 'tentative' : 'usable');
    const h = host(late);
    await hostNetworkSettled(h.options);
    expect(h.elapsed()).toBe(4_900);
    const short = host(late);
    await hostNetworkSettled({ ...short.options, quietMs: 1_000 });
    expect(short.elapsed()).toBeLessThan(1_900);
  });

  it('a network that never settles fails with its last state, it does not go on', async () => {
    const h = host((t) => `state-${String(t)}`);
    await expect(hostNetworkSettled(h.options)).rejects.toThrow(/did not settle in 30000 ms: state-/);
  });

  it('the real snapshot of an unchanged host is stable text', () => {
    expect(hostNetworkSnapshot()).toContain('127.0.0.1');
  });
});
