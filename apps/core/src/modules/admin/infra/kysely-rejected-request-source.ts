import type { Database } from '@prometheus/db';
import { WIKI_REJECTIONS_WITHOUT_TICKET } from '@prometheus/contracts';
import { sql } from 'kysely';
import type { RejectedRequestSource } from '../app/ops-ports.js';

/** How far back the watch looks: a rejection older than this was already seen by every tick of a healthy ops-api. */
const LOOKBACK = '7 days';

/** `wiki.curator_request_outcome` (SELECT, ops_api) against `ops.discrepancy_ticket` (SELECT, inherited app_core): a rejection whose key never had a ticket. */
export class KyselyRejectedRequestSource implements RejectedRequestSource {
  constructor(private readonly db: Database) {}

  async unticketed(limit: number) {
    const rows = await sql<{ request_id: string; detail_code: string | null }>`
      SELECT o.request_id, o.detail_code FROM wiki.curator_request_outcome o
       WHERE o.outcome = 'REJECTED_STEP_UP'
         AND coalesce(o.detail_code, '') <> ALL (${[...WIKI_REJECTIONS_WITHOUT_TICKET]}::text[])
         AND o.decided_at > now() - ${LOOKBACK}::interval
         AND NOT EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = 'wiki-step-up-rejected:' || o.request_id::text)
       ORDER BY o.decided_at, o.request_id LIMIT ${limit}`.execute(this.db);
    return rows.rows.map((r) => ({ requestId: r.request_id, detail: r.detail_code ?? 'UNSPECIFIED' }));
  }
}
