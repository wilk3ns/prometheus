import { VERIFY_POLL_MS } from './verify-requests.js';

/** The independent loops of `serve-requests`: the backoffice inbox, the crawl runs, and the Wiki verification a buyer waits on. */
export const SERVE_LOOPS = ['inbox', 'runs', 'verify'] as const;
export type ServeLoopName = (typeof SERVE_LOOPS)[number];
export const SERVE_INTERVAL_MS = 2_000;

export interface ServeLoop {
  /** One pass. It starts work and returns; it never waits for a run that takes minutes. */
  pass(): Promise<unknown>;
  readonly intervalMs: number;
}

/** Every loop by its name: a name added to `SERVE_LOOPS` does not compile until whoever serves brings its pass. */
export type ServeLoops = Readonly<Record<ServeLoopName, ServeLoop>>;

export function serveLoops(d: {
  /** The inbox processor: one pass over the pending backoffice requests. */
  readonly processor: { tick(): Promise<unknown> };
  /** The crawl-run executor: `poll` starts what may start and returns. */
  readonly executor: { poll(): Promise<unknown> };
  /** The verification server: starts WF-03 for the BASELINE nodes a Blueprint waits on. */
  readonly verify: { tick(): Promise<unknown> };
}): ServeLoops {
  return {
    inbox: { pass: () => d.processor.tick(), intervalMs: SERVE_INTERVAL_MS },
    runs: { pass: () => d.executor.poll(), intervalMs: SERVE_INTERVAL_MS },
    verify: { pass: () => d.verify.tick(), intervalMs: VERIFY_POLL_MS },
  };
}

export interface ServeLoopsDeps {
  readonly loops: ServeLoops;
  /** Waits for the crawl runs in flight. */
  readonly settled: () => Promise<void>;
  readonly signal: AbortSignal;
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
 * `serve-requests`: the loops are INDEPENDENT. A season build lasts hours; the inbox carries the urgent quarantine of the CB-04 breaker and the allow-list
 * deactivation (the host kill switch), and a paid buyer waits on a verification: neither may wait for it. A failing pass is logged and the loop goes on. On stop the
 * loops end and the crawl runs in flight are awaited for at most `shutdownGraceMs`; a run still going then stays RUNNING, its heartbeat stops with the process, and the
 * 30 minute abandon sweep fails it as RUN_ABANDONED (a P1 is logged so the exit is not silent). A verification in flight is not awaited: it is a durable workflow, which
 * the next start of the curator resumes.
 */
export async function serveRequestLoops(d: ServeLoopsDeps): Promise<void> {
  const serve = async (name: ServeLoopName): Promise<void> => {
    const loop = d.loops[name];
    while (!d.signal.aborted) {
      try {
        await loop.pass();
        d.onPass?.(name);
      } catch (error) {
        d.log({
          event: 'WIKI_REQUEST_TICK_FAILED',
          severity: 'P1',
          loop: name,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      await sleep(loop.intervalMs, d.signal);
    }
  };
  await Promise.all(SERVE_LOOPS.map(serve));
  const grace = d.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
  let timer: NodeJS.Timeout | undefined;
  const drained = await Promise.race([
    d.settled().then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), grace);
    }),
  ]);
  clearTimeout(timer);
  if (!drained) d.log({ event: 'WIKI_RUNS_LEFT_TO_ABANDON_SWEEP', severity: 'P1', grace_ms: grace });
}
