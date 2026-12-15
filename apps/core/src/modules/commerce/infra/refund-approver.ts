import { L0_ACQUIRE_SQL, asTxScope, pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { ObligationWriter } from './obligation-store.js';

/** SQLSTATE 42501 messages `commerce.approve_refund_request` raises (TC-21 section 6): the only refusals this adapter translates. */
const REFUSALS = {
  REFUND_APPROVER_ROLE: 'ROLE',
  REFUND_APPROVAL_CAP_EXCEEDED: 'CAP_EXCEEDED',
  REFUND_APPROVER_IS_CREATOR: 'IS_CREATOR',
  REFUND_APPROVAL_STEP_UP_MISSING: 'STEP_UP_MISSING',
} as const;
type RefusalCode = (typeof REFUSALS)[keyof typeof REFUSALS];

export interface PendingRefundRow {
  readonly id: string;
  readonly category: string;
  readonly groupKey: string;
  readonly amountCents: bigint | null;
  readonly ageSeconds: number;
  readonly legs: number;
}

export type ApprovalAnswer =
  | {
      readonly kind: 'APPROVED';
      /** Legs released by THIS call (empty when the request was already approved). */
      readonly newlyApproved: readonly string[];
      /** `true` when THIS call's step-up approved the request (a concurrent loser, or a replay, answers `false`: it made no approval). */
      readonly approvedHere: boolean;
      readonly legs: number;
      readonly amountCents: bigint | null;
      readonly category: string;
    }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly code: RefusalCode };

interface RequestRow {
  readonly id: string;
  readonly status: string;
  readonly amount_eur_cents: string | null;
  readonly category: string;
}

/**
 * One refund approval INSIDE the ops-api's admin transaction (TC-21 B-5 on the runner, architect M-C1 C1 section 3): the runner has already
 * verified the WebAuthn step-up and CONSUMED its challenge in this transaction, so the SQL function sees `consumed_at = now()`; this adapter holds
 * no second consume path. In order: L0 (the commerce lock hierarchy starts here; the challenge row lock the runner took has no other owner, so no
 * cycle) -> `approve_refund_request` -> `armIn` per released leg -> close the tickets. The audit row is the runner's.
 *
 * The function is SECURITY DEFINER and the only path that moves an obligation out of AWAITING_APPROVAL; nothing here can release a leg by itself.
 * The driver is not kicked from here (the running core's tick claims the armed timers).
 */
export class KyselyRefundApprover {
  constructor(
    private readonly writer: ObligationWriter,
    private readonly incidents: IncidentSinkPort,
  ) {}

  /** The queue, oldest first: ids, category, amounts and ages only (no PII). */
  async listPending(tx: TxScope): Promise<readonly PendingRefundRow[]> {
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
      toKysely(tx),
    );
    return r.rows.map((x) => ({
      id: x.id,
      category: x.category,
      groupKey: x.group_key,
      amountCents: x.amount === null ? null : BigInt(x.amount),
      ageSeconds: Number(x.age_s),
      legs: Number(x.legs),
    }));
  }

  async approve(
    tx: TxScope,
    input: { readonly requestId: string; readonly adminId: string; readonly challengeSha256: string },
  ): Promise<ApprovalAnswer> {
    const trx = toKysely(tx);
    await sql.raw(L0_ACQUIRE_SQL).execute(trx);
    const req = await sql<RequestRow>`
      SELECT id, status, amount_eur_cents::text AS amount_eur_cents, category
        FROM commerce.refund_approval_request WHERE id = ${input.requestId}::uuid`.execute(trx);
    const row = req.rows[0];
    if (row === undefined) return { kind: 'NOT_FOUND' };
    const amountCents = row.amount_eur_cents === null ? null : BigInt(row.amount_eur_cents);
    const legs = await this.legIds(tx, input.requestId);
    // idempotent: an already approved request answers without releasing anything
    if (row.status === 'APPROVED')
      return {
        kind: 'APPROVED',
        newlyApproved: [],
        approvedHere: false,
        legs: legs.length,
        amountCents,
        category: row.category,
      };
    // a refusal is an answer, not a poisoned transaction: the SAVEPOINT keeps the caller's transaction usable until it rolls back by itself
    await sql`SAVEPOINT approve_refund`.execute(trx);
    let released: ReadonlyArray<{ obligation_id: string; newly_approved: boolean }>;
    try {
      released = (
        await sql<{ obligation_id: string; newly_approved: boolean }>`
          SELECT * FROM commerce.approve_refund_request(${input.requestId}::uuid, ${input.adminId}::uuid, ${input.challengeSha256}::bpchar)`.execute(
          trx,
        )
      ).rows;
      await sql`RELEASE SAVEPOINT approve_refund`.execute(trx);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const refused = pgErrorCode(error) === '42501' ? REFUSALS[message as keyof typeof REFUSALS] : undefined;
      if (refused === undefined) throw error;
      await sql`ROLLBACK TO SAVEPOINT approve_refund`.execute(trx);
      return { kind: 'REFUSED', code: refused };
    }
    const newly = released.filter((l) => l.newly_approved).map((l) => l.obligation_id);
    for (const id of newly) await this.writer.armIn(trx, id, 0);
    await this.closeTickets(tx, input.requestId);
    const approvedHere = await this.flippedBy(tx, input.requestId, input.challengeSha256);
    return {
      kind: 'APPROVED',
      newlyApproved: newly,
      approvedHere,
      legs: released.length,
      amountCents,
      category: row.category,
    };
  }

  /**
   * `true` when this transaction's step-up challenge is the one that approved the request. The challenge is single-use and consumed in this
   * transaction, so it identifies the approver that flipped the status even for a request with no legs (where `newly_approved` is silent).
   */
  private async flippedBy(tx: TxScope, requestId: string, challengeSha256: string): Promise<boolean> {
    const r = await sql`
      SELECT 1 FROM commerce.refund_approval_request
       WHERE id = ${requestId}::uuid AND status = 'APPROVED' AND step_up_challenge_sha256 = ${challengeSha256}`.execute(
      toKysely(tx),
    );
    return r.rows.length === 1;
  }

  private async legIds(tx: TxScope, requestId: string): Promise<readonly string[]> {
    const r = await sql<{ id: string }>`
      SELECT id FROM commerce.settlement_obligation WHERE refund_approval_request_id = ${requestId}::uuid ORDER BY id`.execute(
      toKysely(tx),
    );
    return r.rows.map((x) => x.id);
  }

  /** B-5 step 5: the request's tickets close; the erasure tickets only when no awaiting leg remains for that applicant. */
  private async closeTickets(tx: TxScope, requestId: string): Promise<void> {
    const trx = toKysely(tx);
    const scope = asTxScope(trx);
    for (const kind of ['refund-approval', 'refund-sla40', 'refund-overdue', 'refund-stale20'] as const)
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
}
