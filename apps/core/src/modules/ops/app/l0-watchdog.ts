import { incidentKey, type IncidentSinkPort } from './incident.js';

/**
 * The L0 watchdog (ARCHITECT-D1-L0-RULING). Every checkout waits on the commerce mutex (L0), and any session of the ops-api login may take it; the login's own timeouts bound stuck code, not someone who
 * sets them to 0. So the core looks at who holds L0 every 5 s and ends a session of the ops-api that holds it at every look for 20 s. An honest ops transaction is cut at 15 s by its own prelude.
 * It samples the lock, not the age of a transaction: a session-level lock has no transaction. It never takes L0 itself.
 *
 * Ending a session does not stop a login that keeps opening them, or that passes the lock from one session to the next: that is the P0, when L0 was the login's in half the samples of five minutes.
 */
export const L0_WATCHDOG_INTERVAL_MS = 5_000;
/** The first look and four more, 5 s apart: 20 s. */
export const L0_HELD_SAMPLES = 5;
/** Five minutes of looks. */
export const L0_WINDOW_SAMPLES = 60;

export interface OpsL0Holders {
  /** The pids of the ops-api login's sessions that hold L0 now, in any mode. */
  holders(): Promise<readonly number[]>;
  /** Ends the session if it still is such a holder; `false` when it is not any more. */
  terminate(pid: number): Promise<boolean>;
}

export interface OpsL0WatchdogDeps {
  readonly sessions: OpsL0Holders;
  readonly incidents: IncidentSinkPort;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}

export class OpsL0Watchdog {
  private streaks: ReadonlyMap<number, number> = new Map();
  private window: readonly boolean[] = [];

  constructor(private readonly d: OpsL0WatchdogDeps) {}

  /** One look. A look that fails throws and changes nothing: it neither ends a streak nor extends one. */
  async run(): Promise<{ readonly holders: number; readonly terminated: number }> {
    const pids = await this.d.sessions.holders();
    this.streaks = new Map(pids.map((pid) => [pid, (this.streaks.get(pid) ?? 0) + 1]));
    this.window = [...this.window, pids.length > 0].slice(-L0_WINDOW_SAMPLES);
    let terminated = 0;
    for (const [pid, samples] of this.streaks) {
      if (samples < L0_HELD_SAMPLES || !(await this.d.sessions.terminate(pid))) continue;
      terminated += 1;
      this.d.log({ event: 'OPS_L0_HOLDER_TERMINATED', severity: 'P1', pid, samples });
      await this.d.incidents.raise({
        priority: 'P1',
        category: 'OPS_L0_HOLDER_TERMINATED',
        dedupeKey: incidentKey('ops-l0-terminated', `${pid}:${this.d.now().toISOString()}`),
        summary: { pid, samples },
      });
    }
    await this.pageWhenHogged();
    return { holders: pids.length, terminated };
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
