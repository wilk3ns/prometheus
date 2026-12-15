import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { LineageHead } from '../domain/cfo-guards.js';
import { guard1Violated, guardBasisOfPayout } from '../domain/cfo-guards.js';
import { asTxScope } from '@prometheus/db';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { creditTransitionIn, transitionPayoutsIn } from './credit-ledger.js';

type Trx = Transaction<DB>;

/** The lineage heads of origin order `originOrderId` (swapped ancestors are not heads) with their application status. */
export async function lineageHeadsIn(trx: Trx, originOrderId: string): Promise<LineageHead[]> {
  const { rows } = await sql<{
    id: string;
    item_status: string;
    refunded: string;
    unit_price: string;
    app_status: string | null;
    pending: boolean;
  }>`
    SELECT i.id, i.item_status, i.refunded_eur_cents::text AS refunded, i.unit_price_eur_cents::text AS unit_price,
           a.status AS app_status, i.scenario_a_choice_pending AS pending
      FROM commerce.order_item i
      LEFT JOIN apps.application a ON a.order_item_id = i.id
     WHERE i.origin_order_id = ${originOrderId}::uuid
       AND i.item_status <> 'SWAPPED_PRE_PREFILL'
     ORDER BY i.created_at, i.id`.execute(trx);
  return rows.map((r) => ({
    itemId: r.id,
    itemStatus: r.item_status,
    refundedCents: BigInt(r.refunded),
    unitPriceCents: BigInt(r.unit_price),
    applicationStatus: r.app_status,
    scenarioAChoicePending: r.pending,
  }));
}

/**
 * Guard 1 for one refunded item (ruling 3): the lineage is the item's stored `origin_order_id`. An item without one (a legacy row) cannot be
 * evaluated: that is never silent, it is a P1 `CFO_GUARD_ORIGIN_MISSING` in the caller's transaction (architect M-A3b C2 L-4).
 */
export async function enforceItemCfoGuard1In(
  trx: Trx,
  ids: IdGen,
  incidents: IncidentSinkPort,
  item: { readonly id: string; readonly origin_order_id: string | null },
  lockedOwners: ReadonlySet<string>,
): Promise<number> {
  if (item.origin_order_id === null) {
    await incidents.raiseIn(asTxScope(trx), {
      priority: 'P1',
      category: 'CFO_GUARD_ORIGIN_MISSING',
      dedupeKey: incidentKey('cfo-origin-missing', item.id),
      summary: { itemId: item.id },
    });
    return 0;
  }
  return enforceCfoGuard1In(trx, ids, item.origin_order_id, lockedOwners);
}

/**
 * CFO guard 1 inside T-SCEN, T-REFUND and WF-09: when the retained lineages of `originOrderId` no longer reach the Beta
 * minimum, the order's UNVESTED referral rewards (PROMO_CREDIT heads still pending, and the partner payout) are clawed
 * back at once. The caller holds L0, L1 of every owner of the order's heads and L2 of the order (H6 lock set).
 * `lockedOwners` is the L1 set of the caller's `lockScope`; rewards of any other owner are left untouched.
 * Returns the number of rewards clawed back.
 */
export async function enforceCfoGuard1In(
  trx: Trx,
  ids: IdGen,
  originOrderId: string,
  lockedOwners: ReadonlySet<string>,
): Promise<number> {
  const heads = await lineageHeadsIn(trx, originOrderId);
  if (heads.length === 0) return 0;
  // U-6: a partner payout of at most EUR 15 stays earned while one lineage is not card-refunded; a larger one and every credit keep the Beta minimum
  const pending = await trx
    .selectFrom('commerce.cac_payout')
    .select('amount_eur_cents')
    .where('referee_order_id', '=', originOrderId)
    .where('status', '=', 'PENDING_VEST')
    .executeTakeFirst();
  const creditsViolated = guard1Violated(heads);
  const payoutViolated =
    pending !== undefined && guard1Violated(heads, guardBasisOfPayout(Number(pending.amount_eur_cents)));
  if (!creditsViolated && !payoutViolated) return 0;
  // M-1: a reward whose owner has no applicant row (never locked) is skipped, not clawed back: the lock-scope P1 reports it
  if (lockedOwners.size === 0) return 0;
  const rewards = !creditsViolated
    ? []
    : await trx
        .selectFrom('commerce.credit_head')
        .select('id')
        .where('order_id', '=', originOrderId)
        .where('applicant_id', 'in', [...lockedOwners])
        .where('reason_code', 'in', ['REFERRAL_EARNED', 'VEST_RESULT'])
        .where('status', 'in', ['PENDING_VEST', 'PENDING_PASSPORT_MRZ', 'HELD_SIBLING_REVIEW'])
        .execute();
  let clawed = 0;
  for (const r of rewards) {
    if (r.id === null) continue;
    await creditTransitionIn(trx, ids, r.id, 'CLAWED_BACK', 'VEST_RESULT');
    clawed += 1;
  }
  if (payoutViolated)
    clawed += (
      await transitionPayoutsIn(trx, { refereeOrderId: originOrderId }, 'PENDING_VEST', 'CLAWED_BACK')
    ).length;
  return clawed;
}
