import { randomInt } from 'node:crypto';
import { ApiError, type Locale } from '@prometheus/contracts';
import {
  PG_FOREIGN_KEY_VIOLATION,
  PG_UNIQUE_VIOLATION,
  pgErrorCode,
  pgErrorConstraint,
  type Database,
  type DB,
} from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { cancelTimersIn, scheduleTimerIn } from '../../apps/index.js';
import { holdConflicts } from '../domain/purchase-holds.js';
import { insertHoldsIn, readHoldsIn } from './order-holds.js';
import { baselineReaderIn } from './material-baseline.js';
import { appendAttestationIn, appendVatEvidenceIn, type FieldDigester } from '../../compliance/index.js';
import {
  catalogKey,
  priceFromState,
  priceSwapDelta,
  type PricedCart,
  type PricingContext,
  type SwapFacts,
} from '../domain/cart-pricing.js';
import { pricedView } from '../domain/pricing.js';
import {
  OPEN_ORDER_STATUSES,
  PARENT_LINK_TTL_MS,
  PARENT_ORDER_CAP_MS,
  STUDENT_PAYMENT_WINDOW_MS,
  checkCartItem,
} from '../domain/rules.js';
import type {
  Buyer,
  CheckoutLogs,
  CommerceConfig,
  CreditHeadView,
  NewOrderOutcome,
  NewOrderRequest,
  OpenOrderScope,
  OrderStore,
  OrderView,
  PayCheckoutOutcome,
  PayLinkView,
  ProgramFacts,
  PricingOutcome,
  QuoteInputs,
  QuoteRow,
  ReferralLedgerView,
  RegenOutcome,
  OpenOrderState,
} from '../app/ports.js';
import type { CloseReason } from '@prometheus/contracts';
import { requestClose } from '../settlement/close-requests.js';
import { resolveOpenCartsIn } from './open-cart.js';
import { recordHoldSignalIn } from './campaign-holds.js';
import type { HoldOrigin } from '../domain/campaign-hold.js';
import type { CommerceRunner } from './commerce-runner.js';
import { lockCampaignIfApplicable } from './campaign-seats.js';
import { loadCatalogEntries, loadPricingState } from './commerce-reads.js';
import type { Executor } from './executor.js';
import { reserveAllocationsIn } from './credit-ledger.js';
import { lockScope } from './lock-scope.js';
import { applicantOfOrder, lockApplicant, lockOrder, lockPayLink } from './locks.js';
import type { ObligationWriter } from './obligation-store.js';
import { commitOnlyCreated, OrderRefused, type RefusedOrder } from './order-refusal.js';
import { paidPendingOf } from './paid-pending.js';
import { inputsFromJson, inputsToJson, loadOrder } from './order-views.js';
import {
  isPricing,
  isRefusal,
  loadSwapSubjectIn,
  priceSwapIn,
  readSwapSeed,
  swapRefusalIn,
} from './swap-origin.js';

/**
 * OrderStore over app_core. T-CREATE, T-ATTACH, T-REGEN and T-PAYCHECKOUT are single `commerceTx` units (READ COMMITTED
 * under the L0 mutex, via `runner.http`); T-CREATE re-reads every pricing input and re-runs the pure waterfall; credit
 * reservations go through the SECURITY DEFINER ledger functions; checkout logs are chained by the compliance
 * triggers in the SAME transaction (the REJECTED Non-EU evidence is the only log written in its own commit, by the
 * app layer). Lock order: L0 -> L1 applicant -> L2 order -> L3 link. Cross-module writes use the exported
 * `*In(trx, ...)` writers of `apps` and `compliance`.
 */
type Trx = Transaction<DB>;

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function orderRef(seasonCode: string): string {
  let tail = '';
  for (let i = 0; i < 10; i += 1) tail += REF_ALPHABET[randomInt(0, REF_ALPHABET.length)];
  return `PRM-${seasonCode.slice(0, 4)}-${tail}`;
}

/** The refusals only the buyer's own row can give, read under L1. */
type BuyerRefusal = Extract<RefusedOrder, { kind: 'APPLICANT_GONE' | 'MINOR_NOTICE_PENDING' }>;

/** `commerce.quote.applicant_id -> identity.applicant(id)` (default name Postgres gives the inline FK). */
const QUOTE_APPLICANT_FK = 'quote_applicant_id_fkey';

export class KyselyOrderStore implements OrderStore {
  constructor(
    private readonly db: Database,
    private readonly runner: CommerceRunner,
    private readonly writer: ObligationWriter,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
    private readonly config: CommerceConfig,
    private readonly digester: FieldDigester,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  private context(buyer: Buyer): PricingContext {
    return {
      applicantId: buyer.applicantId,
      isAddOn: buyer.status === 'ACTIVE_APPLICANT',
      residenceCountry: buyer.residenceCountry ?? '',
      nowUtc: this.clock.now(),
      catalog: this.config.catalog,
      azVatRegime: this.config.azVatRegime,
      campaignsEnabled: this.config.campaignsEnabled,
      vatTin: this.config.vatTin,
    };
  }

  private async priceIn(
    ex: Executor,
    buyer: Buyer,
    inputs: QuoteInputs,
    reservedFor: readonly string[],
    origin: HoldOrigin,
  ): Promise<PricingOutcome> {
    if (inputs.kind === 'SWAP_DELTA') return this.priceSwapDeltaIn(ex, buyer, inputs, reservedFor);
    const state = await loadPricingState(ex, {
      items: inputs.items,
      catalog: this.config.catalog,
      promoCode: inputs.promoCode,
      applicantId: buyer.applicantId,
      reservedFor,
      seat: { origin, excludeOrderIds: reservedFor },
    });
    return priceFromState(inputs.items, inputs.promoCode, state, this.context(buyer));
  }

  /**
   * ENG-T5 section 3.2: the paid upgrade of one application. The delta is derived from the frozen origin (`planSwap`) and
   * the swap's own refusals apply; credits (H10) are the buyer's usable heads, minus those reserved by `reservedFor`.
   */
  private async priceSwapDeltaIn(
    ex: Executor,
    buyer: Buyer,
    inputs: QuoteInputs,
    reservedFor: readonly string[],
  ): Promise<PricingOutcome> {
    const target = inputs.items[0];
    if (inputs.items.length !== 1 || target === undefined || inputs.swap === undefined)
      return { ok: false, failure: { kind: 'EMPTY_CART' } };
    const refuse = (
      code: 'NOT_FOUND' | 'SWAP_LOCKED' | 'STATE_CONFLICT' | 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER',
      detail?: string,
    ): PricingOutcome => ({
      ok: false,
      failure: { kind: 'SWAP_REFUSED', code, ...(detail === undefined ? {} : { detail }) },
    });
    const subject = await loadSwapSubjectIn(ex, buyer.applicantId, inputs.swap.applicationId, false);
    if (isRefusal(subject)) return refuse(subject.kind, 'detail' in subject ? subject.detail : undefined);
    const refused = await swapRefusalIn(ex, subject);
    if (refused !== undefined) return refuse(refused.kind, 'detail' in refused ? refused.detail : undefined);
    const priced = await priceSwapIn(ex, subject, buyer.applicantId, target, this.clock.now(), reservedFor);
    if (!isPricing(priced)) return refuse(priced.kind, 'detail' in priced ? priced.detail : undefined);
    if (priced.plan.kind !== 'UPGRADE_PAID') return refuse('STATE_CONFLICT', 'not a paid upgrade');
    const facts: SwapFacts = {
      applicationId: subject.app.id,
      oldItemId: subject.item.id,
      oldEntitledCents: BigInt(subject.item.entitled_value_eur_cents),
      newPriceCents: priced.plan.newPrice,
      deltaCents: priced.plan.delta,
    };
    const state = await loadPricingState(ex, {
      items: [target],
      catalog: this.config.catalog,
      promoCode: null,
      applicantId: buyer.applicantId,
      reservedFor,
      seat: null,
    });
    return priceSwapDelta({
      item: target,
      facts,
      listPriceCents: priced.listPrice,
      state,
      ctx: this.context(buyer),
    });
  }

  readBuyer(applicantId: string): Promise<Buyer | undefined> {
    return this.readBuyerIn(this.db, applicantId);
  }

  price(
    buyer: Buyer,
    inputs: QuoteInputs,
    reservedFor: readonly string[],
    origin: HoldOrigin,
  ): Promise<PricingOutcome> {
    return this.priceIn(this.db, buyer, inputs, reservedFor, origin);
  }

  async insertQuote(quote: QuoteRow, cart: PricedCart): Promise<void> {
    try {
      await this.db
        .insertInto('commerce.quote')
        .values({
          id: quote.id,
          applicant_id: quote.applicantId,
          inputs_json: inputsToJson(quote.inputs),
          result_json: JSON.stringify(pricedView(cart.priced)),
          priced_sha256: quote.pricedSha256,
          expires_at: quote.expiresAt,
        })
        .execute();
    } catch (error) {
      // the account was erased between the session check and this insert (D3b won the race): not a server fault
      if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION && pgErrorConstraint(error) === QUOTE_APPLICANT_FK)
        throw new ApiError('UNAUTHENTICATED');
      throw error;
    }
    // M-k: a customer who goes on shopping has withdrawn the erasure request: the sticky DSR clock stops
    await sql`UPDATE identity.applicant SET first_deletion_requested_at = NULL
               WHERE id = ${quote.applicantId}::uuid AND first_deletion_requested_at IS NOT NULL`.execute(
      this.db,
    );
  }

  async findQuote(quoteId: string, applicantId: string): Promise<QuoteRow | undefined> {
    const r = await this.db
      .selectFrom('commerce.quote')
      .select(['id', 'applicant_id', 'inputs_json', 'priced_sha256', 'expires_at'])
      .where('id', '=', quoteId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined
      ? undefined
      : {
          id: r.id,
          applicantId: r.applicant_id,
          inputs: inputsFromJson(r.inputs_json),
          pricedSha256: r.priced_sha256,
          expiresAt: r.expires_at,
        };
  }

  private async writeLogsIn(trx: Trx, orderId: string, logs: CheckoutLogs): Promise<void> {
    const now = this.clock.now();
    await appendAttestationIn(trx, this.digester, {
      id: this.ids.next(),
      orderId,
      kind: 'ATTESTATION',
      items: logs.attestations.map((a) => ({ copy_key: a.copy_key, copy_sha256: a.copy_sha256 })),
      locale: logs.locale,
      signedAtUtc: now,
      clientIp: logs.clientIp,
      userAgent: logs.userAgent,
      cardholderEmail: null,
      guardianName: logs.guardian?.name ?? null,
      guardianEmail: logs.guardian?.email ?? null,
      vos55EmailDeliveredAt: null,
    });
    await appendVatEvidenceIn(trx, this.digester, {
      id: this.ids.next(),
      orderId,
      attemptId: this.ids.next(),
      ipCountry: logs.ipCountry,
      cardBinCountry: logs.cardBinCountry,
      declaredResidency: logs.declaredResidency,
      vpnDetected: logs.vpnDetected,
      asn: logs.asn,
      fxRateSource: 'ECB',
      fxRate: '1.8800',
      outcome: 'ACCEPTED',
      clientIp: logs.clientIp,
      createdAt: now,
    });
  }

  private async insertItemsIn(trx: Trx, orderId: string, buyerId: string, cart: PricedCart): Promise<void> {
    const baselineColumnsOf = await baselineReaderIn(trx, buyerId);
    for (const [i, line] of cart.priced.lines.entries()) {
      const facts = cart.lines[i];
      if (facts === undefined) throw new Error('priced line without catalog facts');
      await trx
        .insertInto('commerce.order_item')
        .values({
          id: this.ids.next(),
          order_id: orderId,
          program_id: line.programId,
          program_season_spec_id: facts.programSeasonSpecId,
          admission_season: line.admissionSeason,
          pricing_tier_code: line.tier,
          unit_price_eur_cents: line.unitPrice.toString(),
          discount_eur_cents: (line.tier1Discount + line.promoDiscount).toString(),
          effective_cash_eur_cents: line.effectiveCash.toString(),
          // L-2: the entitled value is what the item is worth to the customer, whatever backs it (cash or credit)
          entitled_value_eur_cents: line.effectiveCash.toString(),
          // ruling 1: what the buyer was shown, frozen with the item (all four columns or none)
          ...baselineColumnsOf(facts),
        })
        .execute();
    }
  }

  private totalsColumns(cart: PricedCart) {
    const t = cart.priced.totals;
    return {
      catalog_used: cart.priced.catalog,
      // the terms the order was priced under, frozen (ADR-S-T7-23b R2): both columns or neither (chk_order_campaign_pair)
      campaign_id: cart.priced.campaign?.id ?? null,
      campaign_pct: cart.priced.campaign?.pct ?? null,
      promo_code: cart.priced.promoCode,
      priced_sha256: cart.pricedSha256,
      tax_jurisdiction: cart.priced.taxJurisdiction,
      az_vat_regime: cart.priced.azVatRegime,
      list_subtotal_eur_cents: t.listSubtotal.toString(),
      tier1_discount_eur_cents: t.tier1Discount.toString(),
      promo_discount_eur_cents: t.promoDiscount.toString(),
      swap_credit_used_eur_cents: t.swapCreditUsed.toString(),
      promo_credit_used_eur_cents: t.promoCreditUsed.toString(),
      gross_eur_cents: t.gross.toString(),
      vat_eur_cents: t.vat.toString(),
      net_eur_cents: t.net.toString(),
    };
  }

  /** The buyer and the promo owner are locked (L1) in id order, so two checkouts can never deadlock on each other. */
  private async lockBuyerIn(
    trx: Trx,
    buyerId: string,
    promoOwnerId: string | null,
  ): Promise<BuyerRefusal | undefined> {
    const ids = [...new Set([buyerId, ...(promoOwnerId === null ? [] : [promoOwnerId])])].sort();
    for (const id of ids) {
      if (!(await lockApplicant(trx, id)) && id === buyerId) return { kind: 'APPLICANT_GONE' };
    }
    return this.buyerRefusalIn(trx, buyerId);
  }

  createOrder(request: NewOrderRequest): Promise<NewOrderOutcome> {
    return this.runner
      .http(request.buyer.applicantId, async (trx) =>
        commitOnlyCreated(await this.createOrderIn(trx, request)),
      )
      .catch((error: unknown): NewOrderOutcome => {
        if (error instanceof OrderRefused) return error.outcome;
        throw error;
      });
  }

  private async createOrderIn(trx: Trx, request: NewOrderRequest): Promise<NewOrderOutcome> {
    const quoteLive = await sql<{ live: boolean }>`
        SELECT expires_at > now() AS live FROM commerce.quote WHERE id = ${request.quote.id}::uuid`.execute(
      trx,
    );
    if (quoteLive.rows[0]?.live !== true) return { kind: 'QUOTE_EXPIRED' };
    const inputs = request.quote.inputs;
    const swapApplicationId = inputs.kind === 'SWAP_DELTA' ? inputs.swap?.applicationId : undefined;
    let lockedCampaignId: string | null = null;
    let closedOrderIds: readonly string[] = [];
    if (inputs.kind === 'SWAP_DELTA') {
      // ENG-T5 3.2: L0 -> L1 (buyer + referrers) -> L2 (every lineage order) -> L4 -> L5, then the price
      const seed =
        swapApplicationId === undefined
          ? undefined
          : await readSwapSeed(trx, request.buyer.applicantId, swapApplicationId);
      if (seed === undefined || swapApplicationId === undefined)
        return { kind: 'PRICING_FAILED', failure: { kind: 'SWAP_REFUSED', code: 'NOT_FOUND' } };
      await lockScope(trx, seed.orderIds, [request.buyer.applicantId], (owners) =>
        this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
      );
      const refusedBuyer = await this.buyerRefusalIn(trx, request.buyer.applicantId);
      if (refusedBuyer !== undefined) return refusedBuyer;
      const subject = await loadSwapSubjectIn(trx, request.buyer.applicantId, swapApplicationId, true);
      if (isRefusal(subject))
        return {
          kind: 'PRICING_FAILED',
          failure: {
            kind: 'SWAP_REFUSED',
            code: subject.kind,
            ...('detail' in subject ? { detail: subject.detail } : {}),
          },
        };
      // M2: swap_locked_at is read only AFTER L4 (inside swapRefusalIn on the locked subject)
      const refused = await swapRefusalIn(trx, subject);
      if (refused !== undefined)
        return {
          kind: 'PRICING_FAILED',
          failure: {
            kind: 'SWAP_REFUSED',
            code: refused.kind,
            ...('detail' in refused ? { detail: refused.detail } : {}),
          },
        };
    } else {
      const promoCode = inputs.promoCode;
      const promoOwner =
        promoCode === null
          ? null
          : ((
              await trx
                .selectFrom('commerce.promo_code')
                .select('owner_applicant_id')
                .where('code', '=', promoCode)
                .executeTakeFirst()
            )?.owner_applicant_id ?? null);
      const refusedBuyer = await this.lockBuyerIn(trx, request.buyer.applicantId, promoOwner);
      if (refusedBuyer !== undefined) return refusedBuyer;
      const carts = await resolveOpenCartsIn(trx, this.writer, request.buyer.applicantId);
      if (carts.kind === 'CLOSING') return { kind: 'ORDER_CLOSING' };
      if (carts.kind === 'PAYING') return { kind: 'PAYMENT_PENDING' };
      closedOrderIds = carts.closedOrderIds;
      // ADR-S-T7-23b: the campaign's seat count is exact only under its lock, taken AFTER the buyer's (a leaf: no L1 / L2 follows) whenever the campaign applies to this order, whatever an unlocked read of its seats says (review M-1);
      // the pricing below reads the count again under it. A SWAP_DELTA order (the branch above) never takes it.
      lockedCampaignId = await lockCampaignIfApplicable(trx, {
        catalog: this.config.catalog,
        isAddOn: request.buyer.status === 'ACTIVE_APPLICANT',
        orderKind: 'CART',
        campaignsEnabled: this.config.campaignsEnabled,
      });
    }
    // ENG-T7 M-Q: re-check the holds under the buyer's lock (the service's pre-check ran outside it); the replaced open cart was closed above, in this transaction, which released its holds
    const held = holdConflicts(await readHoldsIn(trx, request.buyer.applicantId), inputs.items, new Set());
    if (held.length > 0) return { kind: 'PROGRAM_HELD', conflicts: held };
    await sql`UPDATE identity.applicant SET first_deletion_requested_at = NULL
                 WHERE id = ${request.buyer.applicantId}::uuid AND first_deletion_requested_at IS NOT NULL`.execute(
      trx,
    ); // M-k: a new order withdraws the erasure request (the sticky DSR clock stops)
    const now = this.clock.now();
    const priced = await this.priceIn(trx, request.buyer, inputs, [], request.origin);
    if (!priced.ok) return { kind: 'PRICING_FAILED', failure: priced.failure };
    // ENG-T8 ADR-S-T8-10 "locked = priced": a campaign's seats are counted only under its lock, so a price that took a campaign other than the locked one (one started or ended between the lock
    // and the price) is refused as a changed price. No campaign in the price needs no lock: sold out is not a change.
    const campaign = priced.cart.priced.campaign;
    if (
      priced.cart.pricedSha256 !== request.quote.pricedSha256 ||
      (campaign !== null && campaign.id !== lockedCampaignId)
    )
      return { kind: 'PRICE_CHANGED', cart: priced.cart };
    // ADR-S-T8-11 item 1, decided where the seat would be taken: nothing of this order is written yet
    if (campaign !== null && !request.humanVerified) return { kind: 'HUMAN_CHECK_REQUIRED' };
    const orderId = this.ids.next();
    const parent = request.mode === 'PARENT';
    const window = new Date(now.getTime() + (parent ? PARENT_LINK_TTL_MS : STUDENT_PAYMENT_WINDOW_MS));
    const swap = priced.cart.swap;
    const frozenInputs: QuoteInputs =
      swap === undefined
        ? inputs
        : {
            ...inputs,
            swap: {
              applicationId: swap.applicationId,
              oldItemId: swap.oldItemId,
              oldEntitledCents: swap.oldEntitledCents.toString(),
              newPriceCents: swap.newPriceCents.toString(),
              deltaCents: swap.deltaCents.toString(),
            },
          };
    const inserting = trx.insertInto('commerce.order').values({
      id: orderId,
      order_ref: orderRef(this.config.seasonCode),
      applicant_id: request.buyer.applicantId,
      quote_id: request.quote.id,
      price_set_id: priced.cart.priceSetId,
      season_code: this.config.seasonCode,
      priced_inputs_json: inputsToJson(frozenInputs, priced.cart.matchedProfileVersion),
      status: parent ? 'PENDING_PARENT' : 'PENDING_PAYMENT',
      paid_by_role: parent ? 'PARENT' : 'STUDENT',
      payer_email: parent ? null : request.buyer.personalEmail,
      requires_guardian: request.requiresGuardian,
      guardian_name: request.logs?.guardian?.name ?? null,
      guardian_email: request.logs?.guardian?.email ?? null,
      payment_window_expires_at: window,
      ...(swap === undefined
        ? {}
        : {
            order_kind: 'SWAP_DELTA' as const,
            swap_from_order_item_id: swap.oldItemId,
            swap_target_application_id: swap.applicationId,
          }),
      ...this.totalsColumns(priced.cart),
    });
    try {
      await inserting.execute();
    } catch (error) {
      // the backstop of H-6: whoever opened a CART order without passing the locked check above answers like any other race
      if (pgErrorCode(error) === PG_UNIQUE_VIOLATION && pgErrorConstraint(error) === 'uq_order_open_cart')
        throw new OrderRefused({ kind: 'ORDER_CLOSING' });
      throw error;
    }
    // a SWAP_DELTA order has no items: the new item and application are created when it is PAID (T-PAID rule 10)
    if (swap === undefined) await this.insertItemsIn(trx, orderId, request.buyer.applicantId, priced.cart);
    await insertHoldsIn(trx, orderId, request.buyer.applicantId, inputs.items);
    await reserveAllocationsIn(trx, this.ids, orderId, priced.cart.priced.allocations);
    if (campaign !== null) await recordHoldSignalIn(trx, orderId, campaign.id, request.origin);
    if (parent) {
      if (request.linkTokenSha256 === null) throw new Error('a parent order needs a link token hash');
      const linkId = this.ids.next();
      await trx
        .insertInto('commerce.parent_pay_link')
        .values({
          id: linkId,
          order_id: orderId,
          token_sha256: request.linkTokenSha256,
          expires_at: window,
        })
        .execute();
      await scheduleTimerIn(trx, this.ids, {
        kind: 'PARENT_LINK_EXPIRY',
        dedupeKey: `link-expiry:${linkId}`,
        targetId: linkId,
        runAt: window,
      });
    } else {
      await scheduleTimerIn(trx, this.ids, {
        kind: 'ORDER_PAYMENT_WINDOW',
        dedupeKey: `order-window:${orderId}:0`,
        targetId: orderId,
        runAt: window,
      });
      if (request.logs === null) throw new Error('a student order needs its checkout logs');
      await this.writeLogsIn(trx, orderId, request.logs);
    }
    const obligationId = await this.enqueueZeroPaidIn(trx, orderId, priced.cart.priced.totals.gross);
    const order = await loadOrder(trx, orderId);
    if (order === undefined) throw new Error('order vanished inside its own transaction');
    return { kind: 'CREATED', order, obligationId, closedOrderIds };
  }

  /** The buyer exists and is not mid-deletion (L1 is already held by the caller). */
  private async buyerRefusalIn(trx: Trx, buyerId: string): Promise<BuyerRefusal | undefined> {
    const buyer = await trx
      .selectFrom('identity.applicant')
      .select(['deletion_requested_at', 'minor_reack_required_at'])
      .where('id', '=', buyerId)
      .executeTakeFirst();
    if (buyer === undefined || buyer.deletion_requested_at !== null) return { kind: 'APPLICANT_GONE' };
    return buyer.minor_reack_required_at === null ? undefined : { kind: 'MINOR_NOTICE_PENDING' };
  }

  /** A 100%-credit order has no PaymentIntent: its `ORDER_PAID` obligation is written with the order itself. */
  private async enqueueZeroPaidIn(trx: Trx, orderId: string, gross: bigint): Promise<string | null> {
    if (gross !== 0n) return null;
    const r = await this.writer.enqueueIn(trx, {
      kind: 'ORDER_PAID',
      dedupeKey: `paid:zero:${orderId}`,
      orderId,
      reasonCode: 'ZERO_GROSS',
    });
    return r.id;
  }

  /** `closing(order)`: a still-open CLOSE_ORDER obligation exists for it. */
  private async closingIn(trx: Trx, orderId: string): Promise<boolean> {
    const r = await trx
      .selectFrom('commerce.settlement_obligation')
      .select('id')
      .where('kind', '=', 'CLOSE_ORDER')
      .where('order_id', '=', orderId)
      .where('status', 'in', ['PENDING', 'VENDOR_PENDING'])
      .limit(1)
      .executeTakeFirst();
    return r !== undefined;
  }

  async attachIntent(orderId: string, intentId: string, pricedSha256: string): Promise<boolean> {
    const applicantId = await this.db
      .selectFrom('commerce.order')
      .select('applicant_id')
      .where('id', '=', orderId)
      .executeTakeFirst();
    return this.runner.http(applicantId?.applicant_id ?? undefined, async (trx) => {
      if (applicantId?.applicant_id) await lockApplicant(trx, applicantId.applicant_id);
      await lockOrder(trx, orderId);
      const o = await trx
        .selectFrom('commerce.order as o')
        .leftJoin('identity.applicant as a', 'a.id', 'o.applicant_id')
        .select(['o.status', 'o.priced_sha256', 'o.provider_payment_intent_id', 'a.deletion_requested_at'])
        .where('o.id', '=', orderId)
        .executeTakeFirst();
      if (
        o === undefined ||
        !OPEN_ORDER_STATUSES.some((s) => s === o.status) ||
        // M-3: an intent minted for totals that a concurrent change replaced can never be attached
        o.priced_sha256 !== pricedSha256 ||
        (o.provider_payment_intent_id !== null && o.provider_payment_intent_id !== intentId) ||
        o.deletion_requested_at !== null ||
        (await this.closingIn(trx, orderId))
      )
        return false;
      const doomed = await trx
        .selectFrom('commerce.settlement_obligation')
        .select('id')
        .where('payment_intent_id', '=', intentId)
        .where('kind', 'in', ['CANCEL_INTENT', 'FULL_REFUND'])
        .limit(1)
        .executeTakeFirst();
      if (doomed !== undefined) return false;
      await trx
        .updateTable('commerce.order')
        .set({ provider_payment_intent_id: intentId })
        .where('id', '=', orderId)
        .execute();
      return true;
    });
  }

  requestClose(orderId: string, reason: CloseReason): Promise<string | undefined> {
    return this.runner.http(undefined, (trx) => requestClose(trx, this.writer, orderId, reason));
  }

  async intentAttemptNo(orderId: string): Promise<number> {
    const r = await this.db
      .selectFrom('commerce.settlement_obligation')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('order_id', '=', orderId)
      .where('kind', '=', 'CANCEL_INTENT')
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  enqueueCancelIntent(orderId: string, intentId: string): Promise<string> {
    return this.runner.reserved(async (trx) => {
      const r = await this.writer.enqueueIn(trx, {
        kind: 'CANCEL_INTENT',
        dedupeKey: `cancel:${intentId}`,
        orderId,
        paymentIntentId: intentId,
        reasonCode: 'ORPHAN_INTENT',
      });
      return r.id;
    });
  }

  findOrder(orderId: string): Promise<OrderView | undefined> {
    return loadOrder(this.db, orderId);
  }

  async findOrderByIntent(intentId: string): Promise<OrderView | undefined> {
    const r = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('provider_payment_intent_id', '=', intentId)
      .executeTakeFirst();
    return r === undefined ? undefined : loadOrder(this.db, r.id);
  }

  async openOrderIds(applicantId: string, scope?: OpenOrderScope): Promise<string[]> {
    const rows = await this.openOrdersQuery(applicantId, scope).select('id').execute();
    return rows.map((r) => r.id);
  }

  async openOrders(applicantId: string, scope: OpenOrderScope): Promise<OpenOrderState[]> {
    const rows = await this.openOrdersQuery(applicantId, scope)
      .select([
        'id',
        'provider_payment_intent_id',
        'processing_rearm_count',
        paidPendingOf(sql.ref('commerce.order.id')).as('paid_pending'),
      ])
      .execute();
    return rows.map((r) => ({
      id: r.id,
      hasIntent: r.provider_payment_intent_id !== null,
      paying: r.processing_rearm_count > 0 || r.paid_pending,
    }));
  }

  private openOrdersQuery(applicantId: string, scope: OpenOrderScope | undefined) {
    return this.db
      .selectFrom('commerce.order')
      .where('applicant_id', '=', applicantId)
      .where('status', 'in', [...OPEN_ORDER_STATUSES])
      .$call((q) =>
        scope === undefined
          ? q
          : scope.kind === 'CART'
            ? q.where('order_kind', '=', 'CART')
            : q
                .where('order_kind', '=', 'SWAP_DELTA')
                .where('swap_target_application_id', '=', scope.applicationId),
      );
  }

  async findLink(tokenSha256: string): Promise<PayLinkView | undefined> {
    return this.linkWhere('token_sha256', tokenSha256);
  }

  async programFacts(programIds: readonly string[]): Promise<ReadonlyMap<string, ProgramFacts>> {
    if (programIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom('wiki.program as p')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select(['p.id', 'p.name_en', 'p.official_program_url', 'u.name_en as university_name'])
      .where('p.id', 'in', [...programIds])
      .execute();
    return new Map(
      rows.map((r) => [
        r.id,
        { programName: r.name_en, universityName: r.university_name, sourceUrl: r.official_program_url },
      ]),
    );
  }

  async findLinkById(linkId: string): Promise<PayLinkView | undefined> {
    return this.linkWhere('id', linkId);
  }

  private async linkWhere(column: 'token_sha256' | 'id', value: string): Promise<PayLinkView | undefined> {
    const r = await this.db
      .selectFrom('commerce.parent_pay_link')
      .select(['id', 'order_id', 'status', 'expires_at'])
      .where(column, '=', value)
      .executeTakeFirst();
    return r === undefined
      ? undefined
      : {
          linkId: r.id,
          orderId: r.order_id,
          status: r.status as PayLinkView['status'],
          expiresAt: r.expires_at,
        };
  }

  regenerateLink(orderId: string, applicantId: string, tokenSha256: string): Promise<RegenOutcome> {
    return this.runner.http(applicantId, async (trx): Promise<RegenOutcome> => {
      const owner = await applicantOfOrder(trx, orderId);
      if (owner !== applicantId) return { kind: 'NOT_FOUND' };
      await lockApplicant(trx, applicantId);
      await lockOrder(trx, orderId);
      const order = await trx
        .selectFrom('commerce.order as o')
        .innerJoin('identity.applicant as a', 'a.id', 'o.applicant_id')
        .select(['o.status', 'a.deletion_requested_at'])
        .where('o.id', '=', orderId)
        .executeTakeFirst();
      if (order === undefined) return { kind: 'NOT_FOUND' };
      if (
        order.status !== 'PENDING_PARENT' ||
        order.deletion_requested_at !== null ||
        (await this.closingIn(trx, orderId))
      )
        return { kind: 'STATE_CONFLICT' };
      const revoked = await trx
        .selectFrom('commerce.parent_pay_link')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('order_id', '=', orderId)
        .where('status', '=', 'REVOKED')
        .executeTakeFirstOrThrow();
      if (Number(revoked.n) >= 3) return { kind: 'STATE_CONFLICT' };
      const cap = await sql<{ expires_at: Date; live: boolean }>`
        SELECT LEAST(now() + ${PARENT_LINK_TTL_MS} * interval '1 millisecond',
                     created_at + ${PARENT_ORDER_CAP_MS} * interval '1 millisecond') AS expires_at,
               created_at + ${PARENT_ORDER_CAP_MS} * interval '1 millisecond' > now() AS live
          FROM commerce."order" WHERE id = ${orderId}::uuid`.execute(trx);
      const row = cap.rows[0];
      if (row === undefined || !row.live) return { kind: 'STATE_CONFLICT' };
      const old = await trx
        .updateTable('commerce.parent_pay_link')
        .set({ status: 'REVOKED' })
        .where('order_id', '=', orderId)
        .where('status', '=', 'ACTIVE')
        .returning('id')
        .execute();
      for (const l of old) await cancelTimersIn(trx, l.id, ['PARENT_LINK_EXPIRY']);
      const linkId = this.ids.next();
      await trx
        .insertInto('commerce.parent_pay_link')
        .values({ id: linkId, order_id: orderId, token_sha256: tokenSha256, expires_at: row.expires_at })
        .execute();
      // M-6: the order window moves with the link, so the 48 h honour period is not cut short by the 24 h one
      await trx
        .updateTable('commerce.order')
        .set({ payment_window_expires_at: row.expires_at })
        .where('id', '=', orderId)
        .execute();
      await scheduleTimerIn(trx, this.ids, {
        kind: 'PARENT_LINK_EXPIRY',
        dedupeKey: `link-expiry:${linkId}`,
        targetId: linkId,
        runAt: row.expires_at,
      });
      return {
        kind: 'REGENERATED',
        link: { linkId, orderId, status: 'ACTIVE', expiresAt: row.expires_at },
      };
    });
  }

  payCheckout(
    linkId: string,
    confirmedSha256: string,
    logs: CheckoutLogs,
    requiresGuardian: boolean,
    payerEmail: string | null,
  ): Promise<PayCheckoutOutcome> {
    return this.runner.http(undefined, async (trx): Promise<PayCheckoutOutcome> => {
      const head = await trx
        .selectFrom('commerce.parent_pay_link')
        .select('order_id')
        .where('id', '=', linkId)
        .executeTakeFirst();
      if (head === undefined) return { kind: 'GONE' };
      const owner = await applicantOfOrder(trx, head.order_id);
      if (owner === undefined || owner === null) return { kind: 'GONE' };
      await lockApplicant(trx, owner);
      const locked = await lockOrder(trx, head.order_id);
      const link = await lockPayLink(trx, linkId);
      if (link === undefined || link.status !== 'ACTIVE' || !link.live) return { kind: 'GONE' };
      if (locked === undefined || locked.status !== 'PENDING_PARENT') return { kind: 'GONE' };
      const order = await loadOrder(trx, head.order_id);
      if (order === undefined) return { kind: 'GONE' };
      const deleting = await trx
        .selectFrom('identity.applicant')
        .select('deletion_requested_at')
        .where('id', '=', owner)
        .executeTakeFirst();
      if (deleting?.deletion_requested_at != null || (await this.closingIn(trx, order.id)))
        return { kind: 'STATE_CONFLICT' };
      // S-2b: the confirmed offer is honoured as frozen (price, catalog, credits): nothing is re-priced; only the
      // live catalog (ACTIVE wiki, > 72 h to the deadline) is re-checked
      const entries = await loadCatalogEntries(trx, order.inputs.items);
      for (const item of order.inputs.items) {
        const verdict = checkCartItem(
          entries.get(catalogKey(item.program_id, item.admission_season)),
          this.clock.now(),
        );
        if (verdict !== 'OK')
          return { kind: 'PRICING_FAILED', failure: { kind: verdict, programId: item.program_id } };
      }
      if (confirmedSha256 !== order.pricedSha256) return { kind: 'STATE_CONFLICT' };
      await this.writeLogsIn(trx, order.id, logs);
      await trx
        .updateTable('commerce.order')
        .set({
          requires_guardian: requiresGuardian,
          guardian_name: logs.guardian?.name ?? null,
          guardian_email: logs.guardian?.email ?? null,
          payer_email: sql`coalesce(${payerEmail}::text, ${logs.guardian?.email ?? null}::text, payer_email)`,
        })
        .where('id', '=', order.id)
        .execute();
      const obligationId = await this.enqueueZeroPaidIn(trx, order.id, order.gross);
      const ready = await loadOrder(trx, order.id);
      if (ready === undefined) throw new Error('order vanished');
      return { kind: 'READY', order: ready, obligationId };
    });
  }

  private async readBuyerIn(trx: Executor, applicantId: string): Promise<Buyer | undefined> {
    const r = await trx
      .selectFrom('identity.applicant')
      .select([
        'id',
        'status',
        'profile_completed_at',
        'residence_country',
        'dob',
        'full_name_latin',
        'personal_email',
        'preferred_language',
        'deletion_requested_at',
        'minor_reack_required_at',
      ])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined
      ? undefined
      : {
          applicantId: r.id,
          status: r.status,
          profileCompleted: r.profile_completed_at !== null,
          residenceCountry: r.residence_country,
          dob: r.dob,
          fullNameLatin: r.full_name_latin,
          personalEmail: r.personal_email,
          preferredLanguage: r.preferred_language as Locale,
          deletionRequested: r.deletion_requested_at !== null,
          minorNoticePending: r.minor_reack_required_at !== null,
        };
  }

  async referralLedger(applicantId: string): Promise<ReferralLedgerView> {
    const code = await this.db
      .selectFrom('commerce.promo_code')
      .select('code')
      .where('kind', '=', 'PEER_REFERRAL')
      .where('owner_applicant_id', '=', applicantId)
      .executeTakeFirst();
    const rows = await sql<{
      id: string;
      amount_eur_cents: string;
      season_code: string;
      created_at: Date;
      expires_at: Date;
      status: string | null;
    }>`
      SELECT r.id, r.amount_eur_cents, r.season_code, r.created_at, r.expires_at,
             (SELECT h.status FROM commerce.credit_head h WHERE h.root_id = r.id ORDER BY h.created_at DESC, h.id DESC LIMIT 1) AS status
        FROM commerce.credit_ledger r
       WHERE r.applicant_id = ${applicantId}::uuid AND r.reason_code = 'REFERRAL_EARNED' AND r.id = r.root_id
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 100`.execute(this.db);
    return {
      code: code?.code ?? null,
      rewards: rows.rows.map((r) => ({
        id: r.id,
        amountCents: BigInt(r.amount_eur_cents),
        status: r.status ?? 'PENDING_VEST',
        seasonCode: r.season_code,
        earnedAt: r.created_at,
        expiresAt: r.expires_at,
      })),
    };
  }

  async credits(applicantId: string): Promise<CreditHeadView[]> {
    const rows = await this.db
      .selectFrom('commerce.credit_head')
      .selectAll()
      .where('applicant_id', '=', applicantId)
      .where('status', 'not in', ['CONSUMED', 'EXPIRED', 'CLAWED_BACK'])
      .orderBy('expires_at')
      .orderBy('id')
      .execute();
    return rows.flatMap((r) =>
      r.id === null ||
      r.root_id === null ||
      r.credit_type === null ||
      r.status === null ||
      r.amount_eur_cents === null
        ? []
        : [
            {
              id: r.id,
              rootId: r.root_id,
              creditType: r.credit_type as CreditHeadView['creditType'],
              status: r.status,
              amount: BigInt(r.amount_eur_cents),
              seasonCode: r.season_code ?? '',
              reasonCode: r.reason_code ?? '',
              orderId: r.order_id,
              expiresAt: r.expires_at ?? new Date(0),
            },
          ],
    );
  }
}
