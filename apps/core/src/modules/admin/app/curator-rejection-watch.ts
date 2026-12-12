import { URGENT_QUARANTINE_STUCK_AFTER_MINUTES } from '@prometheus/contracts';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { RejectedRequestSource } from './ops-ports.js';

/** How often the ops-api looks for new step-up rejections of the curator. */
export const REJECTION_WATCH_INTERVAL_MS = 60_000;

/**
 * Turns a curator rejection that means "the proof does not hold" into a P1 ticket (architect C1 section 5.2: a failed step-up check is a P1). The wiki-curator
 * never writes tickets (it imports contracts and kernel only, and holds no grant on `ops.discrepancy_ticket`): its immutable outcome row IS the signal, and this
 * job, which runs where the ticket grants are, reads it. One ticket per request, ever: the source skips a request that has had a ticket in any status.
 */
export class CuratorRejectionWatch {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly source: RejectedRequestSource,
    private readonly incidents: IncidentSinkPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /** One pass (step-up rejections, APPLY_ERROR closures, stuck urgent quarantines); returns how many tickets were raised. A failure is logged (P2) and never thrown: the next tick retries the same rows. */
  async tick(): Promise<number> {
    try {
      const rows = await this.source.unticketed(50);
      for (const row of rows) {
        await this.incidents.raise({
          priority: 'P1',
          category: 'WIKI_STEP_UP_REJECTED',
          dedupeKey: incidentKey('wiki-step-up-rejected', row.requestId),
          summary: { requestId: row.requestId, detail: row.detail },
        });
      }
      const closed = await this.source.applyErrors(50);
      for (const row of closed) {
        await this.incidents.raise({
          priority: 'P1',
          category: 'WIKI_REQUEST_APPLY_ERROR',
          dedupeKey: incidentKey('wiki-apply-error', row.requestId),
          summary: { requestId: row.requestId, kind: row.kind },
        });
      }
      const stuck = await this.source.stuckUrgent(50, URGENT_QUARANTINE_STUCK_AFTER_MINUTES);
      for (const row of stuck) {
        await this.incidents.raise({
          priority: 'P0',
          category: 'WIKI_URGENT_QUARANTINE_STUCK',
          dedupeKey: incidentKey('wiki-urgent-quarantine-stuck', row.requestId),
          summary: { requestId: row.requestId, source: row.source },
        });
      }
      return rows.length + closed.length + stuck.length;
    } catch {
      this.log({ event: 'WIKI_REJECTION_WATCH_FAILED', severity: 'P2' });
      return 0;
    }
  }

  start(intervalMs: number = REJECTION_WATCH_INTERVAL_MS): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
