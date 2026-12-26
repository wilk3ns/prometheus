import { URGENT_QUARANTINE_STUCK_AFTER_MINUTES } from '@prometheus/contracts';
import { incidentKey, type IncidentSinkPort } from './incident.js';

/** The curator outcomes that call for a P1 and have none yet (the curator writes the outcome; the core raises the ticket). */
export interface RejectedRequestSource {
  unticketed(limit: number): Promise<ReadonlyArray<{ readonly requestId: string; readonly detail: string }>>;
  /** Requests the curator closed as `APPLY_ERROR` that never had a ticket. */
  applyErrors(limit: number): Promise<ReadonlyArray<{ readonly requestId: string; readonly kind: string }>>;
  /**
   * Urgent quarantines with no outcome after `olderThanMinutes` and no open ticket, none raised in the last 24 hours (N-8: a resolved ticket is re-raised once per 24 h while the request is still unapplied).
   * A ticket the ops-api raised counts nowhere here.
   */
  stuckUrgent(
    limit: number,
    olderThanMinutes: number,
  ): Promise<ReadonlyArray<{ readonly requestId: string; readonly source: string }>>;
}

/**
 * Turns a curator rejection that means "the proof does not hold" into a P1 ticket (architect C1 section 5.2: a failed step-up check is a P1). The wiki-curator
 * never writes tickets (it imports contracts and kernel only, and holds no grant on `ops.discrepancy_ticket`): its immutable outcome row IS the signal. The job runs in the core's sweep
 * and not in the ops-api (T8, migration 0045): the ticket says "a compromised ops-api", which would not raise it. It lives in the ops module for the reason of `AssertionAuditor`.
 * One ticket per request, ever: the source skips a request that has had a ticket of the core in any status.
 */
export class CuratorRejectionWatch {
  constructor(
    private readonly source: RejectedRequestSource,
    private readonly incidents: IncidentSinkPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /**
   * One pass (step-up rejections, APPLY_ERROR closures, stuck urgent quarantines); returns how many tickets were raised. Every source and every row is isolated
   * (review C3 N-6): a source that throws, or a row that cannot be ticketed, is logged (P2) and the next one still runs, so the P0 for a stuck CB-04 quarantine never
   * depends on the health of an unrelated P1 source. Nothing is thrown: the next tick retries the rows that failed.
   */
  async tick(): Promise<number> {
    const stuckAfter = URGENT_QUARANTINE_STUCK_AFTER_MINUTES;
    const raised = [
      await this.drain(
        'unticketed',
        () => this.source.unticketed(50),
        (row) =>
          this.incidents.raise({
            priority: 'P1',
            category: 'WIKI_STEP_UP_REJECTED',
            dedupeKey: incidentKey('wiki-step-up-rejected', row.requestId),
            summary: { requestId: row.requestId, detail: row.detail },
          }),
      ),
      await this.drain(
        'applyErrors',
        () => this.source.applyErrors(50),
        (row) =>
          this.incidents.raise({
            priority: 'P1',
            category: 'WIKI_REQUEST_APPLY_ERROR',
            dedupeKey: incidentKey('wiki-apply-error', row.requestId),
            summary: { requestId: row.requestId, kind: row.kind },
          }),
      ),
      await this.drain(
        'stuckUrgent',
        () => this.source.stuckUrgent(50, stuckAfter),
        (row) =>
          this.incidents.raise({
            priority: 'P0',
            category: 'WIKI_URGENT_QUARANTINE_STUCK',
            dedupeKey: incidentKey('wiki-urgent-quarantine-stuck', row.requestId),
            summary: { requestId: row.requestId, source: row.source },
          }),
      ),
    ];
    return raised.reduce((sum, n) => sum + n, 0);
  }

  /** One source: read its rows, raise each, count the raised ones; a failing read or row is a P2 log line naming the source, never an exception. */
  private async drain<Row>(
    source: string,
    read: () => Promise<readonly Row[]>,
    raise: (row: Row) => Promise<void>,
  ): Promise<number> {
    let rows: readonly Row[];
    try {
      rows = await read();
    } catch {
      this.log({ event: 'WIKI_REJECTION_WATCH_FAILED', severity: 'P2', source });
      return 0;
    }
    let raised = 0;
    for (const row of rows) {
      try {
        await raise(row);
        raised += 1;
      } catch {
        this.log({ event: 'WIKI_REJECTION_WATCH_ROW_FAILED', severity: 'P2', source });
      }
    }
    return raised;
  }
}
