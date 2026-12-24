import { incidentKey, type IncidentSinkPort } from './incident.js';

/**
 * The L0 watchdog (ARCHITECT-D1-L0-RULING). Every checkout waits on the commerce mutex (L0), and any session of the ops-api login may take it; the login's own timeouts bound stuck code, not someone who
 * sets them to 0. So the core looks at who holds L0 every 5 s and ends a session of the ops-api that holds it in ONE transaction at every look for 20 s. An honest ops transaction is cut at 15 s by its
 * own prelude; an honest pooled session that takes L0 again and again, each time in another transaction, is left alone. It never takes L0 itself.
 *
 * What it does not end is the P0: a login that keeps opening sessions, passes the lock from one to the next, or keeps a session-level lock while its transactions come and go. It fires when L0 was the
 * login's in half the samples of five minutes.
 */
export const L0_WATCHDOG_INTERVAL_MS = 5_000;
/** The first look and four more, 5 s apart; and because a slow look can bring them closer together, also at least this long since the first. */
export const L0_HELD_SAMPLES = 5;
export const L0_HELD_MS = 20_000;
/** Five minutes of looks. */
export const L0_WINDOW_SAMPLES = 60;

export interface OpsL0Holder {
  readonly pid: number;
  /** The transaction it holds L0 in, as the server names it (`pg_locks.virtualtransaction`): another for each transaction, and one and the same while a session that holds a session-level lock is idle. */
  readonly transaction: string;
}

export interface OpsL0Holders {
  /** The ops-api login's sessions that hold L0 now, in any mode. */
  holders(): Promise<readonly OpsL0Holder[]>;
  /** Ends the session if it still is such a holder; `false` when it is not any more. */
  terminate(pid: number): Promise<boolean>;
}

export interface OpsL0WatchdogDeps {
  readonly sessions: OpsL0Holders;
  readonly incidents: IncidentSinkPort;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}

interface Streak {
  readonly pid: number;
  readonly samples: number;
  readonly firstSeenMs: number;
}

export class OpsL0Watchdog {
  private streaks: ReadonlyMap<string, Streak> = new Map();
  private window: readonly boolean[] = [];

  constructor(private readonly d: OpsL0WatchdogDeps) {}

  /** One look. A look that fails throws and changes nothing: it neither ends a streak nor extends one. */
  async run(): Promise<{ readonly holders: number; readonly terminated: number }> {
    const holders = await this.d.sessions.holders();
    const nowMs = this.d.now().getTime();
    this.streaks = new Map(
      holders.map(({ pid, transaction }) => {
        const key = `${pid}:${transaction}`;
        const before = this.streaks.get(key);
        return [key, { pid, samples: (before?.samples ?? 0) + 1, firstSeenMs: before?.firstSeenMs ?? nowMs }];
      }),
    );
    this.window = [...this.window, holders.length > 0].slice(-L0_WINDOW_SAMPLES);
    let terminated = 0;
    for (const [key, { pid, samples, firstSeenMs }] of this.streaks) {
      if (samples < L0_HELD_SAMPLES || nowMs - firstSeenMs < L0_HELD_MS) continue;
      if (!(await this.d.sessions.terminate(pid))) continue;
      terminated += 1;
      this.d.log({ event: 'OPS_L0_HOLDER_TERMINATED', severity: 'P1', pid, samples });
      await this.d.incidents.raise({
        priority: 'P1',
        category: 'OPS_L0_HOLDER_TERMINATED',
        dedupeKey: incidentKey('ops-l0-terminated', key), // two core replicas that end the same holder page once
        summary: { pid, samples },
      });
    }
    await this.pageWhenHogged();
    return { holders: holders.length, terminated };
  }

  private async pageWhenHogged(): Promise<void> {
    const heldSamples = this.window.filter(Boolean).length;
    if (heldSamples < L0_WINDOW_SAMPLES / 2) return;
    this.d.log({ event: 'OPS_L0_HOGGED', severity: 'P0', heldSamples });
    await this.d.incidents.raise({
      priority: 'P0',
      category: 'OPS_L0_HOGGED',
      dedupeKey: incidentKey('ops-l0-hogged', 'ops_api_server'),
      summary: { heldSamples, windowSamples: L0_WINDOW_SAMPLES },
    });
    this.window = []; // the next page needs a new half window
  }
}
