import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBackgroundJobs } from '@prometheus/serve';
import { coreJobs } from '../src/serve/core-jobs.js';
import { WATCH_JOB_DEADLINE_MS, WatchDeadlineError, withDeadline } from '../src/serve/watch-deadline.js';

/** [ENG-T8 P17.2][ARCHITECT-R5-C2 ruling (d)] A run of a watch job that hangs is a failure after 15 s, and the next one starts only when it has really ended. */
describe('[ENG-T8 P17.2] the deadline of the watch jobs', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Work that ends when told to, and counts how much of it runs at once. */
  function hanging() {
    const release: (() => void)[] = [];
    let running = 0;
    let started = 0;
    let most = 0;
    return {
      run: async (): Promise<void> => {
        started += 1;
        running += 1;
        most = Math.max(most, running);
        await new Promise<void>((resolve) => release.push(resolve));
        running -= 1;
      },
      release: (): void => release.splice(0).forEach((end) => end()),
      seen: () => ({ started, most }),
    };
  }

  it('a run that ends in time gives its result or its own error, and leaves no timer behind', async () => {
    expect(await withDeadline(() => Promise.resolve(7), 1_000)()).toBe(7);
    await expect(withDeadline(() => Promise.reject(new TypeError('x')), 1_000)()).rejects.toThrow(TypeError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails at the deadline and not before; until the work has ended every call fails at once and starts nothing; then it runs again', async () => {
    const work = hanging();
    const run = withDeadline(work.run, WATCH_JOB_DEADLINE_MS);
    let failed: unknown;
    const first = run().catch((error: unknown) => void (failed = error));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(failed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await first;
    expect(failed).toBeInstanceOf(WatchDeadlineError);
    await expect(run()).rejects.toBeInstanceOf(WatchDeadlineError);
    expect(work.seen()).toEqual({ started: 1, most: 1 });
    work.release();
    await vi.advanceTimersByTimeAsync(0);
    const second = run();
    expect(work.seen()).toEqual({ started: 2, most: 1 });
    work.release();
    await second;
  });

  /** 40 s of the real schedule over a watchdog that hangs from its first look: what was started, and what was logged. */
  async function schedule(
    jobOf: (work: ReturnType<typeof hanging>) => Parameters<typeof startBackgroundJobs>[0][number],
  ) {
    const work = hanging();
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => void lines.push(line));
    vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    const jobs = startBackgroundJobs([jobOf(work)], () => undefined);
    await vi.advanceTimersByTimeAsync(40_000);
    const hung = { ...work.seen(), events: lines.map((l) => (JSON.parse(l) as { event: string }).event) };
    work.release();
    const again = setInterval(() => work.release(), 100);
    await vi.advanceTimersByTimeAsync(10_000);
    await jobs.stop();
    clearInterval(again);
    return { hung, events: lines.map((l) => (JSON.parse(l) as { event: string }).event), after: work.seen() };
  }
  const watchdogJob = (work: ReturnType<typeof hanging>) => {
    const job = coreJobs(
      { securityWatch: { stepUps: { run: work.run }, opsLocks: { run: work.run } } } as unknown as Parameters<
        typeof coreJobs
      >[0],
      { sweepIntervalMs: 60_000, outboxIntervalMs: 5_000, telemetryDrainIntervalMs: 5_000 },
    ).find((j) => j.name === 'ops-lock-watchdog');
    if (job === undefined) throw new Error('no watchdog job');
    return job;
  };

  it('in the schedule of the core: one hung look is one run and one P1 line, never two runs at once, and the job recovers when it ends', async () => {
    const { hung, events, after } = await schedule(watchdogJob);
    expect(hung).toEqual({ started: 1, most: 1, events: ['OPS_LOCK_WATCHDOG_FAILED'] });
    expect(events).toEqual(['OPS_LOCK_WATCHDOG_FAILED', 'OPS_LOCK_WATCHDOG_RECOVERED']);
    expect(after.most).toBe(1);
    expect(after.started).toBeGreaterThan(1);
  });

  it('FAILING CONTROLS: without the deadline the hung look is silent; with one that only gives up, looks pile up', async () => {
    const plain = (run: () => Promise<unknown>) => ({
      name: 'ops-lock-watchdog',
      intervalMs: 5_000,
      run,
      onError: () => console.error(JSON.stringify({ event: 'FAILED' })),
    });
    expect((await schedule((work) => plain(work.run))).hung).toEqual({ started: 1, most: 1, events: [] });
    const givesUp = (run: () => Promise<void>) => () =>
      Promise.race([
        run(),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('late')), WATCH_JOB_DEADLINE_MS),
        ),
      ]);
    expect((await schedule((work) => plain(givesUp(work.run)))).hung.most).toBeGreaterThan(1);
  });
});
