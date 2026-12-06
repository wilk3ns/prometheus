import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Kysely, type Transaction } from 'kysely';
import { planClawback, type LineageHead } from '../domain/clawback.js';
import { clawbackUpToIn, creditEarnIn, scheduleCreditExpiryIn } from './credit-ledger.js';

type Trx = Transaction<DB>;

/**
 * Single-leg dispute handling of SWAP_CREDIT (ENG-T4 §4.4 `T-DISPUTE`, `R-14`). Everything here runs inside the
 * dispute transaction under L0 + L1 + L2 of the disputed order and moves credits only through the ledger functions.
 *
 *  - {@link clawbackSwapCreditsIn}: an ACTIVE chargeback claws back the SWAP_CREDIT that the disputed order's swaps
 *    minted, at most `dispute.amount_eur_cents` in total and AVAILABLE heads only. What cannot be recovered (already
 *    reserved or consumed by another order) is returned so the caller can raise the P0. Re-runs are exact: the
 *    cents already clawed under the same dispute reduce the remaining cap.
 *  - {@link restoreClawedSwapCreditIn}: a `won` dispute mints an AVAILABLE `OPS_CORRECTION` root for the cents
 *    clawed, once per dispute.
 */
export const clawbackJustification = (disputeId: string): string => `DISPUTE_CLAWBACK:${disputeId}`;
export const restoreJustification = (disputeId: string): string => `DISPUTE_WON_RESTORE:${disputeId}`;

export interface ClawbackResult {
  /** Cents clawed back by THIS call. */
  readonly clawedCents: bigint;
  /** Lineage cents that could not be clawed because the head is no longer AVAILABLE (reserved / consumed). */
  readonly unrecoverableCents: bigint;
}

/** Cents already clawed back under `justification` (the idempotence ledger of one dispute). */
async function clawedUnder(trx: Trx, justification: string): Promise<bigint> {
  const r = await trx
    .selectFrom('commerce.credit_ledger')
    .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount_eur_cents'), sql<string>`0`).as('total'))
    .where('status', '=', 'CLAWED_BACK')
    .where('justification', '=', justification)
    .executeTakeFirstOrThrow();
  return BigInt(r.total);
}

export async function clawbackSwapCreditsIn(
  trx: Trx,
  ids: IdGen,
  args: { readonly orderId: string; readonly disputeId: string; readonly capCents: bigint },
): Promise<ClawbackResult> {
  const justification = clawbackJustification(args.disputeId);
  const remaining = args.capCents - (await clawedUnder(trx, justification));
  // lineage: heads of SWAP_CREDIT roots that this order's swaps minted
  const heads = await trx
    .selectFrom('commerce.credit_head as h')
    .innerJoin('commerce.credit_ledger as r', 'r.id', 'h.root_id')
    .select(['h.id', 'h.status', 'h.amount_eur_cents'])
    .where('r.order_id', '=', args.orderId)
    .where('r.credit_type', '=', 'SWAP_CREDIT')
    .where('h.status', 'in', ['AVAILABLE', 'RESERVED', 'CONSUMED'])
    .orderBy('h.created_at')
    .orderBy('h.id')
    .execute();
  const plan = planClawback(
    heads.flatMap((h) =>
      h.id === null || h.amount_eur_cents === null || h.status === null
        ? []
        : [{ id: h.id, status: h.status as LineageHead['status'], amount: BigInt(h.amount_eur_cents) }],
    ),
    remaining,
  );
  let clawed = 0n;
  for (const t of plan.takes) {
    // the function re-caps at `t.cents` and splits the head when it is larger
    clawed += await clawbackUpToIn(trx, ids, t.headId, t.cents, justification);
  }
  return { clawedCents: clawed, unrecoverableCents: plan.unrecoverableCents };
}

/** Mints the restore root for a won dispute; returns the cents restored (0 when nothing was clawed or already restored). */
export async function restoreClawedSwapCreditIn(
  trx: Trx,
  ids: IdGen,
  args: { readonly orderId: string; readonly disputeId: string },
): Promise<bigint> {
  const clawJustification = clawbackJustification(args.disputeId);
  const restoreText = restoreJustification(args.disputeId);
  const done = await trx
    .selectFrom('commerce.credit_ledger')
    .select('id')
    .where('justification', '=', restoreText)
    .limit(1)
    .executeTakeFirst();
  if (done !== undefined) return 0n;
  const clawedRows = await trx
    .selectFrom('commerce.credit_ledger')
    .select(['applicant_id', 'season_code', 'amount_eur_cents'])
    .where('status', '=', 'CLAWED_BACK')
    .where('justification', '=', clawJustification)
    .execute();
  const first = clawedRows[0];
  if (first === undefined) return 0n;
  const total = clawedRows.reduce((a, r) => a + BigInt(r.amount_eur_cents), 0n);
  const rootId = await creditEarnIn(trx, ids, {
    applicantId: first.applicant_id,
    creditType: 'SWAP_CREDIT',
    initialStatus: 'AVAILABLE',
    amountCents: total,
    seasonCode: first.season_code,
    reasonCode: 'OPS_CORRECTION',
    orderId: args.orderId,
    justification: restoreText,
  });
  await scheduleCreditExpiryIn(trx, ids, rootId);
  return total;
}

/**
 * `lineageSwapLocked` (ENG-T4 Annex B §4.3.5, Annex H M-2): a swap is refused with `SWAP_LOCKED` while ANY dispute on the
 * lineage (every payment leg's order or PaymentIntent) is open or `won`: a `won` dispute stays locked until the T7 Ops
 * unlock. Only `warning_closed` (an inquiry that never became a chargeback) releases the lock. This is deliberately
 * not the refund gate (`SettlementStore.blockingDispute`, spec l.1540), which a `won` dispute does release.
 */
export async function lineageSwapLockedIn(
  ex: Pick<Kysely<DB>, 'selectFrom'>,
  args: { readonly orderIds: readonly string[]; readonly paymentIntentIds: readonly string[] },
): Promise<boolean> {
  if (args.orderIds.length === 0 && args.paymentIntentIds.length === 0) return false;
  const r = await ex
    .selectFrom('commerce.settlement_obligation')
    .select('id')
    .where('kind', '=', 'DISPUTE')
    .where((eb) =>
      eb.or([
        ...(args.orderIds.length > 0 ? [eb('order_id', 'in', [...args.orderIds])] : []),
        ...(args.paymentIntentIds.length > 0
          ? [eb('payment_intent_id', 'in', [...args.paymentIntentIds])]
          : []),
      ]),
    )
    .where((eb) => eb.or([eb('dispute_status', 'is', null), eb('dispute_status', '!=', 'warning_closed')]))
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}
