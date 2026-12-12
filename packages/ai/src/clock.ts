/**
 * The clock a hedged call races on (TC-19 F-12.7). Production uses the real one. Replay uses {@link VirtualClock}: a cassette stores the
 * latency of its leg, the replay adapter sleeps that long on THIS clock, and the clock jumps straight to the next due timer once every task
 * is blocked, so a "slow primary" race is decided by the cassettes' numbers alone, identically on every machine, in no real time.
 */
export interface RaceClock {
  now(): number;
  /** `'ELAPSED'` after `ms`, or `'ABORTED'` as soon as `signal` aborts. Never rejects. */
  sleep(ms: number, signal?: AbortSignal): Promise<'ELAPSED' | 'ABORTED'>;
}

export const realClock: RaceClock = {
  now: () => Date.now(),
  sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted === true) return resolve('ABORTED');
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve('ABORTED');
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve('ELAPSED');
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  },
};

interface Timer {
  readonly at: number;
  readonly seq: number;
  readonly resolve: (outcome: 'ELAPSED' | 'ABORTED') => void;
}

/**
 * Discrete-event clock. A `sleep` registers a timer; when the event loop has drained every pending microtask (nothing else can register an
 * earlier timer), the earliest timer fires and time jumps to it. Only valid while every awaited dependency is in-memory (the replay
 * adapter and an in-memory economics port): real I/O between two timers would let time run ahead of it.
 */
export class VirtualClock implements RaceClock {
  private t = 0;
  private seq = 0;
  private timers: Timer[] = [];
  private scheduled = false;

  now(): number {
    return this.t;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<'ELAPSED' | 'ABORTED'> {
    return new Promise((resolve) => {
      if (signal?.aborted === true) return resolve('ABORTED');
      const timer: Timer = { at: this.t + Math.max(0, ms), seq: (this.seq += 1), resolve };
      this.timers.push(timer);
      signal?.addEventListener(
        'abort',
        () => {
          if (this.remove(timer)) resolve('ABORTED');
        },
        { once: true },
      );
      this.schedule();
    });
  }

  private remove(timer: Timer): boolean {
    const at = this.timers.indexOf(timer);
    if (at < 0) return false;
    this.timers.splice(at, 1);
    return true;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      const next = [...this.timers].sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (next === undefined) return;
      this.remove(next);
      this.t = Math.max(this.t, next.at);
      next.resolve('ELAPSED');
      if (this.timers.length > 0) this.schedule();
    });
  }
}
