import type { Database } from '@prometheus/db';
import { WikiLayer } from '@prometheus/contracts';
import { sql } from 'kysely';
import {
  VERIFY_INBOX_WINDOW_HOURS,
  type VerifyRequestCursor,
  type VerifyRequestRow,
  type VerifyRequestSource,
} from '../ops/verify-requests.js';

/** Reads the inbox as `wiki_writer` (SELECT only; the core owns the writes). */
export class KyselyVerifyRequestSource implements VerifyRequestSource {
  constructor(private readonly db: Database) {}

  async page(after: VerifyRequestCursor | null, limit: number): Promise<VerifyRequestRow[]> {
    let query = this.db
      .selectFrom('apps.wiki_verify_request')
      .select(['layer', 'node_key', 'season', 'expected_version', 'requested_at'])
      .where('requested_at', '>', new Date(Date.now() - VERIFY_INBOX_WINDOW_HOURS * 3_600_000));
    // the primary key is (layer, node_key, season, expected_version): with requested_at it is a total order. Time is compared at
    // millisecond precision on both sides: the cursor travels through a JS Date, which cannot hold PostgreSQL's microseconds.
    if (after !== null)
      query = query.where(
        sql<boolean>`(date_trunc('milliseconds', requested_at), layer, node_key, season, expected_version) > (${after.requestedAt}, ${after.layer}, ${after.nodeKey}, ${after.season}, ${after.expectedVersion})`,
      );
    const rows = await query
      .orderBy(sql`date_trunc('milliseconds', requested_at)`)
      .orderBy('layer')
      .orderBy('node_key')
      .orderBy('season')
      .orderBy('expected_version')
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      layer: WikiLayer.parse(r.layer),
      nodeKey: r.node_key,
      season: r.season,
      expectedVersion: r.expected_version,
      requestedAt: r.requested_at,
    }));
  }
}
