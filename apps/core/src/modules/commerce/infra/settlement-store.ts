import type { CloseReason } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import type { RefundFacts } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import { cancelTimersIn, scheduleTimerIn } from '../../apps/index.js';
import { appendVatEvidenceIn, type FieldDigester } from '../../compliance/index.js';
import type { IncidentSinkPort } from '../../ops/index.js';
import { DISPUTE_REVIEW_MS, OPEN_ORDER_STATUSES } from '../domain/rules.js';
import { REFUND_FIRST_SEND_CUTOFF_MS, REFUND_RECHECK_DAYS } from '../domain/obligations.js';
import { refundMailKey } from '../domain/receipt-source.js';
import type { Trx } from './commerce-runner.js';
import { creditTransitionIn, releaseForOrderIn, transitionPayoutsIn } from './credit-ledger.js';
import { clawbackSwapCreditsIn, restoreClawedSwapCreditIn } from './dispute-credits.js';
import { lockApplicantAndOrder } from './locks.js';
import { finalizeItemIn } from './finalize-item.js';
import { lockScope } from './lock-scope.js';
import { lineageRefsOf } from './lineage.js';
import type { Claimed, ObligationWriter } from './obligation-store.js';

/**
 * Database halves of the settlement handlers (ENG-T4 §4.4). Every `*In(trx, claimed, ...)` runs in the caller's
 * `COMMERCE` transaction (L0 held, L1 -> L2 -> L6 order), re-reads the `attempts` fence and settles the obligation in
 * the same commit as the state change it describes. None of them calls a vendor.
 */
export type CommitResult = 'DONE' | 'FENCE_LOST' | 'OPS_SETTLED' | 'PI_CHANGED';

export interface SettlementStoreDeps {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly writer: ObligationWriter;
  readonly digester: FieldDigester;
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
}

/** `ops_resolution` values that mean "a human settled it" (the claim marker `CLAIM_IN_PROGRESS` does not). */
const opsSettled = (r: string | null): boolean => r !== null && r !== 'CLAIM_IN_PROGRESS';

const MANUAL_MAIL_REASONS = (reason: string): boolean =>
  reason.startsWith('VENDOR_FAILED:') || reason === 'VENDOR_CANCELED' || reason === 'FAILED_AFTER_SUCCESS';

/**
 * R-3 / R-4: gives a refunded FAILED order's reserved credits back (`credit_release_after_refund`) and schedules the
 * expiry of every head that became AVAILABLE. Shared by the refund machine and the ops resolution CLI (the CLI runs
 * it as `ops_admin`; both grants exist since 0006).
 */
export async function releaseCreditsAfterRefundIn(trx: Trx, ids: IdGen, orderId: string): Promise<void> {
  await sql`SELECT commerce.credit_release_after_refund(${orderId}::uuid)`.execute(trx);
  await scheduleExpiryOfAvailableHeadsIn(trx, ids, orderId);
}

/**
 * The `CREDIT_EXPIRY` timer of every head of the order that is AVAILABLE (the credits a refund just gave back). Split out of {@link releaseCreditsAfterRefundIn} so the ops-api, which releases the credits
 * through `commerce.api_release_credits_after_settle` instead of the app_core function, schedules the same timers the same way.
 */
export async function scheduleExpiryOfAvailableHeadsIn(trx: Trx, ids: IdGen, orderId: string): Promise<void> {
  const heads = await trx
    .selectFrom('commerce.credit_head')
    .select(['id', 'root_id', 'expires_at'])
    .where('order_id', '=', orderId)
    .where('status', '=', 'AVAILABLE')
    .execute();
  for (const h of heads) {
    if (h.id === null || h.root_id === null || h.expires_at === null) continue;
    await scheduleTimerIn(trx, ids, {
      kind: 'CREDIT_EXPIRY',
      dedupeKey: `credit-expiry:${h.id}`,
      targetId: h.root_id,
      runAt: h.expires_at,
    });
  }
}

export class SettlementStore {
  constructor(private readonly d: SettlementStoreDeps) {}

  // ---- T-CLOSE and its neighbours ---------------------------------------------------------------------------

  /** The unlocked snapshot a close handler decides its vendor calls on. */
  async orderForClose(
    orderId: string,
  ): Promise<{ readonly open: boolean; readonly pi: string | null } | undefined> {
    const o = await this.d.db
      .selectFrom('commerce.order')
      .select(['status', 'provider_payment_intent_id'])
      .where('id', '=', orderId)
      .executeTakeFirst();
    return o === undefined
      ? undefined
      : {
          open: OPEN_ORDER_STATUSES.some((s) => s === o.status),
          pi: o.provider_payment_intent_id,
        };
  }

  /** T-HANDOFF: the PaymentIntent succeeded under a close: the payment path owns the order now. */
  async handoffPaidIn(trx: Trx, claimed: Claimed, pi: string): Promise<CommitResult> {
    const { writer } = this.d;
    if (!(await writer.holdsFenceIn(trx, claimed))) return 'FENCE_LOST';
    await writer.enqueueIn(trx, {
      kind: 'ORDER_PAID',
      dedupeKey: `paid:${pi}`,
      orderId: claimed.ob.orderId,
      paymentIntentId: pi,
      reasonCode: 'CLOSE_HANDOFF',
    });
    return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'PAYMENT_SUCCEEDED')) ? 'DONE' : 'FENCE_LOST';
  }

  /** `processing` at the window: +1 re-arm, next look in 15 min, nothing released. Returns the new count. */
  async rearmProcessingIn(trx: Trx, claimed: Claimed, delayMs: number): Promise<number | 'FENCE_LOST'> {
    const orderId = claimed.ob.orderId;
    if (orderId === null) return 'FENCE_LOST';
    await lockApplicantAndOrder(trx, orderId);
    const r = await trx
      .updateTable('commerce.order')
      .set({ processing_rearm_count: sql`processing_rearm_count + 1` })
      .where('id', '=', orderId)
      .where('status', 'in', [...OPEN_ORDER_STATUSES])
      .returning('processing_rearm_count')
      .executeTakeFirst();
    if (!(await this.d.writer.retimeIn(trx, claimed, delayMs))) return 'FENCE_LOST';
    return r?.processing_rearm_count ?? 0;
  }

  /**
   * T-CLOSE: the ONLY path to CANCELLED / credit release. CAS on the order still being open AND still carrying the
   * PaymentIntent the vendor calls were made for (`expectPi`); a different one means a re-attach raced the close.
   */
  async closeIn(
    trx: Trx,
    claimed: Claimed,
    expectPi: string | null,
    reason: CloseReason,
  ): Promise<CommitResult> {
    const { writer } = this.d;
    const orderId = claimed.ob.orderId;
    if (orderId === null || !(await lockApplicantAndOrder(trx, orderId))) {
      return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'NOT_OPEN')) ? 'DONE' : 'FENCE_LOST';
    }
    if (!(await writer.holdsFenceIn(trx, claimed))) return 'FENCE_LOST';
    const o = await trx
      .selectFrom('commerce.order')
      .select(['status', 'provider_payment_intent_id'])
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
    if (!OPEN_ORDER_STATUSES.some((s) => s === o.status)) {
      return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'NOT_OPEN')) ? 'DONE' : 'FENCE_LOST';
    }
    if (o.provider_payment_intent_id !== expectPi) return 'PI_CHANGED';
    await releaseForOrderIn(trx, orderId);
    await trx
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: reason, closed_at: sql`now()` })
      .where('id', '=', orderId)
      .execute();
    const links = await trx
      .updateTable('commerce.parent_pay_link')
      .set({ status: reason === 'LINK_EXPIRED' || reason === 'WINDOW_EXPIRED' ? 'EXPIRED' : 'REVOKED' })
      .where('order_id', '=', orderId)
      .where('status', '=', 'ACTIVE')
      .returning('id')
      .execute();
    await cancelTimersIn(trx, orderId, ['ORDER_PAYMENT_WINDOW']);
    for (const l of links) await cancelTimersIn(trx, l.id, ['PARENT_LINK_EXPIRY']);
    return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'CLOSED')) ? 'DONE' : 'FENCE_LOST';
  }

  /** Settles an obligation with no state change (CANCEL_INTENT done, etc.). */
  async settleOnlyIn(
    trx: Trx,
    claimed: Claimed,
    status: 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED',
    reason: string,
  ): Promise<CommitResult> {
    return (await this.d.writer.settleIn(trx, claimed, status, reason)) ? 'DONE' : 'FENCE_LOST';
  }

  // ---- refund machine ----------------------------------------------------------------------------------------

  /** T-MARK-FIRST-SEND (R-15): records the first create attempt; `TOO_OLD` when Stripe's 24 h key window may be over. */
  markFirstSend(claimed: Claimed): Promise<'OK' | 'TOO_OLD' | 'FENCE_LOST'> {
    return runTx(this.d.db, 'DEFAULT', async (trx) => {
      const r = await sql<{ age_ms: string }>`
        UPDATE commerce.settlement_obligation
           SET first_create_sent_at = coalesce(first_create_sent_at, now()), updated_at = now()
         WHERE id = ${claimed.ob.id}::uuid AND attempts = ${claimed.mine} AND status IN ('PENDING','VENDOR_PENDING')
     RETURNING (extract(epoch FROM (now() - first_create_sent_at)) * 1000)::bigint AS age_ms`.execute(trx);
      const row = r.rows[0];
      if (row === undefined) return 'FENCE_LOST';
      return Number(row.age_ms) >= REFUND_FIRST_SEND_CUTOFF_MS ? 'TOO_OLD' : 'OK';
    });
  }

  /** Dispute rows of a PaymentIntent that still block a refund create (`won` / `warning_closed` do not). */
  async blockingDispute(pi: string): Promise<boolean> {
    const r = await this.d.db
      .selectFrom('commerce.settlement_obligation')
      .select('id')
      .where('kind', '=', 'DISPUTE')
      .where('payment_intent_id', '=', pi)
      .where((eb) =>
        eb.or([eb('dispute_status', 'is', null), eb('dispute_status', 'not in', ['won', 'warning_closed'])]),
      )
      .limit(1)
      .executeTakeFirst();
    return r !== undefined;
  }

  /** The order a refund obligation belongs to (unlocked read for the handler's decisions). */
  async refundContext(orderId: string | null): Promise<
    | {
        readonly status: string;
        readonly pi: string | null;
        readonly applicantId: string | null;
      }
    | undefined
  > {
    if (orderId === null) return undefined;
    const o = await this.d.db
      .selectFrom('commerce.order')
      .select(['status', 'provider_payment_intent_id', 'applicant_id'])
      .where('id', '=', orderId)
      .executeTakeFirst();
    return o === undefined
      ? undefined
      : { status: o.status, pi: o.provider_payment_intent_id, applicantId: o.applicant_id };
  }

  /**
   * T-REFUND, vendor `succeeded` (or `rf === undefined`: ALREADY_REFUNDED, no vendor refund of ours). Status first;
   * then, only for a refunded FAILED order still holding that very PaymentIntent, the credits come back (R-3).
   */
  async refundSucceededIn(trx: Trx, claimed: Claimed, rf: RefundFacts | undefined): Promise<CommitResult> {
    const { writer, ids, log } = this.d;
    const { ob } = claimed;
    const owners = await this.lockRefundScopeIn(trx, claimed);
    const cur = await trx
      .selectFrom('commerce.settlement_obligation')
      .select(['attempts', 'status', 'ops_resolution', 'first_succeeded_at'])
      .where('id', '=', ob.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (opsSettled(cur.ops_resolution)) {
      log({ event: 'DOUBLE_PAYOUT_RISK_VENDOR_SUCCEEDED_AFTER_MANUAL', severity: 'P0', obligationId: ob.id });
      return 'OPS_SETTLED';
    }
    if (!(await writer.holdsFenceIn(trx, claimed))) return 'FENCE_LOST';
    await trx
      .updateTable('commerce.settlement_obligation')
      .set({
        first_succeeded_at: sql`coalesce(first_succeeded_at, now())`,
        ...(rf === undefined ? {} : { vendor_refund_id: rf.refundId }),
      })
      .where('id', '=', ob.id)
      .execute();
    if (
      !(await writer.settleIn(trx, claimed, 'SUCCEEDED', rf === undefined ? 'ALREADY_REFUNDED' : 'REFUNDED'))
    )
      return 'FENCE_LOST';
    if (ob.kind === 'PARTIAL_REFUND' && ob.orderItemId !== null)
      await finalizeItemIn(trx, ids, writer, this.d.incidents, ob.orderItemId, owners);
    if (ob.kind === 'FULL_REFUND' && ob.orderId !== null) {
      const order = await trx
        .selectFrom('commerce.order')
        .select(['id', 'status', 'provider_payment_intent_id', 'applicant_id'])
        .where('id', '=', ob.orderId)
        .executeTakeFirst();
      if (order?.status === 'FAILED' && order.provider_payment_intent_id === ob.paymentIntentId) {
        await releaseCreditsAfterRefundIn(trx, ids, order.id);
        if (order.applicant_id !== null) {
          await writer.enqueueIn(trx, {
            kind: 'SEND_RECEIPT',
            dedupeKey: refundMailKey('failed-refund', ob.id),
            orderId: order.id,
            paymentIntentId: ob.paymentIntentId,
            reasonCode: 'FAILED_REFUND',
          });
        }
      } else if (ob.reasonCode === 'FOREIGN_INTENT' && order?.applicant_id) {
        await writer.enqueueIn(trx, {
          kind: 'SEND_RECEIPT',
          dedupeKey: refundMailKey('foreign-refund', ob.id),
          orderId: order.id,
          paymentIntentId: ob.paymentIntentId,
          reasonCode: 'FOREIGN_REFUND',
        });
      }
    }
    if (rf !== undefined) {
      // a refund can still turn `failed` weeks later: look once more 35 days after the first success (M-a)
      await sql`
        UPDATE apps.due_timer t
           SET fired_at = NULL, run_at = o.first_succeeded_at + ${REFUND_RECHECK_DAYS} * interval '1 day'
          FROM commerce.settlement_obligation o
         WHERE o.id = ${ob.id}::uuid AND t.dedupe_key = 'drive:' || o.id::text
           AND now() < o.first_succeeded_at + ${REFUND_RECHECK_DAYS} * interval '1 day'`.execute(trx);
    }
    return 'DONE';
  }

  /** T-REFUND, a terminal vendor failure or an ops-visible dead end: `MANUAL_PAYOUT_REQUIRED` (Q3: never re-created). */
  async manualIn(trx: Trx, claimed: Claimed, reason: string, vendorRefundId?: string): Promise<CommitResult> {
    const { writer, log } = this.d;
    const { ob } = claimed;
    const owners = await this.lockRefundScopeIn(trx, claimed);
    const cur = await trx
      .selectFrom('commerce.settlement_obligation')
      .select(['ops_resolution', 'first_succeeded_at'])
      .where('id', '=', ob.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (opsSettled(cur.ops_resolution)) return 'OPS_SETTLED';
    if (!(await writer.holdsFenceIn(trx, claimed))) return 'FENCE_LOST';
    // exact predicate: VENDOR_REJECTED must NOT become FAILED_AFTER_SUCCESS (that reason sends the payer mail)
    const vendorFailure = reason.startsWith('VENDOR_FAILED:') || reason === 'VENDOR_CANCELED';
    const why = cur.first_succeeded_at !== null && vendorFailure ? 'FAILED_AFTER_SUCCESS' : reason;
    if (vendorRefundId !== undefined) {
      await trx
        .updateTable('commerce.settlement_obligation')
        .set({ vendor_refund_id: vendorRefundId })
        .where('id', '=', ob.id)
        .execute();
    }
    if (!(await writer.settleIn(trx, claimed, 'MANUAL_PAYOUT_REQUIRED', why))) return 'FENCE_LOST';
    // a refund that had succeeded and now FAILED_AFTER_SUCCESS moves the item / order / VAT figures back DOWN
    if (ob.kind === 'PARTIAL_REFUND' && ob.orderItemId !== null)
      await finalizeItemIn(trx, this.d.ids, writer, this.d.incidents, ob.orderItemId, owners);
    log({
      event:
        why.startsWith('VENDOR_') || why === 'FAILED_AFTER_SUCCESS'
          ? 'PAYMENT_REFUND_PERMANENTLY_FAILED'
          : 'MANUAL_PAYOUT_REQUIRED',
      severity: 'P0',
      obligationId: ob.id,
      kind: ob.kind,
      reason: why,
    });
    if (MANUAL_MAIL_REASONS(why) && ob.orderId !== null) {
      await writer.enqueueIn(trx, {
        kind: 'SEND_RECEIPT',
        dedupeKey: refundMailKey('manual', ob.id),
        orderId: ob.orderId,
        paymentIntentId: ob.paymentIntentId,
        reasonCode: 'MANUAL_PAYOUT',
      });
    }
    return 'DONE';
  }

  /**
   * The H6 lock set of a refund transaction. A Scenario A `PARTIAL_REFUND` touches the whole lineage of its item (every
   * leg order, the origin order and the referrers whose rewards guard 1 may claw back); any other refund only its order.
   */
  private async lockRefundScopeIn(trx: Trx, claimed: Claimed): Promise<ReadonlySet<string>> {
    const { ob } = claimed;
    if (ob.orderId === null) return new Set();
    const seed = new Set<string>([ob.orderId]);
    if (ob.kind === 'PARTIAL_REFUND' && ob.orderItemId !== null) {
      const item = await trx
        .selectFrom('commerce.order_item')
        .select(['order_id', 'source_payment_legs_json'])
        .where('id', '=', ob.orderItemId)
        .executeTakeFirst();
      for (const id of (item === undefined ? undefined : lineageRefsOf(item, null))?.orderIds ?? [])
        seed.add(id);
    }
    const scope = await lockScope(trx, [...seed], [], (owners) =>
      this.d.log({
        event: 'CREDIT_OWNER_MISSING',
        severity: 'P1',
        orderId: ob.orderId,
        owners: owners.length,
      }),
    );
    return scope.lockedOwners;
  }

  // ---- disputes -----------------------------------------------------------------------------------------------

  /**
   * T-DISPUTE: an active chargeback flips the order to DISPUTED (and stamps `chargeback_activated_at`, H3), claws back
   * the order's unvested rewards and the SWAP_CREDIT it minted, and arms the 20 h review reminder; `warning_*` only
   * holds; `won` / `warning_closed` end the hold (a `won` dispute returns a DISPUTED order to PAID / PARTIALLY_REFUNDED).
   */
  async disputeIn(trx: Trx, claimed: Claimed): Promise<CommitResult> {
    const { writer, ids, clock, log } = this.d;
    const { ob } = claimed;
    const disputeId = ob.dedupeKey.replace(/^dispute:/, '');
    if (ob.orderId === null) {
      log({ event: 'DISPUTE_UNKNOWN_ORDER', severity: 'P0', disputeId });
      return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'UNKNOWN_ORDER')) ? 'DONE' : 'FENCE_LOST';
    }
    // H6: the buyer AND the referrers whose rewards this dispute claws back (L1, ascending), then the order (L2)
    await lockScope(trx, [ob.orderId], [], (owners) =>
      log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', orderId: ob.orderId, owners: owners.length }),
    );
    if (!(await writer.holdsFenceIn(trx, claimed))) return 'FENCE_LOST';
    const status = ob.disputeStatus ?? 'needs_response';
    const order = await trx
      .selectFrom('commerce.order')
      .select('status')
      .where('id', '=', ob.orderId)
      .executeTakeFirstOrThrow();
    let reason = 'HELD';
    if (status === 'won' || status === 'warning_closed') {
      if (status === 'won') {
        // R-14: the swap credit clawed back for this dispute comes back as an OPS_CORRECTION root (once)
        const restored = await restoreClawedSwapCreditIn(trx, ids, { orderId: ob.orderId, disputeId });
        if (restored > 0n)
          log({
            event: 'DISPUTE_WON_CREDIT_RESTORED',
            severity: 'P2',
            disputeId,
            restoredCents: Number(restored),
          });
      }
      if (status === 'won' && order.status === 'DISPUTED') {
        const refunded = await trx
          .selectFrom('commerce.order_item')
          .select((eb) => eb.fn.sum<string>('refunded_eur_cents').as('total'))
          .where('order_id', '=', ob.orderId)
          .executeTakeFirstOrThrow();
        await trx
          .updateTable('commerce.order')
          .set({ status: BigInt(refunded.total ?? '0') > 0n ? 'PARTIALLY_REFUNDED' : 'PAID' })
          .where('id', '=', ob.orderId)
          .execute();
      }
      reason = 'DISPUTE_CLOSED';
    } else if (!status.startsWith('warning_')) {
      await trx
        .updateTable('commerce.order')
        .set({ status: 'DISPUTED' })
        .where('id', '=', ob.orderId)
        .where('status', 'in', ['PAID', 'PARTIALLY_REFUNDED'])
        .execute();
      // H3: a chargeback (not an inquiry, not a first-seen `won`) is now active on this dispute; a later `won` keeps the lineage locked
      await trx
        .updateTable('commerce.settlement_obligation')
        .set({ chargeback_activated_at: sql`coalesce(chargeback_activated_at, now())` })
        .where('id', '=', ob.id)
        .execute();
      let clawed = 0;
      const rewards = await trx
        .selectFrom('commerce.credit_head')
        .select('id')
        .where('order_id', '=', ob.orderId)
        .where('reason_code', 'in', ['REFERRAL_EARNED', 'VEST_RESULT'])
        .where('status', 'in', ['PENDING_VEST', 'PENDING_PASSPORT_MRZ', 'HELD_SIBLING_REVIEW'])
        .execute();
      for (const r of rewards) {
        if (r.id === null) continue;
        await creditTransitionIn(trx, ids, r.id, 'CLAWED_BACK', 'VEST_RESULT');
        clawed += 1;
      }
      const payouts = await transitionPayoutsIn(
        trx,
        { refereeOrderId: ob.orderId },
        'PENDING_VEST',
        'CLAWED_BACK',
      );
      clawed += payouts.length;
      if (ob.amountCents === null || ob.amountCents <= 0n) {
        // R-14 caps the clawback at dispute.amount_eur_cents: without it nothing is clawed, a human decides
        log({
          event: 'DISPUTE_AMOUNT_UNKNOWN',
          severity: 'P0',
          disputeId,
          orderId: ob.orderId,
          swapCreditClawback: 'PENDING', // re-driven when a later event carries the amount (idempotent per dispute)
        });
      } else {
        const credit = await clawbackSwapCreditsIn(trx, ids, {
          orderId: ob.orderId,
          disputeId,
          capCents: ob.amountCents,
        });
        if (credit.unrecoverableCents > 0n)
          log({
            event: 'DISPUTE_SWAP_CREDIT_CONSUMED',
            severity: 'P0',
            disputeId,
            orderId: ob.orderId,
            unrecoverableCents: Number(credit.unrecoverableCents),
          });
      }
      await scheduleTimerIn(trx, ids, {
        kind: 'DISPUTE_REVIEW_20H',
        dedupeKey: `dispute-review:${disputeId}`,
        targetId: ob.orderId,
        payload: { dispute_id: disputeId },
        runAt: new Date(clock.now().getTime() + DISPUTE_REVIEW_MS),
      });
      log({ event: 'ORDER_DISPUTED', severity: 'P0', orderId: ob.orderId, disputeId, clawedBack: clawed });
      reason = 'DISPUTED';
    }
    return (await writer.settleIn(trx, claimed, 'SUCCEEDED', reason)) ? 'DONE' : 'FENCE_LOST';
  }

  // ---- RECORD_VAT_EVIDENCE (outside L0) -----------------------------------------------------------------------

  /**
   * A4 / U-4: the single post-payment WORM row, written in one `DEFAULT` transaction (lock 2 s) with ZERO vendor I/O:
   * `chain_head` stays off the payment hot path. Exactly once per order (partial unique index + NOT EXISTS).
   */
  recordVatEvidence(claimed: Claimed): Promise<CommitResult> {
    const { db, ids, clock, writer, digester, log } = this.d;
    const { ob } = claimed;
    return runTx(
      db,
      'DEFAULT',
      async (trx): Promise<CommitResult> => {
        if (!(await writer.holdsFenceIn(trx, claimed))) return 'FENCE_LOST';
        if (ob.orderId === null)
          return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'NO_ORDER')) ? 'DONE' : 'FENCE_LOST';
        const order = await trx
          .selectFrom('commerce.order')
          .select(['card_bin_country'])
          .where('id', '=', ob.orderId)
          .executeTakeFirst();
        const checkout = await trx
          .selectFrom('compliance.non_eu_vat_evidence')
          .selectAll()
          .where('order_id', '=', ob.orderId)
          .where('outcome', '=', 'ACCEPTED')
          .where('evidence_phase', '=', 'CHECKOUT')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst();
        const exists = await trx
          .selectFrom('compliance.non_eu_vat_evidence')
          .select('id')
          .where('order_id', '=', ob.orderId)
          .where('evidence_phase', '=', 'POST_PAYMENT')
          .limit(1)
          .executeTakeFirst();
        if (order === undefined || checkout === undefined || exists !== undefined) {
          if (checkout === undefined && exists === undefined)
            log({ event: 'VAT_EVIDENCE_WITHOUT_CHECKOUT_ROW', severity: 'P1', orderId: ob.orderId });
          const why = exists !== undefined ? 'ALREADY_RECORDED' : 'NO_CHECKOUT_EVIDENCE';
          return (await writer.settleIn(trx, claimed, 'SUCCEEDED', why)) ? 'DONE' : 'FENCE_LOST';
        }
        await appendVatEvidenceIn(trx, digester, {
          id: ids.next(),
          orderId: ob.orderId,
          attemptId: ids.next(),
          ipCountry: checkout.ip_country,
          cardBinCountry: order.card_bin_country,
          declaredResidency: checkout.declared_residency,
          vpnDetected: checkout.vpn_detected,
          asn: checkout.asn,
          fxRateSource: checkout.fx_rate_source === 'CBAR' ? 'CBAR' : 'ECB',
          fxRate: String(checkout.fx_rate),
          outcome: ob.reasonCode === 'REJECTED' ? 'REJECTED' : 'ACCEPTED',
          clientIp: null,
          createdAt: clock.now(),
          evidencePhase: 'POST_PAYMENT',
        });
        return (await writer.settleIn(trx, claimed, 'SUCCEEDED', ob.reasonCode)) ? 'DONE' : 'FENCE_LOST';
      },
      { lockTimeoutMs: 2000 },
    );
  }
}
