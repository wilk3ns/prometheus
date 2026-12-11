export interface ServeLoopsDeps {
  /** The inbox processor: one pass over the pending backoffice requests. */
  readonly inbox: { tick(): Promise<unknown> };
  /** The crawl-run executor: `poll` starts what may start and returns; `settled` waits for the runs in flight. */
  readonly runs: { poll(): Promise<unknown>; settled(): Promise<void> };
  readonly signal: AbortSignal;
  readonly intervalMs: number;
  readonly log: (event: Record<string, unknown>) => void;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * `serve-requests`: the inbox and the crawl runs are INDEPENDENT loops. A season build lasts hours; the inbox carries the urgent quarantine of the CB-04 breaker
 * and the allow-list deactivation (the host kill switch), which must not wait for it. A failing pass is logged and the loop goes on. On stop the loops end and the
 * runs in flight are awaited, so a shutdown never abandons a run it started.
 */
export async function serveRequestLoops(d: ServeLoopsDeps): Promise<void> {
  const loop = async (name: string, pass: () => Promise<unknown>): Promise<void> => {
    while (!d.signal.aborted) {
      try {
        await pass();
      } catch (error) {
        d.log({
          event: 'WIKI_REQUEST_TICK_FAILED',
          severity: 'P1',
          loop: name,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      await sleep(d.intervalMs, d.signal);
    }
  };
  await Promise.all([loop('inbox', () => d.inbox.tick()), loop('runs', () => d.runs.poll())]);
  await d.runs.settled();
}
