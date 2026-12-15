import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { lockApplicationForPackIn } from '../kysely-apps-store.js';

/**
 * A PAID_RESOLVING_REQ application is "stuck" for an operator once the WF-21 sweep itself would call its run dead: WF-02's stall window (30 min, `DEFAULT_TUNING.stallAfterMs`)
 * plus the sweep's grace (`BLUEPRINT_DEAD_GRACE_MS`, 10 min). Before that a live run may still be working and a second attempt would race it.
 */
export const RE_RESOLVE_STUCK_AFTER_MS = 40 * 60_000;

export type ReResolveOutcome =
  | {
      readonly kind: 'DONE';
      readonly fromStatus: string;
      readonly toStatus: 'PAID_RESOLVING_REQ';
      readonly attempt: number;
    }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'WRONG_STATUS'; readonly status: string }
  | { readonly kind: 'REFUSED'; readonly code: 'STILL_RESOLVING' | 'WIKI_NOT_ACTIVE' };

/**
 * Ops re-resolve (docs/08 Module 3, ENG-T7 M-0 item 2), the ONE statement of it: the ops-api route (`POST /applications/:id/re-resolve`) and the `ops:re-resolve` CLI both run this, each
 * inside its own transaction and audit row. It re-drives WF-02 on an application that is stuck `PAID_RESOLVING_REQ` or parked in `OPS_REVIEW_REQ`, once its Wiki nodes are servable: the
 * application goes (back) to `PAID_RESOLVING_REQ` on `blueprint_attempt + 1` and `resolve_requested_at = now()`. The workflow id is `blueprint:{application}:{attempt}`, so the new attempt is
 * a new durable run that the WF-21 restart sweep STARTS (neither caller holds a durable engine). The Wiki check is a hint (spec, university, city and the country rule exist and none is
 * quarantined); WF-02 re-reads every layer itself and parks the application again, with its own P1, if anything is still missing.
 */
export async function reResolveIn(tx: TxScope, applicationId: string): Promise<ReResolveOutcome> {
  const trx = toKysely(tx);
  const lock = await lockApplicationForPackIn(trx, applicationId);
  if (lock === undefined) return { kind: 'NOT_FOUND' };
  if (lock.status !== 'PAID_RESOLVING_REQ' && lock.status !== 'OPS_REVIEW_REQ')
    return { kind: 'WRONG_STATUS', status: lock.status };
  const head = await trx
    .selectFrom('apps.application')
    .select([
      'blueprint_attempt',
      'program_season_spec_id',
      sql<boolean>`coalesce(resolve_requested_at, created_at) <= now() - make_interval(secs => ${RE_RESOLVE_STUCK_AFTER_MS / 1000})`.as(
        'stuck',
      ),
    ])
    .where('id', '=', applicationId)
    .executeTakeFirstOrThrow();
  if (lock.status === 'PAID_RESOLVING_REQ' && !head.stuck)
    return { kind: 'REFUSED', code: 'STILL_RESOLVING' };
  if (head.program_season_spec_id === null || !(await wikiServable(trx, head.program_season_spec_id)))
    return { kind: 'REFUSED', code: 'WIKI_NOT_ACTIVE' };
  const attempt = head.blueprint_attempt + 1;
  await trx
    .updateTable('apps.application')
    .set({
      status: 'PAID_RESOLVING_REQ',
      blueprint_attempt: attempt,
      resolve_requested_at: sql<Date>`now()`,
      updated_at: sql`now()`,
    })
    .where('id', '=', applicationId)
    .execute();
  return { kind: 'DONE', fromStatus: lock.status, toStatus: 'PAID_RESOLVING_REQ', attempt };
}

/** The spec is ACTIVE and neither it, its university, its city nor its country rule is QUARANTINED (and each exists). */
async function wikiServable(trx: ReturnType<typeof toKysely>, specId: string): Promise<boolean> {
  const row = await sql<{ ok: boolean }>`
    SELECT EXISTS (
      SELECT 1
        FROM wiki.program_season_spec s
        JOIN wiki.program p ON p.id = s.program_id
        JOIN wiki.university u ON u.id = p.university_id
        JOIN wiki.city_profile c ON c.id = u.city_id
        JOIN wiki.destination_country_rule d ON d.country_iso2 = u.country_iso2 AND d.admission_season = s.admission_season
       WHERE s.id = ${specId}::uuid AND s.wiki_status = 'ACTIVE'
         AND s.verification_depth <> 'QUARANTINED' AND u.verification_depth <> 'QUARANTINED'
         AND c.verification_depth <> 'QUARANTINED' AND d.verification_depth <> 'QUARANTINED') AS ok`.execute(
    trx,
  );
  return row.rows[0]?.ok === true;
}
