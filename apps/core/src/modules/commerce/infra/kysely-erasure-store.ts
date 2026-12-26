import { asTxScope, type Database, type DB, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Kysely } from 'kysely';
import {
  DISPUTE_HOLD_DAYS,
  decideErasure,
  type ErasureFacts,
  type ErasureOutcome,
} from '../domain/erasure.js';
import type { CommerceRunner, Trx } from './commerce-runner.js';
import { forfeitApplicantCreditsIn } from './credit-ledger.js';
import { lockAllOrdersOf, lockApplicantForErasure } from './locks.js';

type Queryable = Kysely<DB>;

/**
 * SQL of U-2 on the commerce side (ENG-T4 §4.4). D1 and the quote cleanup run OUTSIDE L0; D3b is one `commerceTx`:
 * `L0 -> L1 FOR UPDATE -> every order FOR UPDATE`, and ONLY THEN, as separate statements (READ COMMITTED: each one
 * reads what the lock holders committed), the erasure flag and the payment predicate are verified and the erasure
 * statements run. A check made before the locks, or in the same statement as the lock, would be a check-then-act race.
 */
export class KyselyErasureStore {
  constructor(
    private readonly db: Database,
    private readonly runner: Pick<CommerceRunner, 'http'>,
    private readonly ids: IdGen,
  ) {}

  /** D1: stamps the erasure flag (it stops new orders and checkouts; quotes stay allowed, a quote is the shopper withdrawing the request, M-k). `false` when the applicant is gone. */
  async markRequested(
    applicantId: string,
    requirePending: boolean,
  ): Promise<'MARKED' | 'GONE' | 'NOT_PENDING'> {
    // CAS of the system retry: a request the user withdrew (both flags NULL) is NOT resurrected by the sweep
    const r = await sql`
      UPDATE identity.applicant SET deletion_requested_at = coalesce(deletion_requested_at, now())
       WHERE id = ${applicantId}::uuid
         AND (NOT ${requirePending} OR first_deletion_requested_at IS NOT NULL)`.execute(this.db);
    if (Number(r.numAffectedRows ?? 0n) > 0) return 'MARKED';
    const exists = await sql`SELECT 1 FROM identity.applicant WHERE id = ${applicantId}::uuid`.execute(
      this.db,
    );
    return exists.rows.length > 0 ? 'NOT_PENDING' : 'GONE';
  }

  /** F-4: quotes are a pure cache; deleted outside L0 so a large account never holds the mutex for them. */
  async deleteQuotes(applicantId: string): Promise<number> {
    return deleteQuotesIn(this.db, applicantId);
  }

  /**
   * M-k: the sticky DSR clock starts the first time a deletion is refused while a refund is still owed. Returns whether
   * THIS call started it (the P0 pages only then); an already running clock is left untouched.
   */
  async startDsrClock(applicantId: string): Promise<boolean> {
    const r = await sql`
      UPDATE identity.applicant SET first_deletion_requested_at = now()
       WHERE id = ${applicantId}::uuid AND first_deletion_requested_at IS NULL`.execute(this.db);
    return Number(r.numAffectedRows ?? 0n) > 0;
  }

  /** D3a: the payment facts without any lock (advisory; D3b repeats them under the locks). */
  facts(applicantId: string): Promise<ErasureFacts> {
    return factsIn(this.db, applicantId);
  }

  /**
   * D3b. `erase` is the identity module's part (OTP purge + the SECURITY DEFINER cascade) and runs LAST, inside the
   * same transaction. Every refusal is returned BEFORE a single erasure statement ran, so committing is harmless.
   */
  erase(applicantId: string, erase: (tx: TxScope) => Promise<boolean>): Promise<ErasureOutcome> {
    return this.runner.http(applicantId, async (trx): Promise<ErasureOutcome> => {
      if (!(await lockApplicantForErasure(trx, applicantId))) return { kind: 'APPLICANT_GONE' };
      await lockAllOrdersOf(trx, applicantId);
      // ---- separate statements from here: they see everything committed before the locks were granted ----
      const flag = await sql<{ requested: boolean }>`
        SELECT deletion_requested_at IS NOT NULL AS requested FROM identity.applicant
         WHERE id = ${applicantId}::uuid`.execute(trx);
      if (flag.rows[0]?.requested !== true) return { kind: 'NOT_REQUESTED' };
      const facts = await factsIn(trx, applicantId);
      const reason = decideErasure(facts);
      if (reason !== undefined) return { kind: 'BLOCKED', reason, facts };
      const credits = await forfeitApplicantCreditsIn(trx, this.ids, applicantId);
      if ('reservedHeadId' in credits) {
        return {
          kind: 'BLOCKED',
          reason: 'SETTLEMENT_IN_FLIGHT',
          facts,
          orphanReservedHeadId: credits.reservedHeadId,
        };
      }
      await redactCommerceRecordsIn(trx, applicantId);
      return (await erase(asTxScope(trx))) ? { kind: 'ERASED' } : { kind: 'APPLICANT_GONE' };
    });
  }
}

/** The statements of D3b that remove the person from commerce and compliance records. */
async function redactCommerceRecordsIn(trx: Queryable, applicantId: string): Promise<void> {
  await deleteQuotesIn(trx, applicantId);
  await sql`SELECT compliance.redact_for_account_delete(${applicantId}::uuid)`.execute(trx);
  // NEW-2 / R-12: the 7-year accounting rows stay, with no applicant and no plaintext PII (minor or adult payer)
  await trx
    .updateTable('commerce.order')
    .set({ applicant_id: null, guardian_name: null, guardian_email: null, payer_email: null })
    .where('applicant_id', '=', applicantId)
    .execute();
}

export type ReplayedErasure =
  | { readonly kind: 'APPLICANT_GONE' }
  /** `warnings`: payment facts of the restored data that would have PAUSED a new request. This one already happened, so it is applied and they are reported. */
  | { readonly kind: 'ERASED'; readonly warnings: readonly string[] };

/**
 * A restore replays an erasure that HAD happened before the data was rolled back (`selfhost:restore`). The same locks and the same erasing statements as D3b, inside the caller's commerce
 * transaction, without its two gates: the request flag (the backup predates the request) and the payment predicate (it passed when the erasure was executed; a stale open order in the backup
 * must not bring the person back). `identityErase` runs last, as in D3b.
 */
export async function replayErasureIn(
  trx: Trx,
  ids: IdGen,
  applicantId: string,
  identityErase: (tx: TxScope) => Promise<boolean>,
): Promise<ReplayedErasure> {
  if (!(await lockApplicantForErasure(trx, applicantId))) return { kind: 'APPLICANT_GONE' };
  await lockAllOrdersOf(trx, applicantId);
  // the database erases only an account whose erasure was asked for; the restored row predates the request
  await sql`UPDATE identity.applicant SET deletion_requested_at = coalesce(deletion_requested_at, now())
             WHERE id = ${applicantId}::uuid`.execute(trx);
  const reason = decideErasure(await factsIn(trx, applicantId));
  const warnings: string[] = reason === undefined ? [] : [reason];
  const credits = await forfeitApplicantCreditsIn(trx, ids, applicantId);
  if ('reservedHeadId' in credits) warnings.push('RESERVED_CREDIT');
  await redactCommerceRecordsIn(trx, applicantId);
  return (await identityErase(asTxScope(trx))) ? { kind: 'ERASED', warnings } : { kind: 'APPLICANT_GONE' };
}

/**
 * A restore puts back a request that was made after the backup and was still waiting: both flags with the instant it really had, so its GDPR Art. 12(3) clock is not restarted, and the sweep of paused
 * requests executes it like any other. An earlier instant of the restored row stays. `false` when the account is not in the restored data.
 */
export async function requeueErasureRequest(
  db: Database,
  applicantId: string,
  requestedAt: string,
): Promise<boolean> {
  const r = await sql`
    UPDATE identity.applicant
       SET deletion_requested_at = least(deletion_requested_at, ${requestedAt}::timestamptz),
           first_deletion_requested_at = least(first_deletion_requested_at, ${requestedAt}::timestamptz)
     WHERE id = ${applicantId}::uuid`.execute(db);
  return Number(r.numAffectedRows ?? 0n) > 0;
}

async function deleteQuotesIn(q: Queryable, applicantId: string): Promise<number> {
  const r = await q.deleteFrom('commerce.quote').where('applicant_id', '=', applicantId).executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** The four payment facts of `decideErasure`, in ONE statement (a consistent snapshot of one instant). */
async function factsIn(q: Queryable, applicantId: string): Promise<ErasureFacts> {
  const open = sql`so.status IN ('AWAITING_APPROVAL', 'PENDING', 'VENDOR_PENDING')`;
  const terminal = sql`coalesce(so.dispute_status, 'needs_response') IN ('won', 'lost', 'warning_closed')`;
  const young = sql`so.created_at > now() - ${DISPUTE_HOLD_DAYS} * interval '1 day'`;
  const mine = sql`JOIN commerce."order" o ON o.id = so.order_id WHERE o.applicant_id = ${applicantId}::uuid`;
  const r = await sql<{
    open_order: boolean;
    open_ob: boolean;
    manual: boolean;
    awaiting: boolean;
    dispute: boolean;
  }>`
    SELECT
      EXISTS (SELECT 1 FROM commerce."order" WHERE applicant_id = ${applicantId}::uuid
                 AND status IN ('PENDING_PAYMENT', 'PENDING_PARENT')) AS open_order,
      EXISTS (SELECT 1 FROM commerce.settlement_obligation so ${mine} AND ${open}
                 AND NOT (so.kind = 'DISPUTE' AND NOT (${terminal}) AND NOT (${young}))) AS open_ob,
      EXISTS (SELECT 1 FROM commerce.settlement_obligation so ${mine}
                 AND so.status = 'MANUAL_PAYOUT_REQUIRED') AS manual,
      EXISTS (SELECT 1 FROM commerce.settlement_obligation so ${mine}
                 AND so.status = 'AWAITING_APPROVAL') AS awaiting,
      EXISTS (SELECT 1 FROM commerce.settlement_obligation so ${mine}
                 AND so.kind = 'DISPUTE' AND NOT (${terminal}) AND ${young}) AS dispute`.execute(q);
  const row = r.rows[0];
  return {
    openOrder: row?.open_order === true,
    openObligation: row?.open_ob === true,
    manualRefundPending: row?.manual === true,
    refundAwaitingApproval: row?.awaiting === true,
    openDispute: row?.dispute === true,
  };
}
