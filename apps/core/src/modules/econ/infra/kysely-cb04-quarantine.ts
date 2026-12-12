import { asTxScope, runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { payloadSha256 } from '@prometheus/kernel';
import { sql } from 'kysely';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { Cb04QuarantinePort, QuarantineFiling } from '../app/ports.js';
import type { SpecSignal } from '../domain/breakers.js';

const LAYER = 'PROGRAM_SPEC';
const REASON = 'CB-04 refund signal on this spec';

/**
 * Files the CB-04 urgent quarantine through the curator inbox (`apps.wiki_curator_request`, INSERT under the `app_core` grant): `source = 'CB04_BREAKER'`, no admin and no
 * proof (`chk_wcr_source`), a payload the curator parses as `WikiManualQuarantinePayload` and whose hash it recomputes. The row and the P0 `WIKI_DISCREPANCY_LOCK` share one
 * transaction and the unique dedupe key `cb04:<layer>:<node_key>:<season>` decides who files: a request that already exists is no new page.
 */
export class KyselyCb04Quarantine implements Cb04QuarantinePort {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly incidents: IncidentSinkPort,
  ) {}

  async file(spec: SpecSignal): Promise<QuarantineFiling> {
    const dedupeKey = `cb04:${LAYER}:${spec.nodeKey}:${spec.season}`;
    const requestId = this.ids.next();
    const payload = {
      request_id: requestId,
      kind: 'QUARANTINE_URGENT',
      layer: LAYER,
      node_key: spec.nodeKey,
      season: spec.season,
      reason: REASON,
    } as const;
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        const inserted = (
          await sql<{ id: string }>`
            INSERT INTO apps.wiki_curator_request
              (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key)
            VALUES (${requestId}::uuid, 'QUARANTINE_URGENT', 'CB04_BREAKER', ${LAYER}, ${spec.nodeKey}, ${spec.season},
                    ${JSON.stringify(payload)}::jsonb, ${payloadSha256(payload)}, ${REASON}, ${dedupeKey})
            ON CONFLICT (dedupe_key) DO NOTHING
            RETURNING id`.execute(trx)
        ).rows[0];
        if (inserted === undefined) return { requestId, dedupeKey, inserted: false };
        await this.incidents.raiseIn(asTxScope(trx), {
          priority: 'P0',
          category: 'WIKI_DISCREPANCY_LOCK',
          dedupeKey: incidentKey('wiki-discrepancy-lock', dedupeKey),
          summary: { layer: LAYER, nodeKey: spec.nodeKey, season: spec.season, requestId },
        });
        return { requestId, dedupeKey, inserted: true };
      },
      { label: 'cb04-quarantine' },
    );
  }
}
