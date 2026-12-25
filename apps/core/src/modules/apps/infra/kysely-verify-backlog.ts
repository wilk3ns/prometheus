import type { Database } from '@prometheus/db';
import { sql } from 'kysely';

/**
 * The part of the curator's inbox (`apps.wiki_verify_request`) that still waits for an answer. A row is never marked as done, so "pending" is what the curator itself would still act on
 * (`VerifyRequestServer`): the node is BASELINE at the requested version, and a crawl target exists for it (without one the curator never starts, and says so: `WIKI_VERIFY_UNBOUND`). Unlike the curator
 * it does not stop at 24 hours: a request that old was not answered, it was missed. Rows older than 7 days are pruned.
 *
 * The node keys are the ones `KyselyBlueprintWiki` writes into the inbox; `t8-curator-down.it.ts` holds the two together for every layer.
 */
export class KyselyVerifyBacklog {
  constructor(private readonly db: Database) {}

  async backlog(): Promise<{ readonly pending: number; readonly oldestAgeS: number }> {
    const { rows } = await sql<{ pending: number; oldest_age_s: number }>`
      WITH baseline (layer, node_key, version) AS (
        SELECT 'PROGRAM_SPEC', concat_ws(':', program_id, admission_season), version
          FROM wiki.program_season_spec WHERE verification_depth = 'BASELINE'
        UNION ALL
        SELECT 'UNIVERSITY', id::text, version FROM wiki.university WHERE verification_depth = 'BASELINE'
        UNION ALL
        SELECT 'CITY', id::text, version FROM wiki.city_profile WHERE verification_depth = 'BASELINE'
        UNION ALL
        SELECT 'COUNTRY', concat_ws(':', country_iso2, admission_season), version
          FROM wiki.destination_country_rule WHERE verification_depth = 'BASELINE'
        UNION ALL
        SELECT 'ORIGIN_EQUIVALENCY',
               concat_ws(':', destination_country_iso2, citizenship_country, diploma_origin_country, diploma_type, admission_season), version
          FROM wiki.origin_equivalency_rule WHERE verification_depth = 'BASELINE'
        UNION ALL
        SELECT 'HOUSING', concat_ws(':', university_id, rates_season), version
          FROM wiki.university_housing WHERE verification_depth = 'BASELINE'
      )
      SELECT count(*)::int AS pending,
             coalesce(floor(extract(epoch FROM now() - min(r.requested_at))), 0)::int AS oldest_age_s
        FROM apps.wiki_verify_request r
        JOIN baseline n ON n.layer = r.layer AND n.node_key = r.node_key AND n.version = r.expected_version
       WHERE EXISTS (SELECT 1 FROM wiki.crawl_target t WHERE t.target_key = r.node_key)`.execute(this.db);
    return { pending: rows[0]?.pending ?? 0, oldestAgeS: rows[0]?.oldest_age_s ?? 0 };
  }
}
