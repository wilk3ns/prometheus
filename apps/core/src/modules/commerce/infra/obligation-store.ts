import type { Database } from '@prometheus/db';
import { runTx } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Selectable } from 'kysely';
import type { DB } from '@prometheus/db';
import {
  DRIVE_TIMER,
  KIND_PRIORITY,
  LEASE_MS,
  RESERVED_MAX_PRIORITY,
  backoffMs,
  isRefundKind,
  type ObligationKind,
  type ObligationStatus,
  type RefundKind,
} from '../domain/obligations.js';
import type { Trx } from './commerce-runner.js';

/**
 * `commerce.settlement_obligation` + its `COMMERCE_DRIVE` timer (ENG-T4 §4.1 items 1-2). The timer row carries the
 * schedule (`run_at`); the obligation row carries the state. Every write that creates an obligation does so inside
 * the business transaction that made it necessary (`enqueueIn`), so there is never a state change without its
 * follow-up and never a follow-up without its state change.
 */
interface NewObligationBase {
  readonly dedupeKey: string;
  readonly orderId?: string | null;
  readonly orderItemId?: string | null;
  readonly paymentIntentId?: string | null;
  readonly amountCents?: bigint | null;
  readonly reasonCode: string;
  /** Delay before the first attempt (default: immediately). */
  readonly delayMs?: number;
}

/**
 * A refund kind REQUIRES its approval request (FO-T6-1): it is inserted `AWAITING_APPROVAL` with no timer, and only the approval
 * function releases it. Any other kind is born `PENDING` with its timer. The union makes a refund without a request unrepresentable.
 */
export type NewObligation =
  | (NewObligationBase & { readonly kind: RefundKind; readonly refundApprovalRequestId: string })
  | (NewObligationBase & { readonly kind: Exclude<ObligationKind, RefundKind> });

export interface ObligationRow {
  readonly id: string;
  readonly dedupeKey: string;
  readonly kind: ObligationKind;
  readonly orderId: string | null;
  readonly orderItemId: string | null;
  readonly paymentIntentId: string | null;
  readonly amountCents: bigint | null;
  readonly reasonCode: string;
  readonly status: ObligationStatus;
  readonly refundApprovalRequestId: string | null;
  readonly releasedAt: Date | null;
  readonly failureEpoch: number;
  readonly vendorRefundId: string | null;
  readonly attempts: number;
  readonly consecutiveFailures: number;
  readonly firstCreateSentAt: Date | null;
  readonly firstSucceededAt: Date | null;
  readonly disputeStatus: string | null;
  readonly opsResolution: string | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
}

export function toObligation(r: Selectable<DB['commerce.settlement_obligation']>): ObligationRow {
  return {
    id: r.id,
    dedupeKey: r.dedupe_key,
    kind: r.kind as ObligationKind,
    orderId: r.order_id,
    orderItemId: r.order_item_id,
    paymentIntentId: r.payment_intent_id,
    amountCents: r.amount_eur_cents === null ? null : BigInt(r.amount_eur_cents),
    reasonCode: r.reason_code,
    status: r.status as ObligationStatus,
    refundApprovalRequestId: r.refund_approval_request_id,
    releasedAt: r.released_at,
    failureEpoch: r.failure_epoch,
    vendorRefundId: r.vendor_refund_id,
    attempts: r.attempts,
    consecutiveFailures: r.consecutive_failures,
    firstCreateSentAt: r.first_create_sent_at,
    firstSucceededAt: r.first_succeeded_at,
    disputeStatus: r.dispute_status,
    opsResolution: r.ops_resolution,
    lastError: r.last_error,
    createdAt: r.created_at,
  };
}

const OPEN: readonly string[] = ['PENDING', 'VENDOR_PENDING'];
export const isOpen = (s: ObligationStatus): boolean => OPEN.includes(s);

function refundRequestOf(n: NewObligation): string {
  if (!isRefundKind(n.kind) || !('refundApprovalRequestId' in n))
    throw new Error('a refund obligation needs its approval request');
  return n.refundApprovalRequestId;
}

/** A claim handed to a handler: the row and the attempt number that fences every vendor write. */
export interface Claimed {
  readonly ob: ObligationRow;
  readonly mine: number;
}

export type SettleStatus = 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED';

export class ObligationWriter {
  constructor(
    private readonly ids: IdGen,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /**
   * `enqueueIn(trx, row)`: `INSERT ... ON CONFLICT (dedupe_key) DO NOTHING`. On a conflict the existing row is
   * re-read; a different shape logs P0 `OBLIGATION_KEY_CLASH` (never throws: the existing promise stands) and an open
   * row is nudged. Never touches `consecutive_failures` (M-5: user-triggered writes must not reset the backoff).
   */
  async enqueueIn(trx: Trx, n: NewObligation): Promise<{ readonly id: string; readonly inserted: boolean }> {
    const id = this.ids.next();
    const inserted = await trx
      .insertInto('commerce.settlement_obligation')
      .values({
        id,
        dedupe_key: n.dedupeKey,
        kind: n.kind,
        order_id: n.orderId ?? null,
        order_item_id: n.orderItemId ?? null,
        payment_intent_id: n.paymentIntentId ?? null,
        amount_eur_cents:
          n.amountCents === null || n.amountCents === undefined ? null : n.amountCents.toString(),
        reason_code: n.reasonCode,
        ...(isRefundKind(n.kind)
          ? { status: 'AWAITING_APPROVAL', refund_approval_request_id: refundRequestOf(n) }
          : {}),
      })
      .onConflict((oc) => oc.column('dedupe_key').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted !== undefined) {
      // M-6: a refund obligation arms NO timer before approval (the approval transaction arms it); the claim query would skip it anyway
      if (!isRefundKind(n.kind)) await this.armIn(trx, id, n.delayMs ?? 0);
      return { id, inserted: true };
    }
    const existing = await trx
      .selectFrom('commerce.settlement_obligation')
      .selectAll()
      .where('dedupe_key', '=', n.dedupeKey)
      .executeTakeFirstOrThrow();
    const row = toObligation(existing);
    if (
      row.kind !== n.kind ||
      row.paymentIntentId !== (n.paymentIntentId ?? null) ||
      (n.orderId !== undefined && n.orderId !== null && row.orderId !== null && row.orderId !== n.orderId) ||
      (isRefundKind(n.kind) && row.refundApprovalRequestId !== refundRequestOf(n))
    ) {
      this.log({ event: 'OBLIGATION_KEY_CLASH', severity: 'P0', dedupeKey: n.dedupeKey, kind: n.kind });
    }
    if (isOpen(row.status)) await this.nudgeIn(trx, row.id);
    return { id: row.id, inserted: false };
  }

  /** Schedules the obligation's `COMMERCE_DRIVE` timer. */
  async armIn(trx: Trx, obligationId: string, delayMs: number): Promise<void> {
    await trx
      .insertInto('apps.due_timer')
      .values({
        id: this.ids.next(),
        kind: DRIVE_TIMER.kind,
        dedupe_key: DRIVE_TIMER.dedupeKey(obligationId),
        target_id: obligationId,
        payload_json: DRIVE_TIMER.payloadJson,
        run_at: sql<Date>`now() + ${delayMs} * interval '1 millisecond'`,
      })
      .onConflict((oc) => oc.column('dedupe_key').doNothing())
      .execute();
  }

  /** Pulls an open obligation's timer forward to now. Touches nothing else: `consecutive_failures` is NEVER reset. */
  async nudgeIn(trx: Trx, obligationId: string): Promise<void> {
    await trx
      .updateTable('apps.due_timer')
      .set({ run_at: sql<Date>`LEAST(run_at, now())` })
      .where('dedupe_key', '=', `drive:${obligationId}`)
      .where('fired_at', 'is', null)
      .where('cancelled_at', 'is', null)
      .execute();
  }

  /**
   * Re-opens a SUCCEEDED refund row on a late `refund.failed` / `refund.updated` so the machine re-checks it, unless
   * ops settled it (R-6). The status goes back to VENDOR_PENDING (the vendor's word is what changed).
   */
  async reopenRefundIn(trx: Trx, obligationId: string): Promise<boolean> {
    const r = await trx
      .updateTable('commerce.settlement_obligation')
      .set({ status: 'VENDOR_PENDING', updated_at: sql`now()` })
      .where('id', '=', obligationId)
      .where('status', '=', 'SUCCEEDED')
      .where('kind', 'in', ['FULL_REFUND', 'PARTIAL_REFUND'])
      .where('ops_resolution', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (r === undefined) return false;
    await trx
      .updateTable('apps.due_timer')
      .set({ run_at: sql<Date>`now()`, fired_at: null })
      .where('dedupe_key', '=', `drive:${obligationId}`)
      .where('cancelled_at', 'is', null)
      .execute();
    return true;
  }

  /**
   * Settles in the caller's transaction, fenced by `attempts = mine` and an open status. Returns false when the
   * fence no longer holds (a newer claim exists, or ops / another path settled it): the caller rolls back.
   */
  async settleIn(trx: Trx, claimed: Claimed, status: SettleStatus, reasonCode?: string): Promise<boolean> {
    const r = await trx
      .updateTable('commerce.settlement_obligation')
      .set({
        status,
        consecutive_failures: 0,
        last_error: null,
        updated_at: sql`now()`,
        ...(reasonCode === undefined ? {} : { reason_code: reasonCode }),
      })
      .where('id', '=', claimed.ob.id)
      .where('attempts', '=', claimed.mine)
      .where('status', 'in', [...OPEN])
      .returning('id')
      .executeTakeFirst();
    if (r === undefined) return false;
    await this.retireTimerIn(trx, claimed.ob.id);
    return true;
  }

  /**
   * Settles an OPEN obligation that the business transaction itself fulfilled (the inline close of an order with no intent), claimed or
   * not: the caller holds the order lock, so a handler that claimed it meanwhile finds nothing left to do and loses its fence.
   */
  async settleOpenIn(
    trx: Trx,
    obligationId: string,
    status: SettleStatus,
    reasonCode: string,
  ): Promise<void> {
    const r = await trx
      .updateTable('commerce.settlement_obligation')
      .set({
        status,
        consecutive_failures: 0,
        last_error: null,
        updated_at: sql`now()`,
        reason_code: reasonCode,
      })
      .where('id', '=', obligationId)
      .where('status', 'in', [...OPEN])
      .returning('id')
      .executeTakeFirst();
    if (r !== undefined) await this.retireTimerIn(trx, obligationId);
  }

  private async retireTimerIn(trx: Trx, obligationId: string): Promise<void> {
    await trx
      .updateTable('apps.due_timer')
      .set({ fired_at: sql<Date>`now()` })
      .where('dedupe_key', '=', `drive:${obligationId}`)
      .where('fired_at', 'is', null)
      .execute();
  }

  /** Moves an open obligation's next attempt to `now() + delayMs` WITHOUT counting a failure (fenced by `attempts`). */
  async retimeIn(trx: Trx, claimed: Claimed, delayMs: number): Promise<boolean> {
    const r = await trx
      .updateTable('commerce.settlement_obligation')
      .set({ updated_at: sql`now()` })
      .where('id', '=', claimed.ob.id)
      .where('attempts', '=', claimed.mine)
      .where('status', 'in', [...OPEN])
      .returning('id')
      .executeTakeFirst();
    if (r === undefined) return false;
    await trx
      .updateTable('apps.due_timer')
      .set({ run_at: sql<Date>`now() + ${delayMs} * interval '1 millisecond'` })
      .where('dedupe_key', '=', `drive:${claimed.ob.id}`)
      .where('fired_at', 'is', null)
      .execute();
    return true;
  }

  /** Re-reads the fence under a row lock (L6): false when this attempt is no longer the live one. */
  async holdsFenceIn(trx: Trx, claimed: Claimed): Promise<boolean> {
    const r = await trx
      .selectFrom('commerce.settlement_obligation')
      .select(['attempts', 'status'])
      .where('id', '=', claimed.ob.id)
      .forUpdate()
      .executeTakeFirst();
    return r !== undefined && r.attempts === claimed.mine && isOpen(r.status as ObligationStatus);
  }
}

/** Driver-side reads and writes (T-CLAIM, T-REARM, VENDOR_PENDING polling): class DEFAULT transactions. */
export class ObligationQueue {
  constructor(
    private readonly db: Database,
    private readonly log: (event: Record<string, unknown>) => void,
    private readonly writer: ObligationWriter,
  ) {}

  /**
   * T-CLAIM: the best due obligation (kind priority, then due time), `FOR UPDATE SKIP LOCKED`; `attempts + 1` is the
   * fence; the timer becomes a flat 120 s in-flight lease (DB `now()`, never the app clock). `priorityOnly` is the
   * worker reserved for ORDER_PAID / DISPUTE. `onlyId` claims one specific obligation (inline kick).
   */
  claim(opts: { readonly priorityOnly: boolean; readonly onlyId?: string }): Promise<Claimed | undefined> {
    const cases = (Object.entries(KIND_PRIORITY) as Array<[ObligationKind, number]>)
      .map(([k, p]) => `WHEN '${k}' THEN ${p}`)
      .join(' ');
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const picked = await sql<{ ob_id: string; timer_id: string }>`
        SELECT o.id AS ob_id, t.id AS timer_id
          FROM apps.due_timer t
          JOIN commerce.settlement_obligation o ON o.id = t.target_id
         WHERE t.kind = 'COMMERCE_DRIVE' AND t.fired_at IS NULL AND t.cancelled_at IS NULL
           AND t.run_at <= now() AND o.status IN ('PENDING','VENDOR_PENDING')
           AND (${opts.onlyId ?? null}::uuid IS NULL OR o.id = ${opts.onlyId ?? null}::uuid)
           AND (NOT ${opts.priorityOnly}::boolean OR o.kind IN ('ORDER_PAID','DISPUTE'))
         ORDER BY CASE o.kind ${sql.raw(cases)} ELSE 99 END, t.run_at, o.id
         LIMIT 1
           FOR UPDATE OF t, o SKIP LOCKED`.execute(trx);
      const row = picked.rows[0];
      if (row === undefined) return undefined;
      const updated = await trx
        .updateTable('commerce.settlement_obligation')
        .set({ attempts: sql<number>`attempts + 1`, updated_at: sql`now()` })
        .where('id', '=', row.ob_id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('apps.due_timer')
        .set({
          run_at: sql<Date>`now() + ${LEASE_MS} * interval '1 millisecond'`,
          claimed_at: null,
        })
        .where('id', '=', row.timer_id)
        .execute();
      return { ob: toObligation(updated), mine: updated.attempts };
    });
  }

  /**
   * T-REARM(mine): a transient failure. Increments `consecutive_failures` and schedules the backoff; fenced by
   * `attempts = mine` so a stale worker can never push a newer claim's schedule around.
   */
  async rearm(claimed: Claimed, error: string): Promise<number | undefined> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const r = await trx
        .updateTable('commerce.settlement_obligation')
        .set({
          consecutive_failures: sql<number>`LEAST(consecutive_failures + 1, 32000)`,
          last_error: sanitizeError(error),
          updated_at: sql`now()`,
        })
        .where('id', '=', claimed.ob.id)
        .where('attempts', '=', claimed.mine)
        .where('status', 'in', [...OPEN])
        .returning('consecutive_failures')
        .executeTakeFirst();
      if (r === undefined) return undefined;
      await trx
        .updateTable('apps.due_timer')
        .set({
          run_at: sql<Date>`now() + ${backoffMs(claimed.ob.kind, r.consecutive_failures)} * interval '1 millisecond'`,
        })
        .where('dedupe_key', '=', `drive:${claimed.ob.id}`)
        .where('fired_at', 'is', null)
        .execute();
      if (r.consecutive_failures >= 8) {
        this.log({
          event: 'OBLIGATION_STUCK',
          severity: 'P1',
          obligationId: claimed.ob.id,
          kind: claimed.ob.kind,
          failures: r.consecutive_failures,
        });
      }
      return r.consecutive_failures;
    });
  }

  /** The vendor accepted the work and will finish it: poll again later without counting a failure. */
  async vendorPending(claimed: Claimed, pollMs: number, vendorRefundId?: string): Promise<boolean> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const r = await trx
        .updateTable('commerce.settlement_obligation')
        .set({
          status: 'VENDOR_PENDING',
          updated_at: sql`now()`,
          ...(vendorRefundId === undefined ? {} : { vendor_refund_id: vendorRefundId }),
        })
        .where('id', '=', claimed.ob.id)
        .where('attempts', '=', claimed.mine)
        .where('status', 'in', [...OPEN])
        .returning('id')
        .executeTakeFirst();
      if (r === undefined) return false;
      await trx
        .updateTable('apps.due_timer')
        .set({ run_at: sql<Date>`now() + ${pollMs} * interval '1 millisecond'` })
        .where('dedupe_key', '=', `drive:${claimed.ob.id}`)
        .where('fired_at', 'is', null)
        .execute();
      return true;
    });
  }

  /** A short non-failing delay (e.g. the order's PaymentIntent changed under a close: look again in 5 s). */
  retime(claimed: Claimed, delayMs: number): Promise<boolean> {
    return runTx(this.db, 'DEFAULT', (trx) => this.writer.retimeIn(trx, claimed, delayMs));
  }

  /** Number of open obligations (drain loops, `settlementAudit`). */
  async countOpen(): Promise<number> {
    const r = await this.db
      .selectFrom('commerce.settlement_obligation')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('status', 'in', [...OPEN])
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }
}

/** `last_error` is bounded and never carries an address (`@`): the column CHECK would reject it. */
export function sanitizeError(message: string): string {
  return message.replace(/@/g, '(at)').slice(0, 160);
}

export { RESERVED_MAX_PRIORITY };
