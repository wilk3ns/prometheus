import type { Database } from '@prometheus/db';
import { WIKI_APPLY_ERROR_DETAIL, WIKI_REJECTIONS_WITHOUT_TICKET } from '@prometheus/contracts';
import { sql } from 'kysely';
import type { RejectedRequestSource } from '../app/curator-rejection-watch.js';

/** How far back the watch looks: a rejection older than this was already seen by every tick of a healthy core. */
const LOOKBACK = '7 days';

/**
 * A stuck urgent quarantine is a P0 that must not go quiet while the node is still live (review MC2B-C3 N-8): a human who resolves the ticket without the request being applied is
 * paged again once the last ticket is this old. One ticket per request while it is open or younger than this; never a second one inside the window.
 */
const URGENT_RERAISE_AFTER = '24 hours';

/**
 * `wiki.curator_request_outcome`, `apps.wiki_curator_request` and `ops.discrepancy_ticket` (SELECT, app_core): a rejection whose key never had a ticket. A ticket the ops-api raised does not
 * count (`raised_by_ops`): it would silence the page about itself. The raise that follows adds the core's own beside it (`ops.raise_ticket`). Run as the ops-api's login this would raise again on every tick.
 */
export class KyselyRejectedRequestSource implements RejectedRequestSource {
  constructor(private readonly db: Database) {}

  async unticketed(limit: number) {
    const rows = await sql<{ request_id: string; detail_code: string | null }>`
      SELECT o.request_id, o.detail_code FROM wiki.curator_request_outcome o
       WHERE o.outcome = 'REJECTED_STEP_UP'
         AND coalesce(o.detail_code, '') <> ALL (${[...WIKI_REJECTIONS_WITHOUT_TICKET]}::text[])
         AND o.decided_at > now() - ${LOOKBACK}::interval
         AND NOT EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = 'wiki-step-up-rejected:' || o.request_id::text AND NOT t.raised_by_ops)
       ORDER BY o.decided_at, o.request_id LIMIT ${limit}`.execute(this.db);
    return rows.rows.map((r) => ({ requestId: r.request_id, detail: r.detail_code ?? 'UNSPECIFIED' }));
  }

  async applyErrors(limit: number) {
    const rows = await sql<{ request_id: string; kind: string }>`
      SELECT o.request_id, r.kind FROM wiki.curator_request_outcome o JOIN apps.wiki_curator_request r ON r.id = o.request_id
       WHERE o.outcome = 'REJECTED_INVALID' AND o.detail_code = ${WIKI_APPLY_ERROR_DETAIL}
         AND o.decided_at > now() - ${LOOKBACK}::interval
         AND NOT EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = 'wiki-apply-error:' || o.request_id::text AND NOT t.raised_by_ops)
       ORDER BY o.decided_at, o.request_id LIMIT ${limit}`.execute(this.db);
    return rows.rows.map((r) => ({ requestId: r.request_id, kind: r.kind }));
  }

  async stuckUrgent(limit: number, olderThanMinutes: number) {
    const rows = await sql<{ id: string; source: string }>`
      SELECT r.id, r.source FROM apps.wiki_curator_request r
       WHERE r.kind = 'QUARANTINE_URGENT'
         AND r.created_at < now() - make_interval(mins => ${olderThanMinutes}::int)
         AND NOT EXISTS (SELECT 1 FROM wiki.curator_request_outcome o WHERE o.request_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM ops.discrepancy_ticket t
                          WHERE t.dedupe_key = 'wiki-urgent-quarantine-stuck:' || r.id::text AND NOT t.raised_by_ops
                            AND (t.status IN ('OPEN', 'IN_PROGRESS') OR t.created_at > now() - ${URGENT_RERAISE_AFTER}::interval))
       ORDER BY r.created_at, r.id LIMIT ${limit}`.execute(this.db);
    return rows.rows.map((r) => ({ requestId: r.id, source: r.source }));
  }
}
