/** The two independent loops of `serve-requests`. */
export const SERVE_LOOPS = ['inbox', 'runs'] as const;
export type ServeLoopName = (typeof SERVE_LOOPS)[number];
export const SERVE_INTERVAL_MS = 2_000;

export interface ServeLoopsDeps {
  /** The inbox processor: one pass over the pending backoffice requests. */
  readonly inbox: { tick(): Promise<unknown> };
  /** The crawl-run executor: `poll` starts what may start and returns; `settled` waits for the runs in flight. */
  readonly runs: { poll(): Promise<unknown>; settled(): Promise<void> };
  readonly signal: AbortSignal;
  readonly intervalMs: number;
  /** How long a stop waits for the runs in flight before leaving them to the abandon sweep (default `SHUTDOWN_GRACE_MS`). */
  readonly shutdownGraceMs?: number;
  /** Told after each pass of a loop that succeeded (the production heartbeat). */
  readonly onPass?: (loop: ServeLoopName) => void;
  readonly log: (event: Record<string, unknown>) => void;
}

/** An orchestrator's stop grace is typically 30 s: a season build lasts hours and does not observe the stop signal, so the wait for it is bounded. */
export const SHUTDOWN_GRACE_MS = 25_000;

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
 * runs in flight are awaited for at most `shutdownGraceMs`; a run still going then stays RUNNING, its heartbeat stops with the process, and the 30 minute
 * abandon sweep fails it as RUN_ABANDONED (a P1 is logged so the exit is not silent).
 */
export async function serveRequestLoops(d: ServeLoopsDeps): Promise<void> {
  const loop = async (name: ServeLoopName, pass: () => Promise<unknown>): Promise<void> => {
    while (!d.signal.aborted) {
      try {
        await pass();
        d.onPass?.(name);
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
  const grace = d.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
  let timer: NodeJS.Timeout | undefined;
  const drained = await Promise.race([
    d.runs.settled().then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), grace);
    }),
  ]);
  clearTimeout(timer);
  if (!drained) d.log({ event: 'WIKI_RUNS_LEFT_TO_ABANDON_SWEEP', severity: 'P1', grace_ms: grace });
}
