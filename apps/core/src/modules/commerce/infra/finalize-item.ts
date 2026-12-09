import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { computeVatCreditNoteReduction } from '../domain/vat-credit-note.js';
import { parseLegs } from '../domain/swap-legs.js';
import type { IncidentSinkPort } from '../../ops/index.js';
import { enforceItemCfoGuard1In } from './cfo-guards.js';
import type { ObligationWriter } from './obligation-store.js';

type Trx = Transaction<DB>;

/**
 * `finalizeItem` (ENG-T5 section 3.3): run by T-REFUND after EVERY state change of a Scenario A `PARTIAL_REFUND`
 * (SUCCEEDED, or back to MANUAL_PAYOUT_REQUIRED as FAILED_AFTER_SUCCESS), under L0, the H6 lock set, L2 of every leg
 * order, L5 of the item and L6 of the sibling obligations. Everything is RECOMPUTED from the obligation ledger, so the
 * figures move down again when a refund that had succeeded later fails:
 *
 *  - `item.refunded_eur_cents = sum(SUCCEEDED PARTIAL_REFUND of the item)`;
 *  - every leg `SUCCEEDED` -> `REFUNDED` (+ the `OUTCOME_CARD_REFUND` mail once), else `REFUND_PENDING`;
 *  - every non-DISPUTED leg order -> `PAID` / `PARTIALLY_REFUNDED` / `REFUNDED` from the cents refunded on ITS payment
 *    intent, and its `vat_credit_note_eur_cents` (M6, `NEW-10`);
 *  - CFO guard 1 is re-verified for the origin order (unvested rewards are clawed back when the order fell below the minimum).
 */
export async function finalizeItemIn(
  trx: Trx,
  ids: IdGen,
  writer: ObligationWriter,
  incidents: IncidentSinkPort,
  itemId: string,
  lockedOwners: ReadonlySet<string>,
): Promise<void> {
  const item = await trx
    .selectFrom('commerce.order_item')
    .selectAll()
    .where('id', '=', itemId)
    .forUpdate()
    .executeTakeFirst();
  if (item === undefined || (item.item_status !== 'REFUND_PENDING' && item.item_status !== 'REFUNDED'))
    return;
  const obligations = await trx
    .selectFrom('commerce.settlement_obligation')
    .select(['id', 'status', 'amount_eur_cents', 'order_id', 'payment_intent_id'])
    .where('kind', '=', 'PARTIAL_REFUND')
    .where('order_item_id', '=', itemId)
    .orderBy('id')
    .forUpdate()
    .execute();
  if (obligations.length === 0) return;
  const succeeded = obligations.filter((o) => o.status === 'SUCCEEDED');
  const refunded = succeeded.reduce((a, o) => a + BigInt(o.amount_eur_cents ?? 0), 0n);
  const all = succeeded.length === obligations.length;
  await trx
    .updateTable('commerce.order_item')
    .set({ refunded_eur_cents: refunded.toString(), item_status: all ? 'REFUNDED' : 'REFUND_PENDING' })
    .where('id', '=', itemId)
    .execute();
  if (all) {
    await writer.enqueueIn(trx, {
      kind: 'SEND_RECEIPT',
      dedupeKey: `mail:refund:${itemId}`,
      orderId: item.order_id,
      orderItemId: itemId,
      paymentIntentId: null,
      reasonCode: 'OUTCOME_CARD_REFUND',
    });
  }
  const legs = parseLegs(item.source_payment_legs_json) ?? [];
  const legOrderIds = [...new Set([item.order_id, ...legs.map((l) => l.orderId)])].sort();
  for (const orderId of legOrderIds) {
    const o = await trx
      .selectFrom('commerce.order')
      .select([
        'id',
        'status',
        'gross_eur_cents',
        'vat_eur_cents',
        'tax_jurisdiction',
        'az_vat_regime',
        'provider_payment_intent_id',
      ])
      .where('id', '=', orderId)
      .executeTakeFirst();
    if (o === undefined || o.status === 'DISPUTED') continue;
    const { rows } = await sql<{ cum: string }>`
      SELECT coalesce(sum(amount_eur_cents), 0)::text AS cum
        FROM commerce.settlement_obligation
       WHERE kind = 'PARTIAL_REFUND' AND status = 'SUCCEEDED' AND order_id = ${orderId}::uuid
         AND payment_intent_id IS NOT DISTINCT FROM ${o.provider_payment_intent_id}`.execute(trx);
    const paidRefunded = BigInt(rows[0]?.cum ?? '0');
    const gross = BigInt(o.gross_eur_cents);
    const status = paidRefunded === 0n ? 'PAID' : paidRefunded < gross ? 'PARTIALLY_REFUNDED' : 'REFUNDED';
    const reduction = computeVatCreditNoteReduction(
      {
        grossCents: gross,
        vatCents: BigInt(o.vat_eur_cents),
        taxJurisdiction: o.tax_jurisdiction,
        azVatRegime: o.az_vat_regime === 'POST_STS_INCLUSIVE' ? 'POST_STS_INCLUSIVE' : 'PRE_STS_BETA',
      },
      paidRefunded,
    );
    await trx
      .updateTable('commerce.order')
      .set({
        vat_credit_note_eur_cents: reduction.toString(),
        ...(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(o.status) ? { status } : {}),
      })
      .where('id', '=', orderId)
      .execute();
  }
  // ruling 3: the lineage's CART order is the item's stored `origin_order_id` (generated from `legs[0]`, which a swap keeps as the frozen origin)
  await enforceItemCfoGuard1In(trx, ids, incidents, item, lockedOwners);
}
