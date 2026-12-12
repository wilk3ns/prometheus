import { describe, expect, it } from 'vitest';
import { MAX_CPU_SPREAD, MAX_ROUND_TRIP_P95_MS, assertQuietHost, hostNoise } from './support/perf-gate.js';

/** [T6-M-C3][M-8, carry M-9] the PERF_GATE=1 harness: a quiet host measures, a noisy one refuses with PERF_INCONCLUSIVE. */
describe('[T6-M-C3][perf-gate] quiet-host precheck', () => {
  const quiet = {
    cpuSamplesMs: [40, 41, 40.5, 42, 40, 41, 40, 43],
    roundTripsMs: Array<number>(30).fill(1.2),
  };

  it('a steady CPU and a fast round trip are quiet', () => {
    expect(hostNoise(quiet)).toBeNull();
  });

  it('CONTROL: one stolen CPU sample (the slowest > the limit x the fastest) is noise', () => {
    const noisy = { ...quiet, cpuSamplesMs: [40, 41, 40.5, 42, 40, 41, 40, 40 * MAX_CPU_SPREAD + 1] };
    expect(hostNoise(noisy)).toMatch(/CPU samples vary/);
  });

  it('CONTROL: a slow database round trip is noise, a single slow one among 30 is not (p95)', () => {
    const slow = { ...quiet, roundTripsMs: Array<number>(30).fill(MAX_ROUND_TRIP_P95_MS + 5) };
    expect(hostNoise(slow)).toMatch(/round trip p95/);
    const oneSlow = { ...quiet, roundTripsMs: [...Array<number>(29).fill(1), 500] };
    expect(hostNoise(oneSlow)).toBeNull();
  });

  it('a probe with no usable samples is refused, never read as quiet', () => {
    expect(hostNoise({ cpuSamplesMs: [], roundTripsMs: [] })).toMatch(/no usable samples/);
  });

  it('assertQuietHost measures a real probe and either passes or throws PERF_INCONCLUSIVE (never anything else)', async () => {
    await assertQuietHost(() => Promise.resolve()).then(
      () => undefined,
      (error: unknown) => expect((error as Error).message).toMatch(/^PERF_INCONCLUSIVE/),
    );
  });
});
