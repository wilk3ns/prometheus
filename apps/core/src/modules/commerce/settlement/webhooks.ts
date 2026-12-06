import { ApiError } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import type { PaymentFacts, PaymentPort, StripeWebhookEvent } from '@prometheus/infra-ports';
import { sql } from 'kysely';
import { OPEN_ORDER_STATUSES } from '../domain/rules.js';
import type { Trx } from '../infra/commerce-runner.js';
import { lockOrder } from '../infra/locks.js';
import type { ObligationWriter } from '../infra/obligation-store.js';

/**
 * `POST /api/v1/webhooks/stripe` (ENG-T4 §4.4 `T-EVENT`): signature on the RAW body first (401 otherwise), then ONE
 * `DEFAULT` transaction OUTSIDE L0 that dedupes the event (`commerce.stripe_event`) and enqueues or nudges the
 * obligation it implies, together; the work itself happens after the commit (inline kick, bounded wait) and, if the
 * process dies, in the driver. The only lock it takes is L2 (`FOR UPDATE`) on an order it resolved: never L1 (M-12).
 * A dispute whose order cannot be resolved from the database is resolved from the vendor BEFORE the transaction (F-7);
 * a vendor error there answers 503 with nothing recorded, so Stripe retries.
 */
export interface WebhookDeps {
  readonly db: Database;
  readonly vendor: PaymentPort;
  readonly writer: ObligationWriter;
  readonly log: (event: Record<string, unknown>) => void;
  readonly nowMs: () => number;
  /** Runs the freshly enqueued obligations now (best effort). */
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  /** Upper bound on how long the HTTP answer waits for the inline kick. */
  readonly awaitMs: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISPUTE_TERMINAL = ['won', 'lost', 'warning_closed'] as const;

export interface WebhookResult {
  readonly received: true;
  readonly duplicate: boolean;
  readonly outcome: string;
}

export class StripeWebhooks {
  constructor(private readonly d: WebhookDeps) {}

  async handle(rawBody: string, signature: string | undefined): Promise<WebhookResult> {
    const event = this.d.vendor.verifyStripeWebhook(rawBody, signature, this.d.nowMs());
    if (event === undefined) throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
    const prefetched = await this.prefetchDisputeFacts(event);
    const kicks: string[] = [];
    const result = await runTx(
      this.d.db,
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
    if (kicks.length > 0) await this.kickBounded(kicks);
    return result;
  }

  private async kickBounded(ids: readonly string[]): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.d.awaitMs);
      timer.unref();
    });
    try {
      await Promise.race([this.d.kick(ids).catch(() => undefined), bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** F-7: for `charge.dispute.*` the vendor's facts are read BEFORE the transaction when the DB cannot resolve the order. */
  private async prefetchDisputeFacts(event: StripeWebhookEvent): Promise<PaymentFacts | undefined> {
    if (!event.type.startsWith('charge.dispute.') || event.paymentIntentId === undefined) return undefined;
    if ((await this.resolveDisputeOrder(this.d.db, event, undefined)) !== null) return undefined;
    try {
      return await this.d.vendor.retrievePaymentFacts(event.paymentIntentId);
    } catch {
      throw new ApiError('SERVICE_UNAVAILABLE', 'vendor lookup failed; retry', { retryAfterSeconds: 3 });
    }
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
    const { writer, log } = this.d;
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
        return 'RECORDED';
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

  private async refundEvent(trx: Trx, event: StripeWebhookEvent, kicks: string[]): Promise<string> {
    const { writer, log } = this.d;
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
    const { writer } = this.d;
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
