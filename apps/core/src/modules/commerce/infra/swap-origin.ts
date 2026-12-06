import type { CartItem, PricingCatalog, PricingTier } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import { SWAPPABLE_STATUSES, lockApplicationIn, type ApplicationRow } from '../../apps/index.js';
import { catalogKey, type CatalogEntry } from '../domain/cart-pricing.js';
import { checkCartItem, isPricingTier } from '../domain/rules.js';
import { planSwap, swapTier1Pct, type PaymentLeg, type SwapPlan } from '../domain/swap.js';
import { parseLegs } from '../domain/swap-legs.js';
import { loadCatalogEntries, loadEligibility, loadPrices } from './commerce-reads.js';
import { lineageDisputedIn, lineageRefsOf, type LineageRefs } from './lineage.js';
import { lockItem } from './locks.js';
import { inputsFromJson } from './order-views.js';

type OrderRow = Selectable<DB['commerce.order']>;
type ItemRow = Selectable<DB['commerce.order_item']>;

/** Applications that no longer hold a seat: a target programme already held in one of the others is a duplicate. */
const CLOSED_APPLICATION_STATUSES = ['SWAPPED_CLOSED', 'CANCELLED_INELIGIBLE', 'EXPIRED_MISSED_DEADLINE'];
const SWAPPABLE_ORDER_STATUSES = ['PAID', 'PARTIALLY_REFUNDED'];

export type SwapRefusal =
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'SWAP_LOCKED' }
  | { readonly kind: 'STATE_CONFLICT'; readonly detail: string }
  | { readonly kind: 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER' };

/** Everything about the application being swapped that the preconditions and the price are derived from. */
export interface SwapSubject {
  readonly app: ApplicationRow;
  readonly item: ItemRow;
  readonly order: OrderRow;
  readonly legs: readonly PaymentLeg[];
  readonly lineage: LineageRefs;
}

/** The ids a caller must lock (L1 buyer, L2 scope) BEFORE it reads the subject under locks: from unlocked reads only. */
export interface SwapSeed {
  readonly orderIds: readonly string[];
}

export async function readSwapSeed(
  ex: Kysely<DB>,
  applicantId: string,
  applicationId: string,
): Promise<SwapSeed | undefined> {
  const a = await ex
    .selectFrom('apps.application as a')
    .innerJoin('commerce.order_item as i', 'i.id', 'a.order_item_id')
    .innerJoin('commerce.order as o', 'o.id', 'i.order_id')
    .select(['i.order_id', 'i.source_payment_legs_json'])
    .where('a.id', '=', applicationId)
    .where('a.applicant_id', '=', applicantId)
    .executeTakeFirst();
  if (a === undefined) return undefined;
  const legs = parseLegs(a.source_payment_legs_json) ?? [];
  return { orderIds: [...new Set([a.order_id, ...legs.map((l) => l.orderId)])].sort() };
}

/**
 * Loads the swap subject. With `lock` the application (L4) and the item (L5) are locked in that order; without it the
 * reads are plain (the quote path). `NOT_FOUND` for a foreign or unknown application.
 */
export async function loadSwapSubjectIn(
  ex: Kysely<DB>,
  applicantId: string,
  applicationId: string,
  lock: boolean,
): Promise<SwapSubject | SwapRefusal> {
  // L4 then L5 through the named lock primitives (so a removal control can swap each one for its non-locking twin)
  const app = lock
    ? await lockApplicationIn(ex as Transaction<DB>, applicationId, applicantId)
    : await readApplication(ex, applicationId, applicantId);
  if (app === undefined) return { kind: 'NOT_FOUND' };
  const item = lock
    ? await lockItem(ex as Transaction<DB>, app.orderItemId)
    : await ex
        .selectFrom('commerce.order_item')
        .selectAll()
        .where('id', '=', app.orderItemId)
        .executeTakeFirst();
  if (item === undefined) return { kind: 'NOT_FOUND' };
  const order = await ex
    .selectFrom('commerce.order')
    .selectAll()
    .where('id', '=', item.order_id)
    .executeTakeFirst();
  if (order === undefined || order.applicant_id !== applicantId) return { kind: 'NOT_FOUND' };
  const legs = parseLegs(item.source_payment_legs_json);
  if (legs === undefined)
    return { kind: 'STATE_CONFLICT', detail: 'the payment lineage of the item is unreadable' };
  const lineage = lineageRefsOf(item, order.provider_payment_intent_id);
  if (lineage === undefined)
    return { kind: 'STATE_CONFLICT', detail: 'the payment lineage of the item is unreadable' };
  return {
    app,
    item,
    order,
    legs,
    lineage,
  };
}

async function readApplication(
  ex: Kysely<DB>,
  applicationId: string,
  applicantId: string,
): Promise<ApplicationRow | undefined> {
  const a = await ex
    .selectFrom('apps.application')
    .selectAll()
    .where('id', '=', applicationId)
    .where('applicant_id', '=', applicantId)
    .executeTakeFirst();
  return a === undefined
    ? undefined
    : {
        id: a.id,
        applicantId: a.applicant_id,
        orderId: a.order_id,
        orderItemId: a.order_item_id,
        programId: a.program_id,
        admissionSeason: a.admission_season,
        status: a.status,
        swapLockedAt: a.swap_locked_at,
      };
}

export const isRefusal = (x: SwapSubject | SwapRefusal): x is SwapRefusal => 'kind' in x;

/**
 * The refusals that do not depend on the replacement programme, in the order T-SWAP and the SWAP_DELTA order creation
 * share (ENG-T5 section 3.2, R-14): swap lock (read after L4: M2), item state, `lineageDisputed`, order state.
 * Everything is `SWAP_LOCKED` for a dispute (the lock lifts only through the T7 Ops unlock).
 */
export async function swapRefusalIn(ex: Kysely<DB>, s: SwapSubject): Promise<SwapRefusal | undefined> {
  if (!SWAPPABLE_STATUSES.some((st) => st === s.app.status) || s.app.swapLockedAt !== null)
    return { kind: 'SWAP_LOCKED' };
  if (s.item.item_status !== 'ACTIVE') return { kind: 'SWAP_LOCKED' };
  if (await lineageDisputedIn(ex, s.lineage)) return { kind: 'SWAP_LOCKED' };
  if (!SWAPPABLE_ORDER_STATUSES.includes(s.order.status))
    return { kind: 'STATE_CONFLICT', detail: 'the order is not paid' };
  // I9/I10: a PAID item always has legs[0]; an empty lineage would be written onward as the lost origin marker
  if (s.legs.length === 0)
    return { kind: 'STATE_CONFLICT', detail: 'the payment lineage of the item is missing' };
  // studio guard (not in the spec): a partly refunded item has no defined swap price
  if (BigInt(s.item.refunded_eur_cents) > 0n)
    return { kind: 'STATE_CONFLICT', detail: 'the application was partly refunded' };
  return undefined;
}

export interface SwapPricing {
  readonly entry: CatalogEntry;
  readonly newTier: PricingTier;
  readonly plan: SwapPlan;
  /** `P`: the new tier's list price in the ORIGIN order's catalogue. */
  readonly listPrice: bigint;
  readonly originCatalog: PricingCatalog;
  readonly matchedProfileVersion: number;
}

/**
 * The replacement programme and the price of the swap (ENG-T5 section 3.2 frozen-origin pricing): matched for the
 * applicant's CURRENT profile, sellable (active, not quarantined, 72 h before the window closes), priced in the
 * ORIGIN order's catalogue with the Tier-1 percentage frozen with that order.
 */
export async function priceSwapIn(
  ex: Kysely<DB>,
  s: SwapSubject,
  applicantId: string,
  target: CartItem,
  nowUtc: Date,
): Promise<SwapPricing | SwapRefusal> {
  if (target.program_id === s.app.programId && target.admission_season === s.app.admissionSeason)
    return { kind: 'STATE_CONFLICT', detail: 'the application already targets this programme' };
  const held = await ex
    .selectFrom('apps.application')
    .select('id')
    .where('applicant_id', '=', applicantId)
    .where('program_id', '=', target.program_id)
    .where('admission_season', '=', target.admission_season)
    .where('status', 'not in', CLOSED_APPLICATION_STATUSES)
    .limit(1)
    .executeTakeFirst();
  if (held !== undefined)
    return { kind: 'STATE_CONFLICT', detail: 'an application for this programme already exists' };
  // Q9: the replacement must be matched for the applicant's CURRENT profile and still sellable
  const key = catalogKey(target.program_id, target.admission_season);
  const eligibility = await loadEligibility(ex, applicantId, [target]);
  const entry = (await loadCatalogEntries(ex, [target])).get(key);
  if (eligibility.profileVersion === null || !eligibility.matched.has(key) || entry === undefined)
    return { kind: 'OUT_OF_CATALOG' };
  const verdict = checkCartItem(entry, nowUtc);
  if (verdict !== 'OK') return { kind: verdict };
  if (!isPricingTier(entry.pricingTier)) return { kind: 'OUT_OF_CATALOG' };
  const newTier: PricingTier = entry.pricingTier;

  // F4: the price is frozen with the ORIGIN order (legs[0].order_id), never re-derived from today's state
  const originId = s.legs[0]?.orderId ?? s.order.id;
  const origin =
    originId === s.order.id
      ? s.order
      : await ex
          .selectFrom('commerce.order')
          .selectAll()
          .where('id', '=', originId)
          .executeTakeFirstOrThrow();
  const originCatalog = origin.catalog_used as PricingCatalog;
  const prices = await loadPrices(ex, originCatalog);
  const plan = planSwap({
    origin: {
      tier: s.item.pricing_tier_code as PricingTier,
      unitPrice: BigInt(s.item.unit_price_eur_cents),
      discount: BigInt(s.item.discount_eur_cents),
      effectiveCash: BigInt(s.item.effective_cash_eur_cents),
      entitled: BigInt(s.item.entitled_value_eur_cents),
      promoBacked: BigInt(s.item.promo_credit_backed_eur_cents),
      legs: s.legs,
    },
    newTier,
    prices,
    tier1Pct: swapTier1Pct(
      origin.founding_beta_applied,
      inputsFromJson(origin.priced_inputs_json).items.length,
    ),
  });
  return {
    entry,
    newTier,
    plan,
    listPrice: prices[newTier],
    originCatalog,
    matchedProfileVersion: eligibility.profileVersion,
  };
}

/**
 * A free swap (equal tier / downgrade / waived delta) creates its replacement application on the ORIGIN order, whose
 * `priced_inputs_json` may predate `matched_profile_version` (TECH_CONSULT-12 MEDIUM-3). WF-02 compares the application's frozen
 * snapshot with that version, so a missing one would make its drift gate vacuous: stamp the version the swap was matched at.
 * Only a MISSING version is written: an order priced at a version keeps it (history is never rewritten).
 */
export async function stampMatchedProfileVersionIn(
  trx: Transaction<DB>,
  orderId: string,
  version: number,
): Promise<void> {
  await sql`UPDATE commerce."order"
               SET priced_inputs_json = priced_inputs_json || jsonb_build_object('matched_profile_version', ${version}::int)
             WHERE id = ${orderId}::uuid AND NOT (priced_inputs_json ? 'matched_profile_version')`.execute(
    trx,
  );
}

export const isPricing = (x: SwapPricing | SwapRefusal): x is SwapPricing => 'plan' in x;
