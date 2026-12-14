import type { AzVatRegime, CloseReason, OrderStatus, PricingCatalog } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import type { Selectable } from 'kysely';
import { CampaignLabelKey } from '@prometheus/contracts';
import type { OrderCampaignRef, OrderItemView, OrderView, QuoteInputs } from '../app/ports.js';
import { REFUND_KINDS } from '../domain/obligations.js';
import { refundStateOf, type RefundLegFacts } from '../domain/refund-state.js';
import type { Executor } from './commerce-reads.js';

/** Row <-> view mapping of `commerce."order"` / `order_item` and the frozen quote inputs (shared by the stores). */
type OrderDb = Selectable<DB['commerce.order']>;
type ItemDb = Selectable<DB['commerce.order_item']>;

function rec(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function inputsToJson(i: QuoteInputs, matchedProfileVersion?: number): string {
  return JSON.stringify({
    ...(matchedProfileVersion === undefined ? {} : { matched_profile_version: matchedProfileVersion }),
    kind: i.kind,
    items: i.items.map((x) => ({ program_id: x.program_id, admission_season: x.admission_season })),
    promo_code: i.promoCode,
    season_code: i.seasonCode,
    ...(i.swap === undefined
      ? {}
      : {
          swap: {
            application_id: i.swap.applicationId,
            ...(i.swap.oldItemId === undefined ? {} : { old_item_id: i.swap.oldItemId }),
            ...(i.swap.oldEntitledCents === undefined
              ? {}
              : { old_entitled_value_eur_cents: i.swap.oldEntitledCents }),
            ...(i.swap.newPriceCents === undefined ? {} : { new_price_eur_cents: i.swap.newPriceCents }),
            ...(i.swap.deltaCents === undefined ? {} : { delta_eur_cents: i.swap.deltaCents }),
          },
        }),
  });
}

export function inputsFromJson(v: unknown): QuoteInputs {
  const r = rec(v);
  const items = Array.isArray(r['items']) ? (r['items'] as unknown[]) : [];
  const swap = rec(r['swap']);
  return {
    kind: r['kind'] === 'SWAP_DELTA' ? 'SWAP_DELTA' : 'CART',
    items: items.map((x) => {
      const i = rec(x);
      return {
        program_id: String(i['program_id']),
        admission_season: String(i['admission_season']),
      };
    }),
    promoCode: typeof r['promo_code'] === 'string' ? r['promo_code'] : null,
    seasonCode: typeof r['season_code'] === 'string' ? r['season_code'] : '',
    ...(typeof r['matched_profile_version'] === 'number'
      ? { matchedProfileVersion: r['matched_profile_version'] }
      : {}),
    ...(r['kind'] === 'SWAP_DELTA'
      ? {
          swap: {
            applicationId: String(swap['application_id']),
            ...(typeof swap['old_item_id'] === 'string' ? { oldItemId: swap['old_item_id'] } : {}),
            ...(typeof swap['old_entitled_value_eur_cents'] === 'string'
              ? { oldEntitledCents: swap['old_entitled_value_eur_cents'] }
              : {}),
            ...(typeof swap['new_price_eur_cents'] === 'string'
              ? { newPriceCents: swap['new_price_eur_cents'] }
              : {}),
            ...(typeof swap['delta_eur_cents'] === 'string' ? { deltaCents: swap['delta_eur_cents'] } : {}),
          },
        }
      : {}),
  };
}

export function toItemView(r: ItemDb, legs: readonly RefundLegFacts[] = []): OrderItemView {
  return {
    id: r.id,
    programId: r.program_id,
    programSeasonSpecId: r.program_season_spec_id,
    admissionSeason: r.admission_season,
    pricingTier: r.pricing_tier_code,
    unitPrice: BigInt(r.unit_price_eur_cents),
    discount: BigInt(r.discount_eur_cents),
    effectiveCash: BigInt(r.effective_cash_eur_cents),
    refunded: BigInt(r.refunded_eur_cents),
    itemStatus: r.item_status,
    scenarioAChoicePending: r.scenario_a_choice_pending,
    refundState: refundStateOf(legs),
  };
}

export function toOrderView(
  o: OrderDb,
  items: readonly ItemDb[],
  legsByItem: ReadonlyMap<string, readonly RefundLegFacts[]>,
  /** Required: an omitted campaign would silently disable the bounty gate and the late seat check (review L-2). */
  campaign: OrderCampaignRef | null,
): OrderView {
  return {
    id: o.id,
    orderRef: o.order_ref,
    applicantId: o.applicant_id,
    status: o.status as OrderStatus,
    paidByRole: o.paid_by_role as OrderView['paidByRole'],
    seasonCode: o.season_code,
    catalogUsed: o.catalog_used as PricingCatalog,
    foundingBetaApplied: o.founding_beta_applied,
    campaign,
    promoCode: o.promo_code,
    inputs: inputsFromJson(o.priced_inputs_json),
    pricedSha256: o.priced_sha256,
    taxJurisdiction: o.tax_jurisdiction,
    azVatRegime: o.az_vat_regime as AzVatRegime,
    listSubtotal: BigInt(o.list_subtotal_eur_cents),
    tier1Discount: BigInt(o.tier1_discount_eur_cents),
    promoDiscount: BigInt(o.promo_discount_eur_cents),
    swapCreditUsed: BigInt(o.swap_credit_used_eur_cents),
    promoCreditUsed: BigInt(o.promo_credit_used_eur_cents),
    gross: BigInt(o.gross_eur_cents),
    vat: BigInt(o.vat_eur_cents),
    net: BigInt(o.net_eur_cents),
    providerPaymentIntentId: o.provider_payment_intent_id,
    requiresGuardian: o.requires_guardian,
    guardianName: o.guardian_name,
    guardianEmail: o.guardian_email,
    paymentWindowExpiresAt: o.payment_window_expires_at,
    closeReason: o.close_reason as CloseReason | null,
    orderKind: o.order_kind === 'SWAP_DELTA' ? 'SWAP_DELTA' : 'CART',
    swapFromOrderItemId: o.swap_from_order_item_id,
    swapTargetApplicationId: o.swap_target_application_id,
    vatCreditNote: BigInt(o.vat_credit_note_eur_cents),
    processingRearmCount: o.processing_rearm_count,
    createdAt: o.created_at,
    paidAt: o.paid_at,
    vos55DeliveredAt: o.vos_55_email_delivered_at,
    items: items.map((i) => toItemView(i, legsByItem.get(i.id))),
  };
}

/**
 * What an application created by this order is judged against (TECH_CONSULT-13 Q1): the profile version T-CREATE froze (B17) and
 * the moment it did. An order that lacks the version cannot occur (T-CREATE always writes it), so a missing one is a defect
 * that must not become a self-comparison later: it fails the payment commit loudly instead.
 */
export function pricedFacts(order: OrderView): { pricedProfileVersion: number; pricedAt: Date } {
  const version = order.inputs.matchedProfileVersion;
  if (version === undefined) throw new Error('an order was priced without its matched profile version');
  return { pricedProfileVersion: version, pricedAt: order.createdAt };
}

/** The campaign an order was priced under: its id and code from the campaign table, the percent the ORDER froze (never the campaign's current one). */
async function loadOrderCampaign(ex: Executor, o: OrderDb): Promise<OrderCampaignRef | null> {
  if (o.campaign_id === null) return null;
  if (o.campaign_pct === null) throw new Error('an order carries a campaign id without its frozen percent');
  const c = await ex
    .selectFrom('commerce.price_campaign')
    .select(['id', 'code', 'label_key'])
    .where('id', '=', o.campaign_id)
    .executeTakeFirstOrThrow();
  return { id: c.id, code: c.code, labelKey: CampaignLabelKey.parse(c.label_key), pct: o.campaign_pct };
}

/** The order (and its items) matching `id`. Never locks: take L2 through `lockOrder` first. */
export async function loadOrder(ex: Executor, id: string): Promise<OrderView | undefined> {
  const o = await ex.selectFrom('commerce.order').selectAll().where('id', '=', id).executeTakeFirst();
  if (o === undefined) return undefined;
  const items = await ex
    .selectFrom('commerce.order_item')
    .selectAll()
    .where('order_id', '=', id)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  // an order with no item yet (a SWAP_DELTA order is built in steps) has no refund leg to read; `IN ()` would not be valid SQL anyway
  const legs =
    items.length === 0
      ? []
      : await ex
          .selectFrom('commerce.settlement_obligation')
          .select(['order_item_id', 'kind', 'status', 'ops_resolution'])
          .where(
            'order_item_id',
            'in',
            items.map((i) => i.id),
          )
          .where('kind', 'in', [...REFUND_KINDS])
          .execute();
  const byItem = new Map<string, RefundLegFacts[]>();
  for (const l of legs) {
    if (l.order_item_id === null) continue;
    byItem.set(l.order_item_id, [
      ...(byItem.get(l.order_item_id) ?? []),
      { kind: l.kind, status: l.status, opsResolution: l.ops_resolution },
    ]);
  }
  return toOrderView(o, items, byItem, await loadOrderCampaign(ex, o));
}
