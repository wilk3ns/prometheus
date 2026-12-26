import type { CloseReason } from '@prometheus/contracts';
import { CloseReason as CloseReasonSchema } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import type { ServerEventPort } from '@prometheus/infra-ports';
import {
  PaymentIdempotencyMismatchError,
  PaymentProviderError,
  PaymentRejectedError,
  PaymentStateChangedError,
  PaymentUnexpectedStateError,
  type PaymentPort,
  type RefundFacts,
} from '@prometheus/infra-ports';
import type { BlueprintResolutionPort } from '../../apps/index.js';
import { KIND_PRIORITY, vendorPendingPollMs, type ObligationKind } from '../domain/obligations.js';
import { PROCESSING_REARM_ALERT, PROCESSING_REARM_MS } from '../domain/rules.js';
import type { CommerceRunner } from '../infra/commerce-runner.js';
import type { PaidCommitter } from '../infra/paid-commit.js';
import type { Claimed, ObligationWriter } from '../infra/obligation-store.js';
import type { CommitResult, SettlementStore } from '../infra/settlement-store.js';
import { piCancelKey, refundCreateKey } from '../domain/stripe-keys.js';
import type { HandlerOutcome } from './outcome.js';
import type { ReceiptHandler } from './receipts.js';

/**
 * The eight obligation handlers (ENG-T4 §4.4). Shape of every handler: read the vendor's word OUTSIDE any lock, then
 * one `COMMERCE` transaction (`runner.driver`) that re-reads the `attempts` fence, applies the pure decision and
 * settles the obligation with the state change. A vendor write is only ever sent after the fence was re-read, and
 * never while L0 is held. Failures are thrown and become T-REARM in the driver.
 */
export interface HandlerDeps {
  readonly db: Database;
  readonly runner: CommerceRunner;
  readonly store: SettlementStore;
  readonly paid: PaidCommitter;
  readonly writer: ObligationWriter;
  readonly receipts: ReceiptHandler;
  /** M4: told AFTER the paying commit which applications it created (WF-02 starts per application). */
  readonly blueprint: BlueprintResolutionPort;
  readonly vendor: PaymentPort;
  readonly log: (event: Record<string, unknown>) => void;
  /** Funnel step 7 (`order_paid`): told AFTER the paying commit. Absent in compositions that run no analytics. */
  readonly events?: ServerEventPort;
}

const SHORT_RETIME_MS = 5_000;

/** A close waiting on its order's paid commit looks again soon while that commit is probably under way, then once a minute without limit. */
const PAID_COMMIT_EXPECTED_WITHIN_MS = 2 * 60_000;
const PAYMENT_PENDING_SLOW_RETIME_MS = 60_000;

export const paymentPendingRetimeMs = (closeAgeMs: number): number =>
  closeAgeMs < PAID_COMMIT_EXPECTED_WITHIN_MS ? SHORT_RETIME_MS : PAYMENT_PENDING_SLOW_RETIME_MS;

const fromCommit = (r: CommitResult): HandlerOutcome => {
  switch (r) {
    case 'DONE':
    case 'OPS_SETTLED':
      return { kind: 'DONE' };
    case 'FENCE_LOST':
      return { kind: 'FENCE_LOST' };
    case 'PI_CHANGED':
      return { kind: 'RETIME', ms: SHORT_RETIME_MS };
  }
};

const ACCOUNT_BLOCKED_ALERT_EVERY_MS = 10 * 60_000;

export class SettlementHandlers {
  private lastAccountAlertMs = 0;
  constructor(private readonly d: HandlerDeps) {}

  /** One throttled P0 for account-wide Stripe problems (key, balance, permission): the refund itself re-arms. */
  private accountBlocked(): void {
    const now = Date.now();
    if (now - this.lastAccountAlertMs < ACCOUNT_BLOCKED_ALERT_EVERY_MS) return;
    this.lastAccountAlertMs = now;
    this.d.log({ event: 'PAYMENT_PROVIDER_ACCOUNT_BLOCKED', severity: 'P0' });
  }

  handle(claimed: Claimed): Promise<HandlerOutcome> {
    const kind: ObligationKind = claimed.ob.kind;
    switch (kind) {
      case 'ORDER_PAID':
        return this.orderPaid(claimed);
      case 'CLOSE_ORDER':
        return this.closeOrder(claimed);
      case 'CANCEL_INTENT':
        return this.cancelIntent(claimed);
      case 'FULL_REFUND':
      case 'PARTIAL_REFUND':
        return this.refund(claimed);
      case 'DISPUTE':
        return this.dispute(claimed);
      case 'SEND_RECEIPT':
        return this.d.receipts.send(claimed);
      case 'RECORD_VAT_EVIDENCE':
        return this.recordVatEvidence(claimed);
    }
  }

  private async fenceHolds(claimed: Claimed): Promise<boolean> {
    return runTx(this.d.db, 'DEFAULT', (trx) => this.d.writer.holdsFenceIn(trx, claimed));
  }

  // ---- ORDER_PAID ------------------------------------------------------------------------------------------------

  private async orderPaid(claimed: Claimed): Promise<HandlerOutcome> {
    const pi = claimed.ob.paymentIntentId;
    const facts = pi === null ? undefined : await this.d.vendor.retrievePaymentFacts(pi);
    const out = await this.d.runner.driver(KIND_PRIORITY.ORDER_PAID, (trx) =>
      this.d.paid.paidIn(trx, claimed, facts),
    );
    switch (out.kind) {
      case 'FENCE_LOST':
        return { kind: 'FENCE_LOST' };
      case 'TRANSIENT':
        return { kind: 'REARM', error: out.reason };
      case 'SETTLED':
        if (out.paidApplicantId !== null) this.d.events?.emit(out.paidApplicantId, 'order_paid');
        for (const applicationId of out.startedApplications) {
          try {
            await this.d.blueprint.start(applicationId);
          } catch {
            // the payment is committed and final (the WF-21 `blueprintRestart` sweep starts WF-02 for any application still PAID_RESOLVING_REQ after 2 min with no workflow row)
            this.d.log({ event: 'BLUEPRINT_START_FAILED', severity: 'P1', applicationId });
          }
        }
        return { kind: 'DONE' };
    }
  }

  // ---- CLOSE_ORDER (closeUnpaidOrder, H-5) -------------------------------------------------------------------------

  private async closeOrder(claimed: Claimed): Promise<HandlerOutcome> {
    const { d } = this;
    const { ob } = claimed;
    const parsed = CloseReasonSchema.safeParse(ob.reasonCode);
    const reason: CloseReason = parsed.success ? parsed.data : 'OPS';
    const orderId = ob.orderId;
    const snap = orderId === null ? undefined : await d.store.orderForClose(orderId);
    const pi = snap?.pi ?? null;
    if (snap?.open === true && pi !== null) {
      const facts = await d.vendor.retrievePaymentFacts(pi);
      switch (facts.status) {
        case 'succeeded':
          return fromCommit(
            await d.runner.driver(KIND_PRIORITY.CLOSE_ORDER, (trx) =>
              d.store.handoffPaidIn(trx, claimed, pi),
            ),
          );
        case 'processing': {
          const n = await d.runner.driver(KIND_PRIORITY.CLOSE_ORDER, (trx) =>
            d.store.rearmProcessingIn(trx, claimed, PROCESSING_REARM_MS),
          );
          if (n === 'FENCE_LOST') return { kind: 'FENCE_LOST' };
          if (n >= PROCESSING_REARM_ALERT)
            d.log({ event: 'PAYMENT_STUCK_PROCESSING', severity: 'P1', orderId, rearms: n });
          return { kind: 'DONE' };
        }
        case 'canceled':
          break;
        case 'requires_payment_method':
        case 'requires_confirmation':
        case 'requires_action':
        case 'requires_capture': {
          if (!(await this.fenceHolds(claimed))) return { kind: 'FENCE_LOST' };
          try {
            await this.cancelAtVendor(claimed, pi);
          } catch (error) {
            if (error instanceof PaymentUnexpectedStateError) return { kind: 'RETIME', ms: SHORT_RETIME_MS };
            throw error;
          }
        }
      }
    }
    const closed = await d.runner.driver(KIND_PRIORITY.CLOSE_ORDER, (trx) =>
      d.store.closeIn(trx, claimed, pi, reason),
    );
    if (closed === 'PAYMENT_PENDING')
      return { kind: 'RETIME', ms: paymentPendingRetimeMs(Date.now() - ob.createdAt.getTime()) };
    return fromCommit(closed);
  }

  /** The cancel of an intent, with the named alarm for a key reused with other parameters (R1b N-W: the same P0 as the create path). */
  private async cancelAtVendor(claimed: Claimed, pi: string): Promise<void> {
    try {
      await this.d.vendor.cancelPaymentIntent(pi, piCancelKey(pi));
    } catch (error) {
      if (error instanceof PaymentIdempotencyMismatchError)
        this.idempotencyMismatch('CANCEL_INTENT', claimed);
      throw error;
    }
  }

  private idempotencyMismatch(operation: 'CANCEL_INTENT' | 'REFUND', claimed: Claimed): void {
    this.d.log({
      event: 'PAYMENT_IDEMPOTENCY_MISMATCH',
      severity: 'P0',
      operation,
      obligationId: claimed.ob.id,
      orderId: claimed.ob.orderId,
    });
  }

  // ---- CANCEL_INTENT ---------------------------------------------------------------------------------------------

  private async cancelIntent(claimed: Claimed): Promise<HandlerOutcome> {
    const { d } = this;
    const pi = claimed.ob.paymentIntentId;
    const settle = (reason: string) =>
      d.runner.driver(KIND_PRIORITY.CANCEL_INTENT, (trx) =>
        d.store.settleOnlyIn(trx, claimed, 'SUCCEEDED', reason),
      );
    if (pi === null)
      return fromCommit(
        await d.runner.driver(KIND_PRIORITY.CANCEL_INTENT, (trx) =>
          d.store.settleOnlyIn(trx, claimed, 'MANUAL_PAYOUT_REQUIRED', 'NO_PAYMENT_INTENT'),
        ),
      );
    const facts = await d.vendor.retrievePaymentFacts(pi);
    if (facts.status === 'canceled') return fromCommit(await settle('ALREADY_CANCELED'));
    if (facts.status === 'succeeded') {
      // it was paid in the race: the payment path refunds it (it is no longer the order's attached intent)
      return fromCommit(
        await d.runner.driver(KIND_PRIORITY.CANCEL_INTENT, (trx) => d.store.handoffPaidIn(trx, claimed, pi)),
      );
    }
    if (facts.status === 'processing') return { kind: 'RETIME', ms: PROCESSING_REARM_MS };
    if (!(await this.fenceHolds(claimed))) return { kind: 'FENCE_LOST' };
    try {
      await this.cancelAtVendor(claimed, pi);
    } catch (error) {
      if (error instanceof PaymentUnexpectedStateError) return { kind: 'RETIME', ms: SHORT_RETIME_MS };
      throw error;
    }
    return fromCommit(await settle('CANCELED'));
  }

  // ---- FULL_REFUND / PARTIAL_REFUND (the refund machine) -----------------------------------------------------------

  private async refund(claimed: Claimed): Promise<HandlerOutcome> {
    const { d } = this;
    const { ob } = claimed;
    const prio = KIND_PRIORITY[ob.kind];
    const manual = async (reason: string): Promise<HandlerOutcome> =>
      fromCommit(await d.runner.driver(prio, (trx) => d.store.manualIn(trx, claimed, reason)));
    const pi = ob.paymentIntentId;
    if (pi === null) return manual('NO_PAYMENT_INTENT');
    let others: readonly RefundFacts[] = [];
    let rf: RefundFacts | undefined;
    if (ob.vendorRefundId !== null) {
      rf = await d.vendor.retrieveRefund(ob.vendorRefundId);
    } else {
      others = await d.vendor.listRefunds(pi);
      rf = others.find((r) => r.obligationId === ob.id);
    }
    if (rf === undefined) {
      if (await d.store.blockingDispute(pi)) return manual('BLOCKED_BY_DISPUTE');
      const facts = await d.vendor.retrievePaymentFacts(pi);
      if (facts.status !== 'succeeded') return { kind: 'REARM', error: 'PI_NOT_SUCCEEDED' };
      const taken = others
        .filter((r) => r.status !== 'failed' && r.status !== 'canceled')
        .reduce((a, r) => a + r.amountCents, 0n);
      const rem = facts.amountCents - taken;
      const requested = ob.kind === 'FULL_REFUND' ? facts.amountCents : (ob.amountCents ?? 0n);
      if (ob.kind === 'FULL_REFUND' && rem <= 0n)
        return fromCommit(
          await d.runner.driver(prio, (trx) => d.store.refundSucceededIn(trx, claimed, undefined)),
        );
      if (rem < requested) return manual('EXTERNAL_PARTIAL');
      const mark = await d.store.markFirstSend(claimed);
      if (mark === 'FENCE_LOST') return { kind: 'FENCE_LOST' };
      if (mark === 'TOO_OLD') return manual('UNKNOWN_OUTCOME');
      try {
        rf = await d.vendor.createRefund({
          paymentIntentId: pi,
          amountCents: ob.kind === 'FULL_REFUND' ? undefined : requested,
          obligationId: ob.id,
          idempotencyKey: refundCreateKey(ob.id),
        });
      } catch (error) {
        if (error instanceof PaymentRejectedError) {
          // Stripe's idempotency error: our key was reused with other parameters, a bug in OUR derivation (R1b N-W), never an ordinary vendor refusal
          if (error.vendorCode === 'idempotency_error') this.idempotencyMismatch('REFUND', claimed);
          return manual(error.kind === 'DISPUTED' ? 'BLOCKED_BY_DISPUTE' : 'VENDOR_REJECTED');
        }
        if (error instanceof PaymentStateChangedError) {
          // ALREADY_DONE: re-read on the next pass (adopt / rem <= 0 / EXTERNAL_PARTIAL); the same code right after a
          // re-read means our `rem` disagrees with Stripe for good: a human decides (bounds the loop)
          const marker = `STATE_CHANGED:${error.vendorCode}`;
          if (ob.lastError === marker) return manual('VENDOR_REJECTED');
          return { kind: 'REARM', error: marker };
        }
        if (error instanceof PaymentProviderError && error.accountWide) this.accountBlocked();
        throw error;
      }
    }
    switch (rf.status) {
      case 'succeeded': {
        const done = rf;
        return fromCommit(
          await d.runner.driver(prio, (trx) => d.store.refundSucceededIn(trx, claimed, done)),
        );
      }
      case 'pending':
      case 'requires_action': {
        // the poll clock starts when approval released the leg (an approval that took days must not read as an old refund)
        const age = Date.now() - (ob.releasedAt ?? ob.createdAt).getTime();
        return { kind: 'VENDOR_PENDING', pollMs: vendorPendingPollMs(age), refundId: rf.refundId };
      }
      case 'failed':
      case 'canceled': {
        const id = rf.refundId;
        const reason =
          rf.status === 'failed' ? `VENDOR_FAILED:${rf.failureReason ?? 'unknown'}` : 'VENDOR_CANCELED';
        return fromCommit(await d.runner.driver(prio, (trx) => d.store.manualIn(trx, claimed, reason, id)));
      }
    }
  }

  // ---- DISPUTE / RECORD_VAT_EVIDENCE -------------------------------------------------------------------------------

  private async dispute(claimed: Claimed): Promise<HandlerOutcome> {
    return fromCommit(
      await this.d.runner.driver(KIND_PRIORITY.DISPUTE, (trx) => this.d.store.disputeIn(trx, claimed)),
    );
  }

  private async recordVatEvidence(claimed: Claimed): Promise<HandlerOutcome> {
    return fromCommit(await this.d.store.recordVatEvidence(claimed));
  }
}
