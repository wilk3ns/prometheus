import { ApiError, type CloseReason, type Locale } from '@prometheus/contracts';
import {
  PaymentUnexpectedStateError,
  type MailTransportPort,
  type PaymentFacts,
  type PaymentPort,
  type StripeWebhookEvent,
} from '@prometheus/infra-ports';
import { isEu27, type ClockPort } from '@prometheus/kernel';
import { PROCESSING_REARM_ALERT } from '../domain/rules.js';
import { renderReceipt, renderRefundOrCredit } from './copy-bound.js';
import type {
  CloseCommit,
  CommerceConfig,
  CommerceWorkflowsPort,
  OrderStore,
  PaidCommit,
  PaymentStore,
  PostPaymentStore,
  ScenarioAOutcome,
  VestOutcome,
} from './ports.js';

/**
 * Step bodies of the durable commerce workflows (ENG-T4 §4.3) and the Stripe webhook dispatcher. The DBOS
 * registration (infra/commerce-workflows.ts) wraps each method in a checkpointed step; inputs and outputs are opaque
 * ids, statuses and numbers only (no applicant data is ever checkpointed in `dbos_core`). Every vendor call carries
 * an idempotency key, every database commit is idempotent, so a re-executed step never double-acts.
 */
export type StructuredLog = (event: Record<string, unknown>) => void;

export interface IntentSnapshot {
  readonly orderId: string;
  readonly open: boolean;
  readonly intentId: string | null;
}

export type IntentRead = 'succeeded' | 'processing' | 'canceled' | 'cancelable';
export type CancelAttempt = 'CANCELED' | 'UNEXPECTED_STATE';
export type PaidVerdict =
  | { readonly kind: 'OK'; readonly orderId: string }
  | { readonly kind: 'NOT_SUCCEEDED' }
  | { readonly kind: 'UNKNOWN_ORDER' }
  | { readonly kind: 'MISMATCH'; readonly orderId: string }
  /** Review M-4: the intent is not the order's attached one (duplicate / detached / orphaned payment). */
  | { readonly kind: 'FOREIGN_INTENT'; readonly orderId: string }
  | { readonly kind: 'EU_RESIDENCY'; readonly orderId: string };

export interface PaymentLifecycleDeps {
  readonly orders: OrderStore;
  readonly payments: PaymentStore;
  readonly post: PostPaymentStore;
  readonly vendor: PaymentPort;
  readonly mail: MailTransportPort;
  readonly clock: ClockPort;
  readonly config: CommerceConfig;
  readonly log: StructuredLog;
}

export class PaymentLifecycle {
  constructor(private readonly deps: PaymentLifecycleDeps) {}

  // ---- closeUnpaidOrder (the ONLY path to CANCELLED / credit release) -----------------------------------------

  async snapshot(orderId: string): Promise<IntentSnapshot & { readonly rearmCount: number }> {
    const o = await this.deps.orders.findOrder(orderId);
    return {
      orderId,
      open: o !== undefined && (o.status === 'PENDING_PAYMENT' || o.status === 'PENDING_PARENT'),
      intentId: o?.providerPaymentIntentId ?? null,
      rearmCount: o?.processingRearmCount ?? 0,
    };
  }

  async readIntent(intentId: string): Promise<IntentRead> {
    const facts = await this.deps.vendor.retrievePaymentFacts(intentId);
    switch (facts.status) {
      case 'succeeded':
      case 'processing':
      case 'canceled':
        return facts.status;
      case 'requires_payment_method':
      case 'requires_confirmation':
      case 'requires_action':
      case 'requires_capture':
        return 'cancelable';
    }
  }

  async cancelIntent(intentId: string, orderId: string, attempt: number): Promise<CancelAttempt> {
    try {
      await this.deps.vendor.cancelPaymentIntent(intentId, `close:${orderId}:${attempt}`);
      return 'CANCELED';
    } catch (error) {
      if (error instanceof PaymentUnexpectedStateError) return 'UNEXPECTED_STATE';
      throw error;
    }
  }

  commitClose(orderId: string, reason: CloseReason): Promise<CloseCommit> {
    return this.deps.payments.closeCommit(orderId, reason);
  }

  /** `processing` at the window: re-arm +15 min without releasing anything; P1 from the 8th re-arm. */
  async rearm(orderId: string): Promise<number> {
    const count = await this.deps.payments.rearmProcessing(orderId);
    if (count >= PROCESSING_REARM_ALERT) {
      this.deps.log({ event: 'PAYMENT_STUCK_PROCESSING', severity: 'P1', orderId, rearms: count });
    }
    return count;
  }

  alert(event: string, severity: 'P0' | 'P1' | 'P2', fields: Record<string, unknown>): void {
    this.deps.log({ event, severity, ...fields });
  }

  // ---- WF-01 OrderPaid -----------------------------------------------------------------------------------------

  /** Step 1: the vendor's facts must match the order exactly (amount, currency, order id, priced hash) and pass the
   *  EU re-check (an EU card on an EU checkout IP is refused even after payment). */
  async verifyPaid(intentId: string): Promise<PaidVerdict> {
    const facts: PaymentFacts = await this.deps.vendor.retrievePaymentFacts(intentId);
    if (facts.status !== 'succeeded') return { kind: 'NOT_SUCCEEDED' };
    const order =
      (await this.deps.orders.findOrderByIntent(intentId)) ??
      (facts.metadataOrderId === undefined
        ? undefined
        : await this.deps.orders.findOrder(facts.metadataOrderId));
    if (order === undefined) return { kind: 'UNKNOWN_ORDER' };
    // M-4: only the order's ATTACHED intent can pay it; any other succeeded intent (a second payment on a PAID
    // order, an intent detached by a re-price, an orphan of a closed order) is refunded in full by the workflow
    if (order.providerPaymentIntentId !== intentId) return { kind: 'FOREIGN_INTENT', orderId: order.id };
    if (
      facts.amountCents !== order.gross ||
      facts.currency !== 'eur' ||
      facts.metadataOrderId !== order.id ||
      facts.metadataPricedSha256 !== order.pricedSha256
    ) {
      return { kind: 'MISMATCH', orderId: order.id };
    }
    const ipCountry = await this.deps.payments.checkoutIpCountry(order.id);
    if (
      facts.cardBinCountry !== undefined &&
      isEu27(facts.cardBinCountry) &&
      ipCountry !== null &&
      isEu27(ipCountry)
    ) {
      return { kind: 'EU_RESIDENCY', orderId: order.id };
    }
    return { kind: 'OK', orderId: order.id };
  }

  /**
   * Step 3. The card fingerprint is read from the vendor INSIDE the step (never a checkpointed value: step outputs
   * live in dbos_core), keyed-hashed by the store and kept for fraud dedupe.
   */
  async commitPaid(orderId: string, intentId: string | null): Promise<PaidCommit> {
    const facts = intentId === null ? undefined : await this.deps.vendor.retrievePaymentFacts(intentId);
    return this.deps.payments.paidCommit(orderId, {
      cardFingerprint: facts?.cardFingerprint ?? null,
      cardBinCountry: facts?.cardBinCountry ?? null,
      payerEmail: null,
    });
  }

  /** H-2: FAILED + credits released, only after a confirmed full refund. */
  failAndRelease(orderId: string): Promise<number> {
    return this.deps.payments.failAndRelease(orderId);
  }

  markFailed(orderId: string): Promise<void> {
    return this.deps.payments.markFailed(orderId);
  }

  async refund(intentId: string, idempotencyKey: string): Promise<string> {
    return (await this.deps.vendor.refundPaymentIntent(intentId, undefined, idempotencyKey)).refundId;
  }

  private portalUrl(): string {
    return this.deps.config.appPublicOrigin;
  }

  /**
   * Step 4 (VÕS § 55, <= 60 s): the verbatim receipt to the student (and the paying parent), then the delivery proof
   * (`vos_55_email_delivered_at` + chained DELIVERY_PROOF). Idempotent: a delivered order is never mailed twice.
   */
  async sendReceipt(orderId: string, intentId: string | null): Promise<boolean> {
    const order = await this.deps.orders.findOrder(orderId);
    if (order === undefined || order.vos55DeliveredAt !== null) return false;
    // the payer's email is read here, inside the step: it never becomes a workflow input / output
    const payerEmail =
      intentId === null ? null : ((await this.deps.vendor.retrievePaymentFacts(intentId)).payerEmail ?? null);
    const buyer =
      order.applicantId === null ? undefined : await this.deps.orders.readBuyer(order.applicantId);
    const locale: Locale = buyer?.preferredLanguage ?? 'en';
    const names = await this.deps.orders.lineNames(order.id);
    const mail = renderReceipt({
      locale,
      orderRef: order.orderRef,
      studentFullName: buyer?.fullNameLatin ?? '',
      grossCents: order.gross,
      lines: order.items
        .filter((i) => i.itemStatus === 'ACTIVE')
        .map((i) => ({ name: names.get(i.id) ?? i.programId, cashCents: i.effectiveCash })),
      portalUrl: this.portalUrl(),
      jurisdiction: order.taxJurisdiction,
      azVatRegime: order.azVatRegime,
    });
    const recipients = new Set<string>();
    if (buyer !== undefined) recipients.add(buyer.personalEmail);
    if (order.paidByRole === 'PARENT') {
      const parent = payerEmail ?? order.guardianEmail;
      if (parent !== null) recipients.add(parent);
    }
    for (const [i, to] of [...recipients].entries()) {
      await this.deps.mail.send({
        to,
        subject: mail.subject,
        html: mail.html,
        language: locale,
        idempotencyKey: `receipt:${order.id}:${i}`,
      });
    }
    return this.deps.payments.recordDelivery(order.id, {
      deliveredAt: this.deps.clock.now(),
      locale,
      payerEmail,
      receipt: {
        copy_key: 'email.order_confirmed.body',
        order_ref: order.orderRef,
        gross_eur_cents: Number(order.gross),
        vat_eur_cents: Number(order.vat),
        net_eur_cents: Number(order.net),
        recipients: recipients.size,
      },
    });
  }

  // ---- WF-07 Scenario A, WF-09 vesting, WF-10 dispute, WF-18 link expiry -------------------------------------

  async scenarioACredit(itemId: string): Promise<ScenarioAOutcome> {
    return this.deps.post.scenarioACredit(itemId);
  }

  /** The card refund of a Scenario A item: exactly its effective cash, idempotent per item. */
  async scenarioARefund(orderId: string, itemId: string): Promise<'REFUNDED' | 'NOT_PENDING'> {
    const target = await this.itemOrder(orderId, itemId);
    if (
      target === undefined ||
      target.order.providerPaymentIntentId === null ||
      !target.item.scenarioAChoicePending
    ) {
      return 'NOT_PENDING';
    }
    await this.deps.vendor.refundPaymentIntent(
      target.order.providerPaymentIntentId,
      target.item.effectiveCash,
      `scenario-a-refund:${itemId}`,
    );
    return 'REFUNDED';
  }

  scenarioARefunded(itemId: string): Promise<ScenarioAOutcome> {
    return this.deps.post.scenarioARefunded(itemId);
  }

  private async itemOrder(orderId: string, itemId: string) {
    const order = await this.deps.orders.findOrder(orderId);
    const item = order?.items.find((i) => i.id === itemId);
    return order === undefined || item === undefined ? undefined : { order, item };
  }

  async scenarioAMail(
    orderId: string,
    itemId: string,
    choice: 'SWAP_CREDIT' | 'CARD_REFUND',
    amountCents: bigint,
    orderRef: string,
  ): Promise<void> {
    const target = await this.itemOrder(orderId, itemId);
    const applicantId = target?.order.applicantId ?? null;
    const buyer = applicantId === null ? undefined : await this.deps.orders.readBuyer(applicantId);
    if (buyer === undefined) return;
    const mail = renderRefundOrCredit({
      locale: buyer.preferredLanguage,
      orderRef,
      studentFullName: buyer.fullNameLatin ?? '',
      choice,
      amountCents,
      portalUrl: this.portalUrl(),
    });
    await this.deps.mail.send({
      to: buyer.personalEmail,
      subject: mail.subject,
      html: mail.html,
      language: buyer.preferredLanguage,
      idempotencyKey: `scenario-a:${itemId}`,
    });
  }

  vest(targetId: string, target: 'CREDIT' | 'CAC_PAYOUT'): Promise<VestOutcome> {
    return this.deps.post.vest(targetId, target);
  }

  async disputeCommit(
    intentId: string,
    disputeId: string,
  ): Promise<{ readonly orderId: string | null; readonly clawedBack: number }> {
    const order = await this.deps.orders.findOrderByIntent(intentId);
    if (order === undefined) return { orderId: null, clawedBack: 0 };
    const { clawedBack } = await this.deps.payments.disputeCommit(order.id, disputeId);
    return { orderId: order.id, clawedBack };
  }

  expireLink(linkId: string): Promise<string | null> {
    return this.deps.payments.expireLink(linkId);
  }

  expireCreditRoot(rootId: string): Promise<number> {
    return this.deps.post.expireCreditRoot(rootId);
  }
}

/**
 * `POST /api/v1/webhooks/stripe`: signature on the RAW body (5 min tolerance; 401 otherwise), permanent dedupe in
 * `commerce.stripe_event`, then dispatch to the durable workflows. A dispatch is durable (deterministic workflow
 * ids) BEFORE the event is recorded, so a crash between the two can only cause a harmless re-dispatch on retry.
 */
export class StripeWebhooks {
  constructor(
    private readonly deps: {
      readonly vendor: PaymentPort;
      readonly payments: PaymentStore;
      readonly orders: OrderStore;
      readonly workflows: CommerceWorkflowsPort;
      readonly log: StructuredLog;
      readonly nowMs: () => number;
      readonly awaitMs: number;
    },
  ) {}

  async handle(rawBody: string, signature: string | undefined) {
    const event = this.deps.vendor.verifyStripeWebhook(rawBody, signature, this.deps.nowMs());
    if (event === undefined) throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
    const outcome = await this.dispatch(event);
    const first = await this.deps.payments.recordStripeEvent({
      id: event.id,
      type: event.type,
      allowlisted: {
        payment_intent: event.paymentIntentId ?? null,
        dispute: event.disputeId ?? null,
        decline_code: event.declineCode ?? null,
        card_bin_country: event.cardBinCountry ?? null,
        created: event.createdUnix,
      },
    });
    return { received: true, duplicate: !first, outcome };
  }

  private async within<T>(work: Promise<T>): Promise<T | 'PENDING'> {
    return Promise.race<T | 'PENDING'>([
      work,
      new Promise<'PENDING'>((resolve) => setTimeout(() => resolve('PENDING'), this.deps.awaitMs).unref()),
    ]);
  }

  private async dispatch(event: StripeWebhookEvent): Promise<string> {
    const pi = event.paymentIntentId;
    switch (event.type) {
      case 'payment_intent.succeeded': {
        if (pi === undefined) return 'IGNORED';
        const run = await this.deps.workflows.orderPaid(pi);
        return String(await this.within(run.result));
      }
      case 'payment_intent.canceled': {
        const order = pi === undefined ? undefined : await this.deps.orders.findOrderByIntent(pi);
        if (order === undefined) return 'IGNORED';
        return String(await this.within(this.deps.workflows.closeUnpaidOrder(order.id, 'PI_CANCELED')));
      }
      case 'payment_intent.payment_failed':
        // a decline never releases credits: the payer can retry with another card (BIN metric only)
        this.deps.log({
          event: 'PAYMENT_DECLINED',
          severity: 'P3',
          cardBinCountry: event.cardBinCountry ?? null,
          declineCode: event.declineCode ?? null,
        });
        return 'RECORDED';
      case 'charge.dispute.created': {
        if (pi === undefined || event.disputeId === undefined) return 'IGNORED';
        return String(await this.within(this.deps.workflows.dispute(event.disputeId, pi)));
      }
      default:
        return 'IGNORED';
    }
  }
}
