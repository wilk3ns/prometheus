import type { Database, DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { DueTimer, DueTimerStore, NewTimer, TimerKind } from '../app/due-timers.js';

/**
 * `apps.application` (Stage 3 -> 4 stub, ENG-T4 §2.6) and `apps.due_timer` over app_core. The `*In(trx, ...)`
 * functions join the caller's transaction (commerce creates applications and timers inside its SERIALIZABLE
 * OrderPaid / checkout commits).
 */
type Trx = Transaction<DB>;

/** Statuses from which a pre-submission swap is still allowed (ENG-T4 §4.1). */
export const SWAPPABLE_STATUSES = ['PAID_RESOLVING_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT'] as const;

export interface NewApplication {
  readonly applicantId: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly programId: string;
  readonly programSeasonSpecId: string;
  readonly admissionSeason: string;
  /** The profile version the buyer was matched and charged at, and when (TECH_CONSULT-13 Q1): WF-02's drift gate and as-of date. */
  readonly pricedProfileVersion: number;
  readonly pricedAt: Date;
  /** Frozen PII-free profile snapshot (ENG-T5 M4): `undefined` leaves the column NULL. */
  readonly matchedProfileSnapshot?: object;
}

export interface ApplicationRow {
  readonly id: string;
  readonly applicantId: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly programId: string;
  readonly admissionSeason: string;
  readonly status: string;
  readonly swapLockedAt: Date | null;
}

/** Creates one `PAID_RESOLVING_REQ` application per paid item (idempotent per order item). */
export async function insertApplicationsIn(
  trx: Trx,
  ids: IdGen,
  rows: readonly NewApplication[],
): Promise<string[]> {
  const out: string[] = [];
  for (const r of rows) {
    const inserted = await trx
      .insertInto('apps.application')
      .values({
        id: ids.next(),
        applicant_id: r.applicantId,
        order_id: r.orderId,
        order_item_id: r.orderItemId,
        program_id: r.programId,
        program_season_spec_id: r.programSeasonSpecId,
        admission_season: r.admissionSeason,
        status: 'PAID_RESOLVING_REQ',
        priced_profile_version: r.pricedProfileVersion,
        priced_at: r.pricedAt,
        ...(r.matchedProfileSnapshot === undefined
          ? {}
          : { matched_profile_snapshot_json: JSON.stringify(r.matchedProfileSnapshot) }),
      })
      .onConflict((oc) => oc.column('order_item_id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted !== undefined) out.push(inserted.id);
  }
  return out;
}

export interface PackLock {
  readonly applicationId: string;
  readonly applicantId: string;
  readonly orderId: string;
  readonly status: string;
  readonly swapLockedAt: Date | null;
  /** A SWAP_DELTA order for this application is still payable: the pack must not lock the swap (M2). */
  readonly openSwapDelta: boolean;
}

/**
 * The non-commerce side of the M2 race (Stage 6 `submission-pack`, `mark-submitted`, decision routes): L4 FIRST, THEN a
 * plain read of the open SWAP_DELTA order. T-CREATE(SWAP_DELTA) holds the same L4 while it creates the order, so exactly
 * one of {pack locks the swap, delta order exists} wins. Caller sets `swap_locked_at` only when `openSwapDelta` is false.
 *
 * `afterLock` runs between the lock and the read. It exists for ONE caller: the M2 barrier IT, which parks the pack there to prove
 * that a T-CREATE arriving in the window waits for the lock (and that one that does not take the lock slips through).
 */
export async function lockApplicationForPackIn(
  trx: Trx,
  applicationId: string,
  afterLock?: () => Promise<void>,
): Promise<PackLock | undefined> {
  const app = await trx
    .selectFrom('apps.application')
    .select(['id', 'applicant_id', 'order_id', 'status', 'swap_locked_at'])
    .where('id', '=', applicationId)
    .forUpdate()
    .executeTakeFirst();
  if (app === undefined) return undefined;
  if (afterLock !== undefined) await afterLock();
  const open = await trx
    .selectFrom('commerce.order')
    .select('id')
    .where('order_kind', '=', 'SWAP_DELTA')
    .where('swap_target_application_id', '=', app.id)
    .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT'])
    .executeTakeFirst();
  return {
    applicationId: app.id,
    applicantId: app.applicant_id,
    orderId: app.order_id,
    status: app.status,
    swapLockedAt: app.swap_locked_at,
    openSwapDelta: open !== undefined,
  };
}

/** The applicant's application under a row lock (foreign / unknown -> undefined). */
export async function lockApplicationIn(
  trx: Trx,
  applicationId: string,
  applicantId: string,
): Promise<ApplicationRow | undefined> {
  const r = await trx
    .selectFrom('apps.application')
    .selectAll()
    .where('id', '=', applicationId)
    .where('applicant_id', '=', applicantId)
    .forUpdate()
    .executeTakeFirst();
  return r === undefined
    ? undefined
    : {
        id: r.id,
        applicantId: r.applicant_id,
        orderId: r.order_id,
        orderItemId: r.order_item_id,
        programId: r.program_id,
        admissionSeason: r.admission_season,
        status: r.status,
        swapLockedAt: r.swap_locked_at,
      };
}

export async function setApplicationStatusIn(trx: Trx, applicationId: string, status: string): Promise<void> {
  await trx
    .updateTable('apps.application')
    .set({ status, updated_at: sql`now()` })
    .where('id', '=', applicationId)
    .execute();
}

/** Scenario A: the application is closed `CANCELLED_INELIGIBLE` with the `INELIGIBLE` verdict (the apps module owns both columns). */
export async function markApplicationIneligibleIn(trx: Trx, applicationId: string): Promise<void> {
  await trx
    .updateTable('apps.application')
    .set({ status: 'CANCELLED_INELIGIBLE', eligibility_verdict: 'INELIGIBLE', updated_at: sql`now()` })
    .where('id', '=', applicationId)
    .execute();
}

/**
 * CAS close of a swapped application: only a still-swappable, unlocked application moves, and in the SAME transaction every
 * pending timer targeting it (its `DEADLINE_*` timers) is cancelled (TECH_CONSULT-12 MEDIUM-5), so a closed application never
 * reminds anyone of a deadline. The two swap paths used to cancel after the close; the owner of the close now does it once.
 */
export async function closeApplicationForSwapIn(trx: Trx, applicationId: string): Promise<boolean> {
  const r = await trx
    .updateTable('apps.application')
    .set({ status: 'SWAPPED_CLOSED', updated_at: sql`now()` })
    .where('id', '=', applicationId)
    .where('status', 'in', [...SWAPPABLE_STATUSES])
    .where('swap_locked_at', 'is', null)
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) return false;
  await cancelTimersIn(trx, applicationId);
  return true;
}

/** Schedules a timer; a second schedule with the same `dedupeKey` is a no-op. `true` when THIS call created the row. */
export async function scheduleTimerIn(trx: Trx | Database, ids: IdGen, t: NewTimer): Promise<boolean> {
  const inserted = await trx
    .insertInto('apps.due_timer')
    .values({
      id: ids.next(),
      kind: t.kind,
      dedupe_key: t.dedupeKey,
      target_id: t.targetId,
      payload_json: JSON.stringify(t.payload ?? {}),
      run_at: t.runAt,
    })
    .onConflict((oc) => oc.column('dedupe_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  return inserted !== undefined;
}

/**
 * Several timers in ONE statement (each `dedupeKey` is still a no-op the second time). With `resurrect`, a CANCELLED or FIRED row of the same key
 * comes back to life (`cancelled_at`, `fired_at` and the claim cleared, `run_at` and payload replaced): a business key that stands for a recomputed
 * clock (the vault's purge epoch) must re-arm after a clear instead of silently hitting the dead row. A live row is never touched.
 */
export async function scheduleTimersIn(
  trx: Trx | Database,
  ids: IdGen,
  timers: readonly NewTimer[],
  opts: { readonly resurrect?: boolean } = {},
): Promise<void> {
  if (timers.length === 0) return;
  await trx
    .insertInto('apps.due_timer')
    .values(
      timers.map((t) => ({
        id: ids.next(),
        kind: t.kind,
        dedupe_key: t.dedupeKey,
        target_id: t.targetId,
        payload_json: JSON.stringify(t.payload ?? {}),
        run_at: t.runAt,
      })),
    )
    .onConflict((oc) =>
      opts.resurrect === true
        ? oc
            .column('dedupe_key')
            .doUpdateSet((eb) => ({
              cancelled_at: null,
              fired_at: null,
              claimed_at: null,
              run_at: eb.ref('excluded.run_at'),
              payload_json: eb.ref('excluded.payload_json'),
            }))
            .where((eb) =>
              eb.or([
                eb('apps.due_timer.cancelled_at', 'is not', null),
                eb('apps.due_timer.fired_at', 'is not', null),
              ]),
            )
        : oc.column('dedupe_key').doNothing(),
    )
    .execute();
}

/** Cancels the pending timers of `targetId` (optionally of some kinds only). */
export async function cancelTimersIn(
  trx: Trx | Database,
  targetId: string,
  kinds?: readonly TimerKind[],
): Promise<void> {
  let q = trx
    .updateTable('apps.due_timer')
    .set({ cancelled_at: sql`now()` })
    .where('target_id', '=', targetId)
    .where('fired_at', 'is', null)
    .where('cancelled_at', 'is', null);
  if (kinds !== undefined && kinds.length > 0) q = q.where('kind', 'in', [...kinds]);
  await q.execute();
}

/**
 * An event that a waiting timer is about to be answered by (a head of the lineage resolved): moves the pending timers of `kind` whose payload
 * carries `payloadKey = value` AND the `heldMarkerKey` key to run now (the marker keeps a first, never-held timer out of it). Only live timers
 * still in the future move; nothing is created, fired or cancelled here.
 */
export async function pullTimersForwardIn(
  trx: Trx | Database,
  kind: TimerKind,
  payloadKey: string,
  value: string,
  heldMarkerKey: string,
): Promise<number> {
  const r = await trx
    .updateTable('apps.due_timer')
    .set({ run_at: sql`now()` })
    .where('kind', '=', kind)
    .where(sql<boolean>`payload_json ->> ${payloadKey} = ${value}`)
    .where(sql<boolean>`payload_json ->> ${heldMarkerKey} is not null`)
    .where('fired_at', 'is', null)
    .where('cancelled_at', 'is', null)
    .where('run_at', '>', sql<Date>`now()`)
    .returning('id')
    .execute();
  return r.length;
}

/** Cancels the pending timers of every target in `targetIds` (of some kinds only): the bulk form of `cancelTimersIn`. */
export async function cancelTimersForTargetsIn(
  trx: Trx | Database,
  targetIds: readonly string[],
  kinds: readonly TimerKind[],
): Promise<void> {
  if (targetIds.length === 0 || kinds.length === 0) return;
  await trx
    .updateTable('apps.due_timer')
    .set({ cancelled_at: sql`now()` })
    .where('target_id', 'in', [...targetIds])
    .where('kind', 'in', [...kinds])
    .where('fired_at', 'is', null)
    .where('cancelled_at', 'is', null)
    .execute();
}

function toTimer(r: Selectable<DB['apps.due_timer']>): DueTimer {
  const payload = r.payload_json;
  return {
    id: r.id,
    kind: r.kind as TimerKind,
    dedupeKey: r.dedupe_key,
    targetId: r.target_id,
    payload: typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {},
    runAt: r.run_at,
    attempts:
      typeof payload === 'object' &&
      payload !== null &&
      !Array.isArray(payload) &&
      typeof payload['_attempts'] === 'number'
        ? payload['_attempts']
        : 0,
  };
}

export class KyselyDueTimerStore implements DueTimerStore {
  constructor(private readonly db: Database) {}

  async claimDue(asOfUtc: Date, limit: number, kinds: readonly TimerKind[]): Promise<DueTimer[]> {
    const { rows } = await sql<Selectable<DB['apps.due_timer']>>`
      UPDATE apps.due_timer t SET claimed_at = now()
        FROM (SELECT id FROM apps.due_timer
               WHERE run_at <= ${asOfUtc} AND fired_at IS NULL AND cancelled_at IS NULL
                 AND kind = ANY(${[...kinds]}::text[])
                 AND (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
               ORDER BY run_at, id
               LIMIT ${limit}
               FOR UPDATE SKIP LOCKED) due
       WHERE t.id = due.id
   RETURNING t.*`.execute(this.db);
    return rows.map(toTimer).sort((a, b) => a.runAt.getTime() - b.runAt.getTime());
  }

  async suppressIfStale(timerId: string, liveStatuses: readonly string[]): Promise<boolean> {
    const { rows } = await sql<{ id: string }>`
      UPDATE apps.due_timer t
         SET cancelled_at = now(), payload_json = payload_json || '{"_suppressed":"STALE_STATUS"}'::jsonb
       WHERE t.id = ${timerId}::uuid AND t.fired_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM apps.application a WHERE a.id = t.target_id AND a.status = ANY(${[...liveStatuses]}::text[]))
   RETURNING t.id`.execute(this.db);
    return rows.length > 0;
  }

  async markFired(id: string): Promise<void> {
    await this.db
      .updateTable('apps.due_timer')
      .set({ fired_at: sql`now()` })
      .where('id', '=', id)
      .execute();
  }

  async recordFailure(id: string, attempts: number, nextRunAt: Date, deadLetter: boolean): Promise<void> {
    await sql`
      UPDATE apps.due_timer
         SET claimed_at = NULL,
             run_at = ${nextRunAt},
             cancelled_at = CASE WHEN ${deadLetter}::boolean THEN now() ELSE cancelled_at END,
             payload_json = payload_json
               || jsonb_build_object('_attempts', ${attempts}::int,
                                     '_first_run_at', coalesce(payload_json->'_first_run_at', to_jsonb(run_at)),
                                     '_dead_letter', ${deadLetter}::boolean)
       WHERE id = ${id}::uuid`.execute(this.db);
  }
}
