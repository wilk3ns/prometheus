import { runTx, type Database } from '@prometheus/db';
import type { PaymentFacts, StripeWebhookEvent } from '@prometheus/infra-ports';
import { sql } from 'kysely';
import { FAILED_CONFIRM_CAP, FAILED_CONFIRM_WINDOW_MS, OPEN_ORDER_STATUSES } from '../../domain/rules.js';
import { requestClose } from '../../settlement/close-requests.js';
import type { WebhookResult, WebhookStore } from '../../settlement/ports.js';
import type { Trx } from '../commerce-runner.js';
import { lockOrder } from '../locks.js';
import type { ObligationWriter } from '../obligation-store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISPUTE_TERMINAL = ['won', 'lost', 'warning_closed'] as const;

/** `WebhookStore`: dedupe of the Stripe event and the obligation it implies, in ONE `DEFAULT` transaction outside L0. */
export class KyselyWebhookStore implements WebhookStore {
  constructor(
    private readonly db: Database,
    private readonly writer: ObligationWriter,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async disputeOrderKnown(event: StripeWebhookEvent): Promise<boolean> {
    return (await this.resolveDisputeOrder(this.db, event, undefined)) !== null;
  }

  async record(
    event: StripeWebhookEvent,
    prefetched: PaymentFacts | undefined,
  ): Promise<{ readonly result: WebhookResult; readonly kicks: readonly string[] }> {
    const kicks: string[] = [];
    const result = await runTx(
      this.db,
      'DEFAULT',
      async (trx): Promise<WebhookResult> => {
        kicks.length = 0;
        const first = await trx
          .insertInto('commerce.stripe_event')
          .values({
            id: event.id,
            event_type: event.type,
            payload_allowlisted: JSON.stringify({
              payment_intent: event.paymentIntentId ?? null,
              dispute: event.disputeId ?? null,
              decline_code: event.declineCode ?? null,
              card_bin_country: event.cardBinCountry ?? null,
              created: event.createdUnix,
            }),
          })
          .onConflict((oc) => oc.column('id').doNothing())
          .returning('id')
          .executeTakeFirst();
        if (first === undefined) return { received: true, duplicate: true, outcome: 'DUPLICATE' };
        const outcome = await this.dispatch(trx, event, prefetched, kicks);
        return { received: true, duplicate: false, outcome };
      },
      { lockTimeoutMs: 2000 },
    );
    return { result, kicks };
  }

  /** F-7 resolution order: attached PI, latest obligation for the PI, the event's own metadata, the vendor's metadata. */
  private async resolveDisputeOrder(
    ex: Database | Trx,
    event: StripeWebhookEvent,
    facts: PaymentFacts | undefined,
  ): Promise<string | null> {
    const pi = event.paymentIntentId;
    if (pi !== undefined) {
      const attached = await ex
        .selectFrom('commerce.order')
        .select('id')
        .where('provider_payment_intent_id', '=', pi)
        .executeTakeFirst();
      if (attached !== undefined) return attached.id;
      const prior = await ex
        .selectFrom('commerce.settlement_obligation')
        .select('order_id')
        .where('payment_intent_id', '=', pi)
        .where('order_id', 'is not', null)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (prior?.order_id !== undefined && prior.order_id !== null) return prior.order_id;
    }
    for (const candidate of [event.metadataOrderId, facts?.metadataOrderId]) {
      if (candidate === undefined || !UUID.test(candidate)) continue;
      const o = await ex
        .selectFrom('commerce.order')
        .select('id')
        .where('id', '=', candidate)
        .executeTakeFirst();
      if (o !== undefined) return o.id;
    }
    return null;
  }

  private async dispatch(
    trx: Trx,
    event: StripeWebhookEvent,
    prefetched: PaymentFacts | undefined,
    kicks: string[],
  ): Promise<string> {
    const { writer, log } = this;
    const pi = event.paymentIntentId;
    switch (event.type) {
      case 'payment_intent.succeeded': {
        if (pi === undefined) return 'IGNORED';
        const byPi = await trx
          .selectFrom('commerce.order')
          .select('id')
          .where('provider_payment_intent_id', '=', pi)
          .executeTakeFirst();
        if (byPi !== undefined) await lockOrder(trx, byPi.id);
        const r = await writer.enqueueIn(trx, {
          kind: 'ORDER_PAID',
          dedupeKey: `paid:${pi}`,
          orderId: byPi?.id ?? null,
          paymentIntentId: pi,
          reasonCode: 'WEBHOOK',
        });
        kicks.push(r.id);
        return 'ORDER_PAID_ENQUEUED';
      }
      case 'payment_intent.canceled': {
        if (pi === undefined) return 'IGNORED';
        const order = await trx
          .selectFrom('commerce.order')
          .select('id')
          .where('provider_payment_intent_id', '=', pi)
          .executeTakeFirst();
        if (order === undefined) return 'IGNORED';
        const locked = await lockOrder(trx, order.id);
        if (locked === undefined || !OPEN_ORDER_STATUSES.some((s) => s === locked.status)) return 'IGNORED';
        const r = await writer.enqueueIn(trx, {
          kind: 'CLOSE_ORDER',
          dedupeKey: `close:${order.id}`,
          orderId: order.id,
          paymentIntentId: null,
          reasonCode: 'PI_CANCELED',
        });
        kicks.push(r.id);
        return 'CLOSE_ENQUEUED';
      }
      case 'payment_intent.payment_failed':
        // a decline never releases credits: the payer can retry with another card (BIN telemetry only, CB-02)
        log({
          event: 'PAYMENT_DECLINED',
          severity: 'P3',
          cardBinCountry: event.cardBinCountry ?? null,
          declineCode: event.declineCode ?? null,
        });
        return pi === undefined ? 'RECORDED' : this.failedConfirmCap(trx, pi, kicks);
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed':
        return this.refundEvent(trx, event, kicks);
      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed':
        return this.disputeEvent(trx, event, prefetched, kicks);
      default:
        return 'IGNORED';
    }
  }

  /**
   * ADR-S-T7-21 / M-21: the failed confirmations of one PaymentIntent in the last 24 h (this event included: it is recorded before the dispatch). At the cap the order is closed
   * (`ATTEMPTS_EXHAUSTED`); T-CLOSE cancels the PaymentIntent at the vendor, so no further confirmation can succeed. Below it a decline stays a decline: the same order is retried.
   */
  private async failedConfirmCap(trx: Trx, paymentIntentId: string, kicks: string[]): Promise<string> {
    const { rows } = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM commerce.stripe_event
       WHERE event_type = 'payment_intent.payment_failed'
         AND (payload_allowlisted ->> 'payment_intent') = ${paymentIntentId}
         AND received_at > now() - make_interval(secs => ${FAILED_CONFIRM_WINDOW_MS / 1000})`.execute(trx);
    if (Number(rows[0]?.n ?? '0') < FAILED_CONFIRM_CAP) return 'RECORDED';
    const order = await trx
      .selectFrom('commerce.order')
      .select('id')
      .where('provider_payment_intent_id', '=', paymentIntentId)
      .executeTakeFirst();
    if (order === undefined) return 'RECORDED';
    const locked = await lockOrder(trx, order.id);
    if (locked === undefined || !OPEN_ORDER_STATUSES.some((s) => s === locked.status)) return 'RECORDED';
    const obligationId = await requestClose(trx, this.writer, order.id, 'ATTEMPTS_EXHAUSTED');
    if (obligationId === undefined) return 'RECORDED';
    kicks.push(obligationId);
    this.log({ event: 'PAYMENT_ATTEMPTS_EXHAUSTED', severity: 'P2', orderId: order.id });
    return 'CLOSE_ENQUEUED';
  }

  private async refundEvent(trx: Trx, event: StripeWebhookEvent, kicks: string[]): Promise<string> {
    const { writer, log } = this;
    const row =
      event.refundObligationId !== undefined && UUID.test(event.refundObligationId)
        ? await trx
            .selectFrom('commerce.settlement_obligation')
            .select(['id', 'status', 'ops_resolution'])
            .where('id', '=', event.refundObligationId)
            .where('kind', 'in', ['FULL_REFUND', 'PARTIAL_REFUND'])
            .executeTakeFirst()
        : event.refundId === undefined
          ? undefined
          : await trx
              .selectFrom('commerce.settlement_obligation')
              .select(['id', 'status', 'ops_resolution'])
              .where('vendor_refund_id', '=', event.refundId)
              .executeTakeFirst();
    if (row === undefined) {
      log({ event: 'UNKNOWN_REFUND', severity: 'P1', refundType: event.type });
      return 'UNKNOWN_REFUND';
    }
    if (row.ops_resolution !== null && row.ops_resolution !== 'CLAIM_IN_PROGRESS') return 'OPS_SETTLED';
    if (row.status === 'PENDING' || row.status === 'VENDOR_PENDING') {
      await writer.nudgeIn(trx, row.id);
      kicks.push(row.id);
      return 'NUDGED';
    }
    if (row.status === 'SUCCEEDED' && event.type !== 'refund.created') {
      if (await writer.reopenRefundIn(trx, row.id)) {
        kicks.push(row.id);
        return 'REOPENED';
      }
    }
    return 'IGNORED';
  }

  private async disputeEvent(
    trx: Trx,
    event: StripeWebhookEvent,
    prefetched: PaymentFacts | undefined,
    kicks: string[],
  ): Promise<string> {
    const { writer } = this;
    if (event.disputeId === undefined || event.paymentIntentId === undefined) return 'IGNORED';
    const orderId = await this.resolveDisputeOrder(trx, event, prefetched);
    if (orderId !== null) await lockOrder(trx, orderId);
    const dedupeKey = `dispute:${event.disputeId}`;
    const status = event.disputeStatus ?? null;
    const r = await writer.enqueueIn(trx, {
      kind: 'DISPUTE',
      dedupeKey,
      orderId,
      paymentIntentId: event.paymentIntentId,
      amountCents:
        event.disputeAmountCents !== undefined && event.disputeAmountCents > 0n
          ? event.disputeAmountCents
          : null,
      reasonCode: 'WEBHOOK',
    });
    // a later event may carry the amount an earlier one lacked (EUR only: the parser drops other currencies); the
    // clawback cap R-14 reads it, and a set amount is never overwritten
    let amountSet = false;
    if (event.disputeAmountCents !== undefined && event.disputeAmountCents > 0n) {
      const set = await trx
        .updateTable('commerce.settlement_obligation')
        .set({
          amount_eur_cents: sql`coalesce(amount_eur_cents, ${event.disputeAmountCents.toString()}::bigint)`,
        })
        .where('id', '=', r.id)
        .where('amount_eur_cents', 'is', null)
        .returning('id')
        .executeTakeFirst();
      amountSet = set !== undefined;
    }
    // `dispute_status` moves forward only: a terminal status (won / lost / warning_closed) is never overwritten (M-i)
    const changed = await trx
      .updateTable('commerce.settlement_obligation')
      .set({ dispute_status: status, updated_at: sql`now()` })
      .where('id', '=', r.id)
      .where((eb) =>
        eb.or([eb('dispute_status', 'is', null), eb('dispute_status', 'not in', [...DISPUTE_TERMINAL])]),
      )
      .where(sql<boolean>`dispute_status IS DISTINCT FROM ${status}`)
      .returning('id')
      .executeTakeFirst();
    if (changed !== undefined || amountSet) {
      // a status change or a newly known amount on a settled row re-opens it: the handler is idempotent and applies the new status
      await trx
        .updateTable('commerce.settlement_obligation')
        .set({ status: 'PENDING', updated_at: sql`now()` })
        .where('id', '=', r.id)
        .where('status', '=', 'SUCCEEDED')
        .execute();
      await trx
        .updateTable('apps.due_timer')
        .set({ run_at: sql<Date>`now()`, fired_at: null })
        .where('dedupe_key', '=', `drive:${r.id}`)
        .where('cancelled_at', 'is', null)
        .execute();
    }
    kicks.push(r.id);
    return 'DISPUTE_ENQUEUED';
  }
}
