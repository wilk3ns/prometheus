import { randomInt } from 'node:crypto';
import type { Locale } from '@prometheus/contracts';
import type { Database, DB } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { Transaction } from 'kysely';
import { scheduleTimerIn } from '../../apps/index.js';
import { appendAttestationIn, appendVatEvidenceIn, type FieldDigester } from '../../compliance/index.js';
import {
  priceFromState,
  priceSwapDelta,
  type PricedCart,
  type PricingContext,
} from '../domain/cart-pricing.js';
import { pricedView } from '../domain/pricing.js';
import { OPEN_ORDER_STATUSES, PARENT_LINK_TTL_MS, STUDENT_PAYMENT_WINDOW_MS } from '../domain/rules.js';
import type {
  Buyer,
  CheckoutLogs,
  CommerceConfig,
  CreditHeadView,
  NewOrderOutcome,
  NewOrderRequest,
  OrderStore,
  OrderView,
  PayCheckoutOutcome,
  PayLinkView,
  PricingOutcome,
  QuoteInputs,
  QuoteRow,
} from '../app/ports.js';
import { commerceTx, loadPricingState, type Executor } from './commerce-reads.js';
import { releaseForOrderIn, reserveAllocationsIn } from './credit-ledger.js';
import { inputsFromJson, inputsToJson, loadOrder } from './order-views.js';
import { checkSwapDeltaIn } from './swap-delta-guard.js';

/**
 * OrderStore over app_core. Order creation and `/pay/checkout` re-validation are single SERIALIZABLE transactions
 * (bounded retries on 40001 / 40P01) that re-read every pricing input and re-run the pure waterfall; credit
 * reservations go through the SECURITY DEFINER ledger functions; checkout logs are chained by the compliance
 * triggers in the SAME transaction (the REJECTED Non-EU evidence is the only log written in its own commit, by the
 * app layer). Cross-module writes use the exported `*In(trx, ...)` writers of `apps` and `compliance`.
 */
type Trx = Transaction<DB>;

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function orderRef(seasonCode: string): string {
  let tail = '';
  for (let i = 0; i < 10; i += 1) tail += REF_ALPHABET[randomInt(0, REF_ALPHABET.length)];
  return `PRM-${seasonCode.slice(0, 4)}-${tail}`;
}

export class KyselyOrderStore implements OrderStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
    private readonly config: CommerceConfig,
    private readonly digester: FieldDigester,
  ) {}

  private context(buyer: Buyer): PricingContext {
    return {
      applicantId: buyer.applicantId,
      isAddOn: buyer.status === 'ACTIVE_APPLICANT',
      residenceCountry: buyer.residenceCountry ?? '',
      nowUtc: this.clock.now(),
      catalog: this.config.catalog,
      azVatRegime: this.config.azVatRegime,
      foundingBetaEnabled: this.config.foundingBetaEnabled,
      vatRegistrations: this.config.vatRegistrations,
    };
  }

  private async priceIn(
    ex: Executor,
    buyer: Buyer,
    inputs: QuoteInputs,
    reservedFor: readonly string[],
  ): Promise<PricingOutcome> {
    const state = await loadPricingState(ex, {
      items: inputs.items,
      catalog: this.config.catalog,
      promoCode: inputs.promoCode,
      applicantId: buyer.applicantId,
      reservedFor,
    });
    const ctx = this.context(buyer);
    const [first] = inputs.items;
    if (inputs.kind === 'SWAP_DELTA' && inputs.swap !== undefined && first !== undefined) {
      return priceSwapDelta(first, BigInt(inputs.swap.paidCashCents), state, ctx);
    }
    return priceFromState(inputs.items, inputs.promoCode, state, ctx);
  }

  readBuyer(applicantId: string): Promise<Buyer | undefined> {
    return this.readBuyerIn(this.db, applicantId);
  }

  price(buyer: Buyer, inputs: QuoteInputs, reservedFor: readonly string[]): Promise<PricingOutcome> {
    return this.priceIn(this.db, buyer, inputs, reservedFor);
  }

  async insertQuote(quote: QuoteRow, cart: PricedCart): Promise<void> {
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

  private async insertItemsIn(trx: Trx, orderId: string, cart: PricedCart): Promise<void> {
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
        })
        .execute();
    }
  }

  private totalsColumns(cart: PricedCart) {
    const t = cart.priced.totals;
    return {
      catalog_used: cart.priced.catalog,
      founding_beta_applied: cart.priced.foundingBetaApplied,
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

  createOrder(request: NewOrderRequest): Promise<NewOrderOutcome> {
    return commerceTx(this.db, async (trx): Promise<NewOrderOutcome> => {
      const now = this.clock.now();
      if (request.quote.expiresAt.getTime() <= now.getTime()) return { kind: 'QUOTE_EXPIRED' };
      const priced = await this.priceIn(trx, request.buyer, request.quote.inputs, []);
      if (!priced.ok) return { kind: 'PRICING_FAILED', failure: priced.failure };
      if (priced.cart.pricedSha256 !== request.quote.pricedSha256)
        return { kind: 'PRICE_CHANGED', cart: priced.cart };
      const swap = request.quote.inputs.swap;
      if (request.quote.inputs.kind === 'SWAP_DELTA' && swap !== undefined) {
        // review H-1: exactly one open / paid delta order per application, only while the quoted swap still holds
        const verdict = await checkSwapDeltaIn(trx, request.buyer.applicantId, swap, null);
        if (verdict !== 'OK') return { kind: verdict === 'LOCKED' ? 'SWAP_LOCKED' : 'SWAP_STALE' };
      }
      const orderId = this.ids.next();
      const parent = request.mode === 'PARENT';
      const window = new Date(now.getTime() + (parent ? PARENT_LINK_TTL_MS : STUDENT_PAYMENT_WINDOW_MS));
      await trx
        .insertInto('commerce.order')
        .values({
          id: orderId,
          order_ref: orderRef(this.config.seasonCode),
          applicant_id: request.buyer.applicantId,
          quote_id: request.quote.id,
          season_code: this.config.seasonCode,
          priced_inputs_json: inputsToJson(request.quote.inputs),
          status: parent ? 'PENDING_PARENT' : 'PENDING_PAYMENT',
          paid_by_role: parent ? 'PARENT' : 'STUDENT',
          requires_guardian: request.requiresGuardian,
          guardian_name: request.logs?.guardian?.name ?? null,
          guardian_email: request.logs?.guardian?.email ?? null,
          payment_window_expires_at: window,
          ...this.totalsColumns(priced.cart),
        })
        .execute();
      await this.insertItemsIn(trx, orderId, priced.cart);
      await reserveAllocationsIn(trx, this.ids, orderId, priced.cart.priced.allocations);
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
      const order = await loadOrder(trx, orderId);
      if (order === undefined) throw new Error('order vanished inside its own transaction');
      return { kind: 'CREATED', order };
    });
  }

  async attachIntent(orderId: string, intentId: string, pricedSha256: string): Promise<boolean> {
    const r = await this.db
      .updateTable('commerce.order')
      .set({ provider_payment_intent_id: intentId })
      .where('id', '=', orderId)
      // M-3: an intent minted for totals that a concurrent re-price replaced can never be attached
      .where('priced_sha256', '=', pricedSha256)
      .where('status', 'in', [...OPEN_ORDER_STATUSES])
      .where((eb) =>
        eb.or([
          eb('provider_payment_intent_id', 'is', null),
          eb('provider_payment_intent_id', '=', intentId),
        ]),
      )
      .returning('id')
      .executeTakeFirst();
    return r !== undefined;
  }

  findOrder(orderId: string): Promise<OrderView | undefined> {
    return loadOrder(this.db, orderId);
  }

  async lineNames(orderId: string): Promise<Map<string, string>> {
    const rows = await this.db
      .selectFrom('commerce.order_item as i')
      .innerJoin('wiki.program as p', 'p.id', 'i.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select(['i.id', 'p.name_en as program', 'u.name_en as university'])
      .where('i.order_id', '=', orderId)
      .execute();
    return new Map(rows.map((r) => [r.id, `${r.university} — ${r.program}`]));
  }

  async findOrderByIntent(intentId: string): Promise<OrderView | undefined> {
    const r = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('provider_payment_intent_id', '=', intentId)
      .executeTakeFirst();
    return r === undefined ? undefined : loadOrder(this.db, r.id);
  }

  async openOrderIds(applicantId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('status', 'in', [...OPEN_ORDER_STATUSES])
      .execute();
    return rows.map((r) => r.id);
  }

  async undeliveredReceiptOrderIds(applicantId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('paid_at', 'is not', null)
      .where('vos_55_email_delivered_at', 'is', null)
      .execute();
    return rows.map((r) => r.id);
  }

  async findLink(tokenSha256: string): Promise<PayLinkView | undefined> {
    const r = await this.db
      .selectFrom('commerce.parent_pay_link')
      .select(['id', 'order_id', 'status', 'expires_at'])
      .where('token_sha256', '=', tokenSha256)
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

  regenerateLink(
    orderId: string,
    applicantId: string,
    tokenSha256: string,
  ): Promise<PayLinkView | undefined> {
    return commerceTx(this.db, async (trx) => {
      const order = await trx
        .selectFrom('commerce.order')
        .select(['id', 'status'])
        .where('id', '=', orderId)
        .where('applicant_id', '=', applicantId)
        .forUpdate()
        .executeTakeFirst();
      if (order === undefined || order.status !== 'PENDING_PARENT') return undefined;
      await trx
        .updateTable('commerce.parent_pay_link')
        .set({ status: 'REVOKED' })
        .where('order_id', '=', orderId)
        .where('status', '=', 'ACTIVE')
        .execute();
      const linkId = this.ids.next();
      const expiresAt = new Date(this.clock.now().getTime() + PARENT_LINK_TTL_MS);
      await trx
        .insertInto('commerce.parent_pay_link')
        .values({ id: linkId, order_id: orderId, token_sha256: tokenSha256, expires_at: expiresAt })
        .execute();
      await trx
        .updateTable('commerce.order')
        .set({ payment_window_expires_at: expiresAt })
        .where('id', '=', orderId)
        .execute();
      await scheduleTimerIn(trx, this.ids, {
        kind: 'PARENT_LINK_EXPIRY',
        dedupeKey: `link-expiry:${linkId}`,
        targetId: linkId,
        runAt: expiresAt,
      });
      return { linkId, orderId, status: 'ACTIVE' as const, expiresAt };
    });
  }

  payCheckout(
    linkId: string,
    confirmedSha256: string,
    logs: CheckoutLogs,
    requiresGuardian: boolean,
  ): Promise<PayCheckoutOutcome> {
    return commerceTx(this.db, async (trx): Promise<PayCheckoutOutcome> => {
      const link = await trx
        .selectFrom('commerce.parent_pay_link')
        .select(['order_id', 'status', 'expires_at'])
        .where('id', '=', linkId)
        .forUpdate()
        .executeTakeFirst();
      if (
        link === undefined ||
        link.status !== 'ACTIVE' ||
        link.expires_at.getTime() <= this.clock.now().getTime()
      ) {
        return { kind: 'GONE' };
      }
      const order = await loadOrder(trx, link.order_id, true);
      if (order === undefined || order.status !== 'PENDING_PARENT' || order.applicantId === null)
        return { kind: 'GONE' };
      const buyer = await this.readBuyerIn(trx, order.applicantId);
      if (buyer === undefined) return { kind: 'GONE' };
      // live price re-validation: this order's own (unexpired) reservations count as usable
      const current = await this.priceIn(trx, buyer, order.inputs, [order.id]);
      if (!current.ok) return { kind: 'PRICING_FAILED', failure: current.failure };
      if (current.cart.pricedSha256 !== order.pricedSha256) {
        await releaseForOrderIn(trx, order.id);
        // the release supersedes the reserved heads (new ids): allocate from the heads that exist NOW
        const priced = await this.priceIn(trx, buyer, order.inputs, []);
        if (!priced.ok) throw new Error('re-price failed after releasing its own reservation');
        await reserveAllocationsIn(trx, this.ids, order.id, priced.cart.priced.allocations);
        await trx.deleteFrom('commerce.order_item').where('order_id', '=', order.id).execute();
        await this.insertItemsIn(trx, order.id, priced.cart);
        await trx
          .updateTable('commerce.order')
          // review M-3: the old PaymentIntent is DETACHED here (never re-amounted); the caller cancels it at Stripe,
          // so its client secret is dead, and the next confirmed checkout mints a fresh intent for the new totals
          .set({ ...this.totalsColumns(priced.cart), provider_payment_intent_id: null })
          .where('id', '=', order.id)
          .execute();
        const repriced = await loadOrder(trx, order.id);
        if (repriced === undefined) throw new Error('order vanished');
        return {
          kind: 'PRICE_CHANGED',
          order: repriced,
          repriced: true,
          detachedIntentId: order.providerPaymentIntentId,
        };
      }
      if (confirmedSha256 !== order.pricedSha256)
        return { kind: 'PRICE_CHANGED', order, repriced: false, detachedIntentId: null };
      await this.writeLogsIn(trx, order.id, logs);
      await trx
        .updateTable('commerce.order')
        .set({
          requires_guardian: requiresGuardian,
          guardian_name: logs.guardian?.name ?? null,
          guardian_email: logs.guardian?.email ?? null,
        })
        .where('id', '=', order.id)
        .execute();
      const ready = await loadOrder(trx, order.id);
      if (ready === undefined) throw new Error('order vanished');
      return { kind: 'READY', order: ready };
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
