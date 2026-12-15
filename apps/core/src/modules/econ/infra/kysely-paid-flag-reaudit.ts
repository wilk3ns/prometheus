import { asTxScope, runTx, type Database } from '@prometheus/db';
import { payloadSha256, type IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { PaidFlagReauditPort } from '../app/ports.js';
import type { PaidFlagSignal } from '../domain/breakers.js';

const LAYER = 'PROGRAM_SPEC';
const REASON = 'CB-04 paid-flag: paid households call this spec wrong';

/**
 * The CB-04 paid-flag branch (ENG-T7 ruling 5): three distinct paid households called one spec wrong inside 14 days, so the curator re-runs the DUAL-PASS verification of that spec. The
 * request goes through the curator inbox (`apps.wiki_curator_request`, INSERT under the `app_core` grant): `source = 'CB04_BREAKER'`, kind `PAID_FLAG_REAUDIT`, no admin and no proof
 * (`chk_wcr_source` binds the kind to the source), a payload the curator parses as `WikiPaidFlagReauditPayload` and whose hash it recomputes. The unique dedupe key is per spec and UTC day,
 * so a 5-minute pass, a second replica or a restart files one request a day at most; the P1 `WIKI_PAID_FLAG_REAUDIT` stays the human's view of the same signal (one OPEN ticket per spec) and is
 * raised in the same transaction as the request. Nothing here quarantines a spec or touches a breaker state; the curator, not this adapter, decides what a re-audit finds.
 */
export class KyselyPaidFlagReaudit implements PaidFlagReauditPort {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly incidents: IncidentSinkPort,
  ) {}

  async request(signal: PaidFlagSignal): Promise<void> {
    const requestId = this.ids.next();
    const payload = {
      request_id: requestId,
      kind: 'PAID_FLAG_REAUDIT',
      layer: LAYER,
      node_key: signal.nodeKey,
      season: signal.season,
      reason: REASON,
    } as const;
    await runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        await sql`
          INSERT INTO apps.wiki_curator_request
            (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key)
          VALUES (${requestId}::uuid, 'PAID_FLAG_REAUDIT', 'CB04_BREAKER', ${LAYER}, ${signal.nodeKey}, ${signal.season},
                  ${JSON.stringify(payload)}::jsonb, ${payloadSha256(payload)}, ${REASON},
                  ${`cb04-paid-flag:${LAYER}:${signal.nodeKey}:${signal.season}:`} || to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD'))
          ON CONFLICT (dedupe_key) DO NOTHING`.execute(trx);
        await this.incidents.raiseIn(asTxScope(trx), {
          priority: 'P1',
          category: 'WIKI_PAID_FLAG_REAUDIT',
          dedupeKey: incidentKey('cb04-paid-flag', signal.nodeKey),
          summary: {
            layer: LAYER,
            nodeKey: signal.nodeKey,
            season: signal.season,
            households14d: signal.households14d,
          },
        });
      },
      { label: 'cb04-paid-flag-reaudit' },
    );
  }
}
