import type { AdminStore } from './ports.js';

/** How often the ops-api sweeps spent WebAuthn challenges; the sweep is cheap and idempotent. */
export const CHALLENGE_PURGE_INTERVAL_MS = 10 * 60_000;

/**
 * The periodic job that keeps `ops.admin_webauthn_challenge` small (architect M-C1 C1 A-1). It used to ride on every anonymous `login/options`, which
 * (a) let any caller trigger a table-wide DELETE and (b) deleted a CONSUMED step-up challenge an hour after expiry although the curator re-verifies it
 * inside its 24 h inbox window. The store's predicate keeps a consumed challenge 30 days; this job only calls it, on a timer owned by the process.
 */
export class ChallengePurgeJob {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: Pick<AdminStore, 'purgeStaleChallenges'>,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /** One sweep; a failure is logged and never thrown (the job must not take the process down). */
  async tick(): Promise<number> {
    try {
      return await this.store.purgeStaleChallenges();
    } catch {
      this.log({ event: 'ADMIN_CHALLENGE_PURGE_FAILED', severity: 'P3' });
      return 0;
    }
  }

  start(intervalMs: number = CHALLENGE_PURGE_INTERVAL_MS): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
