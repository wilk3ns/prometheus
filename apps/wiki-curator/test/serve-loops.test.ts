import { describe, expect, it } from 'vitest';
import {
  SERVE_LOOPS,
  serveLoops,
  serveRequestLoops,
  type ServeLoop,
  type ServeLoopName,
} from '../src/ops/serve-loops.js';

const idle = (): Promise<void> => Promise.resolve();
const quick: ServeLoop = { pass: idle, intervalMs: 5 };

/**
 * [T6-M-C2b][review C2 N-3] a stop never waits for a season build without bound: the wait is capped, the exit is logged, and the run is left to the abandon sweep.
 * (The loops themselves are proved over real rows in `serve-loops.it.ts` and `serve-verification.it.ts`.)
 */
function run(settled: () => Promise<void>, grace: number) {
  const controller = new AbortController();
  const logs: Record<string, unknown>[] = [];
  const done = serveRequestLoops({
    loops: { inbox: quick, runs: quick, verify: quick },
    settled,
    signal: controller.signal,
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

  it('[ENG-T8 P17.2b] at the real intervals a stop ends all three loops at once, also the one that sleeps for 10 s between passes', async () => {
    const stop = new AbortController();
    const passes: ServeLoopName[] = [];
    const pass = (name: ServeLoopName) => (): Promise<void> => Promise.resolve(void passes.push(name));
    const done = serveRequestLoops({
      loops: serveLoops({
        processor: { tick: pass('inbox') },
        executor: { poll: pass('runs') },
        verify: { tick: pass('verify') },
      }),
      settled: idle,
      signal: stop.signal,
      log: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 50)); // every loop has done its first pass and sleeps
    expect([...passes].sort()).toEqual([...SERVE_LOOPS].sort());
    const stopped = Date.now();
    stop.abort();
    await done;
    expect(Date.now() - stopped).toBeLessThan(1_000);
  });
});

describe('[ENG-T8 P17.2b] a loop cannot be forgotten', () => {
  it('CONTROL at compile time: serving without the verify loop (the shape of a564f601) does not compile', () => {
    const forgetful = (signal: AbortSignal): Promise<void> =>
      serveRequestLoops({
        // @ts-expect-error `verify` is missing: remove this line and `pnpm typecheck` names it
        loops: { inbox: quick, runs: quick },
        settled: idle,
        signal,
        log: () => undefined,
      });
    expect(forgetful).toBeTypeOf('function');
  });

  it('a loop that fails is logged by its name and does not end the others', async () => {
    const stop = new AbortController();
    const logs: Record<string, unknown>[] = [];
    let inbox = 0;
    await serveRequestLoops({
      loops: {
        inbox: {
          pass: () => {
            inbox += 1;
            if (inbox === 5) stop.abort();
            return Promise.resolve();
          },
          intervalMs: 1,
        },
        runs: quick,
        verify: { pass: () => Promise.reject(new TypeError('database gone')), intervalMs: 1 },
      },
      settled: idle,
      signal: stop.signal,
      log: (e) => void logs.push(e),
    });
    expect(logs[0]).toEqual({
      event: 'WIKI_REQUEST_TICK_FAILED',
      severity: 'P1',
      loop: 'verify',
      error: 'TypeError',
    });
    expect(inbox).toBe(5);
  });
});
