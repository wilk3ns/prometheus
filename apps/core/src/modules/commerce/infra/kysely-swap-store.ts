import type { CartItem, PricingTier } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { Transaction } from 'kysely';
import {
  cancelTimersIn,
  insertApplicationsIn,
  lockApplicationIn,
  closeApplicationForSwapIn,
  SWAPPABLE_STATUSES,
} from '../../apps/index.js';
import type { SwapOutcome, SwapStore } from '../app/ports.js';
import { catalogKey } from '../domain/cart-pricing.js';
import { checkCartItem, isPricingTier } from '../domain/rules.js';
import { planSwap, swapTier1Pct, type PaymentLeg, type SwapItemMoney } from '../domain/swap.js';
import type { CommerceRunner } from './commerce-runner.js';
import { loadCatalogEntries, loadEligibility, loadPrices } from './commerce-reads.js';
import { creditEarnIn, scheduleCreditExpiryIn } from './credit-ledger.js';
import { lineageSwapLockedIn } from './dispute-credits.js';
import { closeItemForSwapIn } from './swap-guards.js';
import { lockApplicant, lockItem, lockOrder } from './locks.js';
import { inputsFromJson } from './order-views.js';

type Trx = Transaction<DB>;

/** Applications that no longer hold a seat: a target programme already held in one of the others is a duplicate. */
const CLOSED_APPLICATION_STATUSES = ['SWAPPED_CLOSED', 'CANCELLED_INELIGIBLE', 'EXPIRED_MISSED_DEADLINE'];
const SWAPPABLE_ORDER_STATUSES = ['PAID', 'PARTIALLY_REFUNDED'];

function parseLegs(json: unknown): PaymentLeg[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((x: unknown) => {
    if (typeof x !== 'object' || x === null) return [];
    const r = x as Record<string, unknown>;
    if (typeof r['order_id'] !== 'string') return [];
    return [
      {
        orderId: r['order_id'],
        paymentIntentId: typeof r['payment_intent_id'] === 'string' ? r['payment_intent_id'] : null,
        cardCents: BigInt(typeof r['card_cents'] === 'number' ? Math.trunc(r['card_cents']) : 0),
      },
    ];
  });
}

const legsJson = (legs: readonly PaymentLeg[]): string =>
  JSON.stringify(
    legs.map((l) => ({
      order_id: l.orderId,
      payment_intent_id: l.paymentIntentId,
      card_cents: Number(l.cardCents),
    })),
  );

/** The CAS of a swap close found the row already moved by a competing swap: the unit of work rolls back. */
class SwapLostError extends Error {
  override readonly name = 'SwapLostError';
}

/**
 * `T-SWAP` (ENG-T4 §4.2): equal-tier (`F4`, EUR 0) and downgrade (`F3`) swaps. One `commerceTx` (`runner.http`: L0,
 * L1 applicant, L2 order, L4 application, L5 item, then the L8 ledger writes), no vendor I/O. Every refusal returns
 * BEFORE the first write, so a refused swap changes nothing. The pricing is the pure `planSwap` over the frozen origin.
 */
export class KyselySwapStore implements SwapStore {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
  ) {}

  async swap(applicantId: string, applicationId: string, target: CartItem): Promise<SwapOutcome> {
    try {
      return await this.runner.http(applicantId, (trx) =>
        this.swapIn(trx, applicantId, applicationId, target),
      );
    } catch (error) {
      if (error instanceof SwapLostError) return { kind: 'SWAP_LOCKED' };
      throw error;
    }
  }

  private async swapIn(
    trx: Trx,
    applicantId: string,
    applicationId: string,
    target: CartItem,
  ): Promise<SwapOutcome> {
    const owned = await trx
      .selectFrom('apps.application')
      .select('order_id')
      .where('id', '=', applicationId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (owned === undefined) return { kind: 'NOT_FOUND' };
    if (!(await lockApplicant(trx, applicantId))) return { kind: 'NOT_FOUND' };
    const applicant = await trx
      .selectFrom('identity.applicant')
      .select('deletion_requested_at')
      .where('id', '=', applicantId)
      .executeTakeFirst();
    if (applicant === undefined || applicant.deletion_requested_at !== null)
      return { kind: 'STATE_CONFLICT', detail: 'the account is being deleted' };

    // L2, then every other read happens under it (READ COMMITTED sees the latest commit)
    if ((await lockOrder(trx, owned.order_id)) === undefined) return { kind: 'NOT_FOUND' };
    const order = await trx
      .selectFrom('commerce.order')
      .select([
        'id',
        'applicant_id',
        'status',
        'season_code',
        'catalog_used',
        'founding_beta_applied',
        'priced_inputs_json',
        'provider_payment_intent_id',
      ])
      .where('id', '=', owned.order_id)
      .executeTakeFirstOrThrow();
    if (order.applicant_id !== applicantId) return { kind: 'NOT_FOUND' };

    // L4
    const app = await lockApplicationIn(trx, applicationId, applicantId);
    if (app === undefined) return { kind: 'NOT_FOUND' };
    if (!SWAPPABLE_STATUSES.some((s) => s === app.status) || app.swapLockedAt !== null)
      return { kind: 'SWAP_LOCKED' };
    // L5
    const old = await lockItem(trx, app.orderItemId);
    if (old === undefined) return { kind: 'NOT_FOUND' };
    if (old.item_status !== 'ACTIVE') return { kind: 'SWAP_LOCKED' };

    // R-14: every dispute-related refusal is SWAP_LOCKED (order DISPUTED, an open / warning_* / won dispute anywhere on
    // the lineage: the item's order and every payment leg's order or PaymentIntent)
    const legs = parseLegs(old.source_payment_legs_json);
    if (
      order.status === 'DISPUTED' ||
      (await lineageSwapLockedIn(trx, {
        orderIds: [order.id, ...legs.map((l) => l.orderId)],
        paymentIntentIds: [
          ...(order.provider_payment_intent_id === null ? [] : [order.provider_payment_intent_id]),
          ...legs.flatMap((l) => (l.paymentIntentId === null ? [] : [l.paymentIntentId])),
        ],
      }))
    )
      return { kind: 'SWAP_LOCKED' };
    if (!SWAPPABLE_ORDER_STATUSES.includes(order.status))
      return { kind: 'STATE_CONFLICT', detail: 'the order is not paid' };
    // studio guard (not in the spec): a partly refunded item has no defined swap price until the T5 refund flows
    if (BigInt(old.refunded_eur_cents) > 0n)
      return { kind: 'STATE_CONFLICT', detail: 'the application was partly refunded' };
    if (target.program_id === app.programId && target.admission_season === app.admissionSeason)
      return { kind: 'STATE_CONFLICT', detail: 'the application already targets this programme' };
    const held = await trx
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
    const eligibility = await loadEligibility(trx, applicantId, [target]);
    const entry = (await loadCatalogEntries(trx, [target])).get(key);
    if (eligibility.profileVersion === null || !eligibility.matched.has(key) || entry === undefined)
      return { kind: 'OUT_OF_CATALOG' };
    const verdict = checkCartItem(entry, this.clock.now());
    if (verdict !== 'OK') return { kind: verdict };
    if (!isPricingTier(entry.pricingTier)) return { kind: 'OUT_OF_CATALOG' };
    const newTier: PricingTier = entry.pricingTier;

    // F4: the price is frozen with the ORIGIN order (legs[0].order_id), never re-derived from today's state
    const originId = legs[0]?.orderId ?? order.id;
    const origin =
      originId === order.id
        ? order
        : await trx
            .selectFrom('commerce.order')
            .select([
              'id',
              'applicant_id',
              'status',
              'season_code',
              'catalog_used',
              'founding_beta_applied',
              'priced_inputs_json',
              'provider_payment_intent_id',
            ])
            .where('id', '=', originId)
            .executeTakeFirstOrThrow();
    const prices = await loadPrices(trx, origin.catalog_used as 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE');
    const plan = planSwap({
      origin: {
        tier: old.pricing_tier_code as PricingTier,
        unitPrice: BigInt(old.unit_price_eur_cents),
        discount: BigInt(old.discount_eur_cents),
        effectiveCash: BigInt(old.effective_cash_eur_cents),
        entitled: BigInt(old.entitled_value_eur_cents),
        promoBacked: BigInt(old.promo_credit_backed_eur_cents),
        legs,
      },
      newTier,
      prices,
      tier1Pct: swapTier1Pct(
        origin.founding_beta_applied,
        inputsFromJson(origin.priced_inputs_json).items.length,
      ),
    });
    if (plan.kind === 'UPGRADE_DEFERRED') return { kind: 'UPGRADE_DEFERRED' };

    const newItemId = await this.insertItemIn(trx, order.id, entry, plan.item);
    // the CAS owners of "one swap per application": each close moves exactly the row it read (a second swap that lost
    // every lock finds 0 rows, rolls back and answers SWAP_LOCKED)
    if (!(await closeItemForSwapIn(trx, old.id)) || !(await closeApplicationForSwapIn(trx, app.id)))
      throw new SwapLostError();
    await cancelTimersIn(trx, app.id);
    const [newApplicationId] = await insertApplicationsIn(trx, this.ids, [
      {
        applicantId,
        orderId: order.id,
        orderItemId: newItemId,
        programId: entry.programId,
        programSeasonSpecId: entry.programSeasonSpecId,
        admissionSeason: entry.admissionSeason,
      },
    ]);
    if (newApplicationId === undefined) throw new Error('swap: the replacement application was not created');
    if (plan.credit > 0n) {
      const rootId = await creditEarnIn(trx, this.ids, {
        applicantId,
        creditType: 'SWAP_CREDIT',
        initialStatus: 'AVAILABLE',
        amountCents: plan.credit,
        seasonCode: order.season_code,
        reasonCode: 'PRE_PREFILL_SWAP_CREDIT',
        orderId: order.id,
        orderItemId: old.id,
      });
      await scheduleCreditExpiryIn(trx, this.ids, rootId);
    }
    return {
      kind: 'SWAPPED',
      swapKind: plan.kind,
      closedApplicationId: app.id,
      applicationId: newApplicationId,
      orderItemId: newItemId,
      newPriceCents: plan.item.entitled,
      swapCreditCents: plan.credit,
    };
  }

  /** `L-2`: every money column is written explicitly (the entitled value is never left to a default). */
  private async insertItemIn(
    trx: Trx,
    orderId: string,
    entry: { programId: string; programSeasonSpecId: string; admissionSeason: string },
    m: SwapItemMoney,
  ): Promise<string> {
    const id = this.ids.next();
    await trx
      .insertInto('commerce.order_item')
      .values({
        id,
        order_id: orderId,
        program_id: entry.programId,
        program_season_spec_id: entry.programSeasonSpecId,
        admission_season: entry.admissionSeason,
        pricing_tier_code: m.tier,
        unit_price_eur_cents: m.unitPrice.toString(),
        discount_eur_cents: m.discount.toString(),
        effective_cash_eur_cents: m.effectiveCash.toString(),
        entitled_value_eur_cents: m.entitled.toString(),
        promo_credit_backed_eur_cents: m.promoBacked.toString(),
        source_payment_legs_json: legsJson(m.legs),
        refunded_eur_cents: '0',
        item_status: 'ACTIVE',
      })
      .execute();
    return id;
  }
}
