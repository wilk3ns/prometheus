import { pgErrorCode, runTx, type Database } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import type { TelemetrySink } from '../app/ports.js';
import type { TelemetryRecord } from '../domain/rules.js';

/**
 * SQLSTATE class 23 (a constraint refused the row) or class 22 (a data exception: a NUL byte, an untranslatable character, a value out of range):
 * a retry can never succeed, so the record is rejected and acknowledged, never rethrown (a rethrow stalls the whole stream behind it).
 */
const isRecordRefusal = (error: unknown): boolean => {
  const code = pgErrorCode(error);
  return code?.startsWith('23') === true || code?.startsWith('22') === true;
};

/**
 * The drain's writer. It runs as `telemetry_writer` (INSERT on the two `tel` tables and nothing else: `SET LOCAL ROLE` per unit of work, the login
 * itself holds no privilege) through a LAZY connection, so a missing login role degrades the drain, never the boot.
 *
 * U-2 (architect M-B2 C2 section 4): the transaction starts with `tel.fn_lock_live_applicants`, a SECURITY DEFINER gate that takes `FOR KEY SHARE` on
 * the applicant rows (ascending) and returns the ones that still exist. A record that names an applicant who is not returned is dropped (`erased`),
 * so an erasure that commits first is seen, and one that comes after waits for this transaction to finish (its DELETE needs a stronger lock): the
 * order is identity.applicant -> tel.analytics_session -> tel.user_behavior_event, the order of the erasure. Sessions are inserted before events in
 * the one transaction; both inserts are `ON CONFLICT DO NOTHING`, so a re-drained entry changes nothing.
 * A record the database refuses (a check constraint or a data exception) is skipped and counted, never retried forever.
 */
export class KyselyTelemetrySink implements TelemetrySink {
  private db: Promise<Database> | undefined;

  constructor(private readonly open: () => Promise<Database>) {}

  private database(): Promise<Database> {
    this.db ??= this.open().catch((error: unknown) => {
      this.db = undefined;
      throw error;
    });
    return this.db;
  }

  async write(
    records: readonly TelemetryRecord[],
  ): Promise<{ readonly rejected: number; readonly erased: number }> {
    const db = await this.database();
    try {
      const erased = await runTx(db, 'DEFAULT', (trx) => this.insert(trx, records), {
        localRole: 'telemetry_writer',
      });
      return { rejected: 0, erased };
    } catch (error) {
      if (!isRecordRefusal(error)) throw error;
    }
    // one record broke a constraint or held unstorable data: find it, keep the rest
    let rejected = 0;
    let erased = 0;
    for (const record of records) {
      try {
        erased += await runTx(db, 'DEFAULT', (trx) => this.insert(trx, [record]), {
          localRole: 'telemetry_writer',
        });
      } catch (error) {
        if (!isRecordRefusal(error)) throw error;
        rejected += 1;
      }
    }
    return { rejected, erased };
  }

  /** Locks the live applicants, drops the records of the erased ones, inserts the rest; returns how many records were dropped as erased. */
  private async insert(trx: Transaction<DB>, all: readonly TelemetryRecord[]): Promise<number> {
    const named = new Set<string>();
    for (const r of all) {
      if (r.event.applicantId !== null) named.add(r.event.applicantId);
      if (r.session.applicantId !== null) named.add(r.session.applicantId);
    }
    let records = all;
    if (named.size > 0) {
      const live = new Set(
        (
          await sql<{
            id: string;
          }>`SELECT id FROM tel.fn_lock_live_applicants(${sql.val([...named])}::uuid[]) AS t(id)`.execute(trx)
        ).rows.map((r) => r.id),
      );
      records = all.filter(
        (r) =>
          (r.event.applicantId === null || live.has(r.event.applicantId)) &&
          (r.session.applicantId === null || live.has(r.session.applicantId)),
      );
    }
    if (records.length === 0) return all.length;
    const sessions = new Map<string, TelemetryRecord['session']>();
    for (const r of records) {
      const key = `${r.session.sessionId}|${r.session.startedAt}`;
      const known = sessions.get(key);
      if (known === undefined || (known.applicantId === null && r.session.applicantId !== null))
        sessions.set(key, r.session);
    }
    if (sessions.size > 0)
      await sql`
        INSERT INTO tel.analytics_session
          (session_id, started_at, applicant_id, is_parent_session, locale, country_iso2, device_class, utm_source, utm_medium,
           utm_campaign, landing_path_norm, referrer_host)
        VALUES ${sql.join(
          [...sessions.values()].map(
            (s) =>
              sql`(${s.sessionId}::uuid, ${s.startedAt}::timestamptz, ${s.applicantId}::uuid, ${s.isParentSession}, ${s.locale},
                   ${s.countryIso2}, ${s.deviceClass}, ${s.utmSource}, ${s.utmMedium}, ${s.utmCampaign}, ${s.landingPathNorm}, ${s.referrerHost})`,
          ),
        )}
        ON CONFLICT DO NOTHING`.execute(trx);
    await sql`
      INSERT INTO tel.user_behavior_event (event_id, occurred_at, session_id, applicant_id, event_name, authority, path_norm, props_json)
      VALUES ${sql.join(
        records.map(
          (r) =>
            sql`(${r.event.eventId}::uuid, ${r.event.occurredAt}::timestamptz, ${r.session.sessionId}::uuid, ${r.event.applicantId}::uuid,
                 ${r.event.name}, ${r.event.authority}, ${r.event.pathNorm}, ${JSON.stringify(r.event.props)}::jsonb)`,
        ),
      )}
      ON CONFLICT DO NOTHING`.execute(trx);
    return all.length - records.length;
  }
}
