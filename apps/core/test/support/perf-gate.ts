/**
 * THE harness of every wall-clock assertion in the integration suite. A default `pnpm test:it` asserts behaviour only: a latency bound measured on a shared,
 * loaded host (the CI runner, a laptop running Docker) fails for reasons that are not defects. The timing assertions run only under `PERF_GATE=1`, which first
 * proves the host is quiet; a host that is not quiet refuses to measure (`PerfHostNotQuietError`, a loud PERF_INCONCLUSIVE) instead of producing a number that could
 * be mistaken for either a pass or a regression.
 *
 *   PERF_GATE=1 pnpm exec vitest run --project it apps/core/test/t5-wf02.it.ts
 */
export const PERF_GATE = process.env['PERF_GATE'] === '1';

/** Spread of the CPU probe above which the host is shared: the slowest of the samples may cost at most this multiple of the fastest. */
export const MAX_CPU_SPREAD = 1.35;
/** p95 of a trivial database round trip above which the host (or the container) is busy. */
export const MAX_ROUND_TRIP_P95_MS = 15;

export interface HostProbe {
  /** Wall time of each identical fixed-work CPU sample, in ms. */
  readonly cpuSamplesMs: readonly number[];
  /** Wall time of each trivial round trip, in ms. */
  readonly roundTripsMs: readonly number[];
}

export class PerfHostNotQuietError extends Error {
  override readonly name = 'PerfHostNotQuietError';
}

const quantile = (values: readonly number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
};

/** Pure verdict over a probe: `null` when the host is quiet, otherwise the reason. */
export function hostNoise(probe: HostProbe): string | null {
  const fastest = Math.min(...probe.cpuSamplesMs);
  const slowest = Math.max(...probe.cpuSamplesMs);
  if (!(fastest > 0) || !Number.isFinite(slowest)) return 'the CPU probe produced no usable samples';
  const spread = slowest / fastest;
  if (spread > MAX_CPU_SPREAD)
    return `CPU samples vary ${spread.toFixed(2)}x (fastest ${fastest.toFixed(1)} ms, slowest ${slowest.toFixed(1)} ms; limit ${MAX_CPU_SPREAD}x)`;
  const p95 = quantile(probe.roundTripsMs, 0.95);
  if (!(p95 <= MAX_ROUND_TRIP_P95_MS))
    return `database round trip p95 is ${p95.toFixed(1)} ms (limit ${MAX_ROUND_TRIP_P95_MS} ms)`;
  return null;
}

function spin(): number {
  const t0 = performance.now();
  let x = 0;
  for (let i = 0; i < 4_000_000; i += 1) x = (x + Math.sqrt(i)) % 1_000_003;
  if (x < 0) throw new Error('unreachable: keeps the loop live');
  return performance.now() - t0;
}

export async function probeHost(roundTrip: () => Promise<unknown>): Promise<HostProbe> {
  spin(); // JIT warm-up, not sampled
  const cpuSamplesMs = Array.from({ length: 8 }, spin);
  const roundTripsMs: number[] = [];
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    await roundTrip();
    roundTripsMs.push(performance.now() - t0);
  }
  return { cpuSamplesMs, roundTripsMs };
}

/** Call at the top of a PERF_GATE-only measurement: throws {@link PerfHostNotQuietError} when the host is noisy. */
export async function assertQuietHost(roundTrip: () => Promise<unknown>): Promise<void> {
  const reason = hostNoise(await probeHost(roundTrip));
  if (reason !== null)
    throw new PerfHostNotQuietError(
      `PERF_INCONCLUSIVE: the host is not quiet (${reason}); rerun the gate on an idle machine`,
    );
}
