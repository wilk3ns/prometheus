import { describe, expect, it } from 'vitest';
import { serveRequestLoops } from '../src/ops/serve-loops.js';

/**
 * [T6-M-C2b][review C2 N-3] a stop never waits for a season build without bound: the wait is capped, the exit is logged, and the run is left to the abandon sweep.
 * (The loops themselves are proved over real rows in `serve-loops.it.ts`.)
 */
function run(settled: () => Promise<void>, grace: number) {
  const controller = new AbortController();
  const logs: Record<string, unknown>[] = [];
  const done = serveRequestLoops({
    inbox: { tick: () => Promise.resolve() },
    runs: { poll: () => Promise.resolve(), settled },
    signal: controller.signal,
    intervalMs: 5,
    shutdownGraceMs: grace,
    log: (e) => void logs.push(e),
  });
  setTimeout(() => controller.abort(), 20);
  return { done, logs };
}

describe('[T6-M-C2b][review C2 N-3] serve-requests shutdown', () => {
  it('a run that never ends does not block the exit past the grace; a P1 says it was left to the sweep', async () => {
    const started = Date.now();
    const { done, logs } = run(() => new Promise<void>(() => undefined), 80);
    await done;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(logs).toEqual([{ event: 'WIKI_RUNS_LEFT_TO_ABANDON_SWEEP', severity: 'P1', grace_ms: 80 }]);
  });

  it('CONTROL: runs that settle inside the grace are awaited and nothing is logged', async () => {
    let finished = false;
    const { done, logs } = run(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            finished = true;
            resolve();
          }, 60),
        ),
      5_000,
    );
    await done;
    expect(finished).toBe(true);
    expect(logs).toEqual([]);
  });
});
