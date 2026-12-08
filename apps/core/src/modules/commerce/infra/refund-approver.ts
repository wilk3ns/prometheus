import { asTxScope, pgErrorCode } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type {
  ApprovalResult,
  PendingRefundRequest,
  RefundApprovalPort,
  RefundApprover,
} from '../app/ports.js';
import { refundApprovePayloadSha256 } from '../domain/refund-approval.js';
import type { Trx } from './commerce-runner.js';
import type { ObligationWriter } from './obligation-store.js';

/** SQLSTATE 42501 messages the approval functions raise (TC-21 section 6): the only refusals this adapter translates. */
const REFUSALS: Readonly<Record<string, Extract<ApprovalResult, { kind: 'REFUSED' }>['code']>> = {
  REFUND_APPROVER_ROLE: 'ROLE',
  REFUND_APPROVAL_CAP_EXCEEDED: 'CAP_EXCEEDED',
  REFUND_APPROVAL_STEP_UP_MISSING: 'STEP_UP_MISSING',
};

interface RequestRow {
  readonly id: string;
  readonly status: string;
  readonly group_key: string;
  readonly amount_eur_cents: string | null;
  readonly category: string;
}

/**
 * One refund-approval transaction (TC-21 B-5), READ COMMITTED on the approver login:
 *   L0 -> (ADMIN) consume the bound step-up challenge -> the SQL approval function -> `armIn` per released leg -> close the tickets
 *   -> (ADMIN) audit row. The caller kicks the driver AFTER the commit. `run` is the composition's choice of commerce lane.
 *
 * The functions are SECURITY DEFINER and the only path that moves an obligation out of AWAITING_APPROVAL; nothing here can release a leg
 * by itself. The interim CLI wraps ONLY its function call in `SET LOCAL ROLE ops_admin`, so every other statement (arming, tickets)
 * runs with the login's own inherited privileges.
 */
export class KyselyRefundApprover implements RefundApprovalPort {
  constructor(
    private readonly run: <T>(work: (trx: Trx) => Promise<T>) => Promise<T>,
    private readonly ids: IdGen,
    private readonly writer: ObligationWriter,
    private readonly incidents: IncidentSinkPort,
  ) {}

  async approve(requestId: string, approver: RefundApprover): Promise<ApprovalResult> {
    try {
      return await this.approveIn(requestId, approver);
    } catch (error) {
      // the refusal aborted the transaction: a consumed challenge rolled back with it
      if (error instanceof RefundRefused) return { kind: 'REFUSED', code: error.code };
      throw error;
    }
  }

  private approveIn(requestId: string, approver: RefundApprover): Promise<ApprovalResult> {
    return this.run(async (trx) => {
      const req = await sql<RequestRow>`
        SELECT id, status, group_key, amount_eur_cents::text AS amount_eur_cents, category
          FROM commerce.refund_approval_request WHERE id = ${requestId}::uuid`.execute(trx);
      const row = req.rows[0];
      if (row === undefined) return { kind: 'NOT_FOUND' };
      // idempotent: an already approved request answers before any challenge is consumed
      if (row.status === 'APPROVED')
        return { kind: 'APPROVED', newlyApproved: [], obligationIds: await this.legs(trx, requestId) };
      const amount = row.amount_eur_cents === null ? null : BigInt(row.amount_eur_cents);
      if (approver.kind === 'ADMIN') {
        const payloadSha = refundApprovePayloadSha256({
          requestId,
          groupKey: row.group_key,
          amountCents: amount,
        });
        const consumed = await sql`
          UPDATE ops.admin_webauthn_challenge SET consumed_at = now()
           WHERE challenge_sha256 = ${approver.stepUpChallengeSha256} AND admin_user_id = ${approver.adminUserId}::uuid
             AND purpose = 'STEP_UP' AND action_type = 'REFUND_APPROVE' AND payload_sha256 = ${payloadSha}
             AND consumed_at IS NULL AND expires_at >= now()
          RETURNING 1`.execute(trx);
        if (consumed.rows.length === 0) return { kind: 'STEP_UP_INVALID' };
      }
      const released = await this.release(trx, requestId, approver);
      const newly = released.legs.filter((l) => l.newly_approved).map((l) => l.obligation_id);
      for (const id of newly) await this.writer.armIn(trx, id, 0);
      await this.closeTickets(trx, requestId);
      // the WORM audit row records the approval THIS transaction made: a concurrent loser (idempotent answer) writes none
      if (approver.kind === 'ADMIN' && (await this.flippedBy(trx, requestId, approver)))
        await this.audit(trx, requestId, row, approver);
      return {
        kind: 'APPROVED',
        newlyApproved: newly,
        obligationIds: released.legs.map((l) => l.obligation_id),
      };
    });
  }

  /** `approve_refund_request($1, $2, $3::bpchar)` (ADMIN) or the ops_admin CLI function (OPS_CLI); a known 42501 refusal throws RefundRefused. */
  private async release(
    trx: Trx,
    requestId: string,
    approver: RefundApprover,
  ): Promise<{ readonly legs: ReadonlyArray<{ obligation_id: string; newly_approved: boolean }> }> {
    try {
      if (approver.kind === 'ADMIN') {
        const r = await sql<{ obligation_id: string; newly_approved: boolean }>`
          SELECT * FROM commerce.approve_refund_request(${requestId}::uuid, ${approver.adminUserId}::uuid, ${approver.stepUpChallengeSha256}::bpchar)`.execute(
          trx,
        );
        return { legs: r.rows };
      }
      await sql`SET LOCAL ROLE ops_admin`.execute(trx);
      const r = await sql<{ obligation_id: string; newly_approved: boolean }>`
        SELECT * FROM commerce.approve_refund_request_cli(${requestId}::uuid, ${approver.operator}, ${approver.ticketRef})`.execute(
        trx,
      );
      await sql`RESET ROLE`.execute(trx);
      return { legs: r.rows };
    } catch (error) {
      const code = pgErrorCode(error);
      const message = error instanceof Error ? error.message : '';
      const refused = code === '42501' ? REFUSALS[message] : undefined;
      if (refused === undefined) throw error;
      // the failed statement aborted the transaction: throwing is the only safe exit; `approve` maps it to a refusal
      throw new RefundRefused(refused);
    }
  }

  /** The queue (CLI `list`): runs on the approver login through the SELECT it inherits from app_core. */
  listPending(): Promise<readonly PendingRefundRequest[]> {
    return this.run(async (trx) => {
      const r = await sql<{
        id: string;
        category: string;
        group_key: string;
        amount: string | null;
        age_s: string;
        legs: string;
      }>`
        SELECT r.id, r.category, r.group_key, r.amount_eur_cents::text AS amount,
               extract(epoch FROM now() - r.created_at)::bigint::text AS age_s,
               (SELECT count(*) FROM commerce.settlement_obligation s WHERE s.refund_approval_request_id = r.id)::text AS legs
          FROM commerce.refund_approval_request r WHERE r.status = 'PENDING_APPROVAL' ORDER BY r.created_at, r.id`.execute(
        trx,
      );
      return r.rows.map((x) => ({
        id: x.id,
        category: x.category,
        groupKey: x.group_key,
        amountCents: x.amount === null ? null : BigInt(x.amount),
        ageS: Number(x.age_s),
        legs: Number(x.legs),
      }));
    });
  }

  private async legs(trx: Trx, requestId: string): Promise<readonly string[]> {
    const r = await sql<{ id: string }>`
      SELECT id FROM commerce.settlement_obligation WHERE refund_approval_request_id = ${requestId}::uuid ORDER BY id`.execute(
      trx,
    );
    return r.rows.map((x) => x.id);
  }

  /** B-5 step 5: the request's tickets close; the erasure tickets only when no awaiting leg remains for that applicant. */
  private async closeTickets(trx: Trx, requestId: string): Promise<void> {
    const scope = asTxScope(trx);
    for (const kind of ['refund-approval', 'refund-overdue', 'refund-stale20'] as const)
      await this.incidents.resolveIn(scope, incidentKey(kind, requestId), 'REFUND_APPROVED');
    const owner = await sql<{ applicant_id: string; still_waiting: boolean }>`
      SELECT o.applicant_id,
             EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                       JOIN commerce.refund_approval_request r ON r.id = s.refund_approval_request_id
                       JOIN commerce."order" o2 ON o2.id = r.order_id
                      WHERE s.status = 'AWAITING_APPROVAL' AND o2.applicant_id = o.applicant_id) AS still_waiting
        FROM commerce.refund_approval_request r JOIN commerce."order" o ON o.id = r.order_id
       WHERE r.id = ${requestId}::uuid AND o.applicant_id IS NOT NULL`.execute(trx);
    const a = owner.rows[0];
    if (a === undefined || a.still_waiting) return;
    for (const kind of ['refund-erasure', 'refund-erasure-d20'] as const)
      await this.incidents.resolveIn(scope, incidentKey(kind, a.applicant_id), 'REFUND_APPROVED');
  }

  /**
   * `true` when this transaction's step-up challenge is the one that approved the request. The challenge is single-use and consumed in this
   * transaction, so it identifies the approver that flipped the status even for a request with no legs (where `newly_approved` is silent).
   */
  private async flippedBy(
    trx: Trx,
    requestId: string,
    a: Extract<RefundApprover, { kind: 'ADMIN' }>,
  ): Promise<boolean> {
    const r = await sql`
      SELECT 1 FROM commerce.refund_approval_request
       WHERE id = ${requestId}::uuid AND status = 'APPROVED' AND step_up_challenge_sha256 = ${a.stepUpChallengeSha256}`.execute(
      trx,
    );
    return r.rows.length === 1;
  }

  private async audit(
    trx: Trx,
    requestId: string,
    before: RequestRow,
    a: Extract<RefundApprover, { kind: 'ADMIN' }>,
  ): Promise<void> {
    await sql`
      INSERT INTO ops.admin_audit_log (event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json,
                                       reason, step_up_challenge_sha256, ip_hmac)
      VALUES (${this.ids.next()}::uuid, ${a.adminUserId}::uuid, ${a.adminRole}, 'REFUND_APPROVE', 'REFUND_APPROVAL_REQUEST', ${requestId},
              ${JSON.stringify({ status: before.status, amount_eur_cents: before.amount_eur_cents, category: before.category })}::jsonb,
              ${JSON.stringify({ status: 'APPROVED', amount_eur_cents: before.amount_eur_cents, category: before.category })}::jsonb,
              ${a.reason}, ${a.stepUpChallengeSha256}, ${a.ipHmac})`.execute(trx);
  }
}

class RefundRefused extends Error {
  override readonly name = 'RefundRefused';
  constructor(readonly code: 'ROLE' | 'CAP_EXCEEDED' | 'STEP_UP_MISSING') {
    super(code);
  }
}
