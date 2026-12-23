import {
  ApiError,
  type PricingCatalog,
  type PricingTier,
  type PublicCampaign,
  type PublicPriceQuoteQuery,
} from '@prometheus/contracts';
import { approxAzn, priceCart, type PriceTable } from '../domain/pricing.js';
import type { CampaignStanding } from '../domain/campaign.js';
import { resolveCampaign } from '../domain/campaign.js';
import { publicCampaignView } from './campaign-view.js';
import type { CommerceConfig } from './ports.js';
import { totalsView } from './checkout-service.js';

/** What the anonymous quote reads: the catalog's price table and the campaign in force with a count of its seats (never a person). */
export interface PublicPricingPort {
  /** The list in force (ADR-S-T7-23) and the seconds until the next SCHEDULED list takes effect (`null`: none is scheduled). */
  priceList(catalog: PricingCatalog): Promise<{
    readonly priceSetId: string;
    readonly prices: PriceTable;
    readonly secondsToNextChange: number | null;
  }>;
  campaignStanding(): Promise<CampaignStanding>;
}

export interface PublicPriceQuote {
  readonly catalog: PricingCatalog;
  readonly jurisdiction: string;
  /** The price set the figures come from (experiments segment by it). */
  readonly price_set_id: string;
  readonly tier1_kind: string;
  readonly campaign: PublicCampaign | null;
  readonly lines: readonly {
    readonly pricing_tier: PricingTier;
    readonly unit_price_eur_cents: number;
    readonly tier1_discount_eur_cents: number;
    readonly effective_cash_eur_cents: number;
    /** `approx_azn` of THIS line's effective cash (the per-card AZN figure comes from the server, never from the browser). */
    readonly approx_azn: number;
  }[];
  readonly list_subtotal_eur_cents: number;
  readonly tier1_discount_eur_cents: number;
  readonly gross_eur_cents: number;
  readonly vat_eur_cents: number;
  readonly net_eur_cents: number;
  readonly approx_azn: number;
  readonly vat_block_state: string | null;
  /** The university's own portal fees are never in the price (docs/01): the card says so, the server states it. */
  readonly official_portal_fees: { readonly paid_separately: true };
}

const TIER_ORDER: Readonly<Record<PricingTier, number>> = { T1: 1, T2: 2, T3: 3 };
const DEFAULT_RESIDENCE = 'AZ';

/**
 * The landing price card (ENG-T7 M-0.2b). No pricing rule lives here: it builds the same `WaterfallInput` the cart builds (a first, add-on-free order without a code or credits) and
 * runs `priceCart`, so a number on the landing is the number the cart computes for the same tiers. Tiers are sorted before pricing so one cart has one answer (and one cache entry).
 */
export class PublicQuoteService {
  constructor(
    private readonly d: {
      readonly pricing: PublicPricingPort;
      readonly config: Pick<
        CommerceConfig,
        'catalog' | 'azVatRegime' | 'campaignsEnabled' | 'vatTin' | 'seasonCode'
      >;
      /** The instant the cache lifetime of the campaign read is measured from (tests inject one). */
      readonly now?: () => Date;
    },
  ) {}

  /**
   * `GET /api/v1/public/campaign` (the landing card): the campaign a first order would get now, or null. Same eligibility as a quote (`resolveCampaign` for an initial cart: catalogue, kill switch, free seat),
   * so the card never promises what the cart would not give. It carries no id and no seat count (`publicCampaignView`). A cache may keep it a minute, and never past the campaign's own end.
   */
  async campaign(): Promise<{ readonly campaign: PublicCampaign | null; readonly maxAgeSeconds: number }> {
    const standing = await this.d.pricing.campaignStanding();
    const applies = resolveCampaign(standing.active, {
      catalog: this.d.config.catalog,
      isAddOn: false,
      orderKind: 'CART',
      campaignsEnabled: this.d.config.campaignsEnabled,
      seatsTaken: standing.seatsTaken,
      // an anonymous price is nobody's seat: the per-buyer rules are applied by the signed-in quote
      buyerMayHoldSeat: true,
    });
    if (applies === null || standing.active === null) return { campaign: null, maxAgeSeconds: 60 };
    const end = standing.active.endsAt;
    const now = (this.d.now ?? (() => new Date()))();
    const secondsToEnd = end === null ? 60 : Math.ceil((end.getTime() - now.getTime()) / 1000);
    return {
      campaign: publicCampaignView(standing.active),
      maxAgeSeconds: Math.max(0, Math.min(60, secondsToEnd)),
    };
  }

  /** The quote and how long a cache may keep it: a minute at most, and never past the moment the next price list takes effect. */
  async quote(
    query: PublicPriceQuoteQuery,
  ): Promise<{ readonly quote: PublicPriceQuote; readonly maxAgeSeconds: number }> {
    const tiers = (query.tiers.split(',') as PricingTier[]).sort((a, b) => TIER_ORDER[a] - TIER_ORDER[b]);
    const residence = query.residence ?? DEFAULT_RESIDENCE;
    const { catalog } = this.d.config;
    const list = await this.d.pricing.priceList(catalog);
    const standing = await this.d.pricing.campaignStanding();
    const campaign = resolveCampaign(standing.active, {
      catalog,
      isAddOn: false,
      orderKind: 'CART',
      campaignsEnabled: this.d.config.campaignsEnabled,
      seatsTaken: standing.seatsTaken,
      // an anonymous price is nobody's seat: the per-buyer rules are applied by the signed-in quote
      buyerMayHoldSeat: true,
    });
    const result = priceCart({
      catalog,
      prices: list.prices,
      lines: tiers.map((tier, i) => ({
        programId: `public-${String(i)}`,
        admissionSeason: this.d.config.seasonCode,
        tier,
      })),
      applicantId: 'public',
      isAddOn: false,
      campaign,
      promo: undefined,
      promoUnknown: false,
      credits: [],
      tax: { jurisdiction: residence, azVatRegime: this.d.config.azVatRegime, vatTin: this.d.config.vatTin },
    });
    if (!result.ok) {
      if (result.error === 'MIN_CART_2_APPS_115_EUR') throw new ApiError('MIN_CART_2_APPS_115_EUR');
      // a residence with a statutory VAT registration the company does not hold yet: the cart refuses the same way
      throw new ApiError('VALIDATION_FAILED', result.error, { status: 422 });
    }
    const p = result.priced;
    const totals = totalsView(p.totals);
    const maxAgeSeconds = Math.max(0, Math.min(60, list.secondsToNextChange ?? 60));
    const quote: PublicPriceQuote = {
      catalog: p.catalog,
      price_set_id: list.priceSetId,
      jurisdiction: p.taxJurisdiction,
      tier1_kind: p.tier1Kind,
      campaign: campaign === null || standing.active === null ? null : publicCampaignView(standing.active),
      lines: p.lines.map((l) => ({
        pricing_tier: l.tier,
        unit_price_eur_cents: Number(l.unitPrice),
        tier1_discount_eur_cents: Number(l.tier1Discount),
        effective_cash_eur_cents: Number(l.effectiveCash),
        approx_azn: Number(approxAzn(l.effectiveCash)),
      })),
      list_subtotal_eur_cents: totals.list_subtotal_eur_cents,
      tier1_discount_eur_cents: totals.tier1_discount_eur_cents,
      gross_eur_cents: totals.gross_eur_cents,
      vat_eur_cents: totals.vat_eur_cents,
      net_eur_cents: totals.net_eur_cents,
      approx_azn: totals.approx_azn,
      vat_block_state: totals.vat_block_state,
      official_portal_fees: { paid_separately: true },
    };
    return { quote, maxAgeSeconds };
  }
}
