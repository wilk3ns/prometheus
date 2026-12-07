import { runTx, type Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  ABORT_NOTE_CODE,
  CLAIM_NOTE_CODE,
  customerRepaid,
  type SettleArgs,
} from '../../domain/resolution.js';
import type {
  ResolutionAction,
  ResolutionOutcome,
  ResolutionSnapshot,
  ResolutionStore,
} from '../../settlement/ports.js';
import type { Trx } from '../commerce-runner.js';
import { lockOrder } from '../locks.js';
import type { ObligationWriter } from '../obligation-store.js';
import { releaseCreditsAfterRefundIn } from '../settlement-store.js';

const REFUSED = (refusal: 'STALE_SNAPSHOT'): ResolutionOutcome => ({ ok: false, refusal });

/**
 * `ResolutionStore` for `ops:resolve-obligation`: both transactions run as `ops_admin` (the role switch is part of this adapter,
 * in the same transaction and in the same order as before the extraction).
 */
export class KyselyResolutionStore implements ResolutionStore {
  constructor(
    /** A pool connected as the ops LOGIN role (`connectAsOps`). */
    private readonly db: Database,
    private readonly writer: ObligationWriter,
    private readonly ids: IdGen,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async snapshot(obligationId: string): Promise<ResolutionSnapshot | undefined> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        const r = await sql<{
          id: string;
          kind: string;
          status: string;
          order_id: string | null;
          payment_intent_id: string | null;
          ops_resolution: string | null;
          attempts: number;
          updated_at_text: string;
          applicant_id: string | null;
        }>`SELECT s.id, s.kind, s.status, s.order_id, s.payment_intent_id, s.ops_resolution, s.attempts,
                  s.updated_at::text AS updated_at_text, o.applicant_id
             FROM commerce.settlement_obligation s
             LEFT JOIN commerce."order" o ON o.id = s.order_id
            WHERE s.id = ${obligationId}::uuid`.execute(trx);
        const row = r.rows[0];
        if (row === undefined) return undefined;
        return {
          id: row.id,
          kind: row.kind,
          status: row.status,
          orderId: row.order_id,
          paymentIntentId: row.payment_intent_id,
          opsResolution: row.ops_resolution,
          attempts: row.attempts,
          updatedAtText: row.updated_at_text,
          orderApplicantId: row.applicant_id,
        };
      },
      { localRole: 'ops_admin' },
    );
  }

  resolveAsOps(
    snap: ResolutionSnapshot,
    operator: string,
    action: ResolutionAction,
    args: SettleArgs | undefined,
  ): Promise<ResolutionOutcome> {
    return runTx(this.db, 'COMMERCE', (trx) => this.commit(trx, snap, operator, action, args), {
      localRole: 'ops_admin',
    });
  }

  /** Runs inside the COMMERCE transaction: L0 is held and the session role is ops_admin. */
  private async commit(
    trx: Trx,
    snap: ResolutionSnapshot,
    operator: string,
    action: ResolutionAction,
    args: SettleArgs | undefined,
  ): Promise<ResolutionOutcome> {
    // L1 through the helper (it refuses unless L0 is held), then L2, then L6: the lock hierarchy of §4.1
    const locked = await sql<{ applicant: string | null }>`
      SELECT commerce.ops_lock_applicant_for_obligation(${snap.id}::uuid) AS applicant`.execute(trx);
    const applicant = locked.rows[0]?.applicant ?? null;
    if (snap.orderId !== null) {
      await lockOrder(trx, snap.orderId);
      const o = await trx
        .selectFrom('commerce.order')
        .select(['status', 'provider_payment_intent_id', 'applicant_id'])
        .where('id', '=', snap.orderId)
        .executeTakeFirst();
      if (o === undefined || o.applicant_id !== applicant) return REFUSED('STALE_SNAPSHOT');
      return this.commitLocked(trx, snap, operator, action, args, {
        status: o.status,
        pi: o.provider_payment_intent_id,
        applicantId: o.applicant_id,
      });
    }
    return this.commitLocked(trx, snap, operator, action, args, undefined);
  }

  private async commitLocked(
    trx: Trx,
    snap: ResolutionSnapshot,
    operator: string,
    action: ResolutionAction,
    args: SettleArgs | undefined,
    order:
      | { readonly status: string; readonly pi: string | null; readonly applicantId: string | null }
      | undefined,
  ): Promise<ResolutionOutcome> {
    const cas = await sql<{ id: string }>`
      SELECT id FROM commerce.settlement_obligation
       WHERE id = ${snap.id}::uuid AND attempts = ${snap.attempts} AND status = ${snap.status}
         AND ops_resolution IS NOT DISTINCT FROM ${snap.opsResolution}
         AND updated_at = ${snap.updatedAtText}::timestamptz
         FOR UPDATE`.execute(trx);
    if (cas.rows[0] === undefined) return REFUSED('STALE_SNAPSHOT');

    const noteCode =
      action === 'CLAIM'
        ? CLAIM_NOTE_CODE
        : action === 'ABORT_CLAIM'
          ? ABORT_NOTE_CODE
          : (args?.noteCode ?? '');
    await sql`
      INSERT INTO commerce.settlement_resolution_audit
        (obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref, payee_verified_same_as_payer)
      VALUES (${snap.id}::uuid, ${action}, ${operator},
              ${action === 'SETTLE' ? (args?.resolution ?? null) : null},
              ${action === 'SETTLE' ? (args?.externalRef ?? null) : null},
              ${noteCode}, ${action === 'SETTLE' ? (args?.ticketRef ?? null) : null},
              ${action === 'SETTLE' ? (args?.payeeVerifiedSameAsPayer ?? false) : false})`.execute(trx);

    if (action === 'CLAIM') {
      await sql`UPDATE commerce.settlement_obligation
                   SET ops_resolution = 'CLAIM_IN_PROGRESS', updated_at = now() WHERE id = ${snap.id}::uuid`.execute(
        trx,
      );
      return { ok: true, action, creditsReleased: false };
    }
    if (action === 'ABORT_CLAIM' || args === undefined) {
      await sql`UPDATE commerce.settlement_obligation
                   SET ops_resolution = NULL, updated_at = now() WHERE id = ${snap.id}::uuid`.execute(trx);
      return { ok: true, action: 'ABORT_CLAIM', creditsReleased: false };
    }

    // SETTLE: SUCCEEDED first (R-3 order), then the credit release only for a repaid FAILED order on that PaymentIntent
    await sql`UPDATE commerce.settlement_obligation
                 SET status = 'SUCCEEDED', ops_resolution = ${args.resolution}, consecutive_failures = 0,
                     last_error = NULL, updated_at = now()
               WHERE id = ${snap.id}::uuid`.execute(trx);
    await sql`UPDATE apps.due_timer SET fired_at = now()
               WHERE dedupe_key = ${`drive:${snap.id}`} AND fired_at IS NULL`.execute(trx);
    const release =
      snap.kind === 'FULL_REFUND' &&
      snap.orderId !== null &&
      order?.status === 'FAILED' &&
      order.pi === snap.paymentIntentId &&
      customerRepaid(args.resolution);
    if (release && snap.orderId !== null) {
      await releaseCreditsAfterRefundIn(trx, this.ids, snap.orderId);
      if (order?.applicantId !== null && order?.applicantId !== undefined) {
        const mail = await sql<{ obligation_id: string; inserted: boolean }>`
          SELECT obligation_id, inserted FROM commerce.ops_enqueue_mail(${snap.id}::uuid, 'failed-refund')`.execute(
          trx,
        );
        const row = mail.rows[0];
        if (row?.inserted === true) await this.writer.armIn(trx, row.obligation_id, 0);
      }
    }
    this.log({
      event: 'OBLIGATION_RESOLVED_BY_OPS',
      severity: 'P1',
      obligationId: snap.id,
      resolution: args.resolution,
      operator,
      creditsReleased: release,
    });
    return { ok: true, action: 'SETTLE', creditsReleased: release };
  }
}
