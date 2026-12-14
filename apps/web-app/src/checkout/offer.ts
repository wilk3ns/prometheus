import type { CampaignLabelKey, CartQuoteResponse } from '@prometheus/contracts';

/**
 * ADR-S-T7-23b (expand phase): which offer the SERVER applied to a quote, read from its `campaign` (the campaign's label key and percent;
 * `null` = none) and, from a server that does not send it yet, from the legacy `tier1_kind` / `founding_beta_applied` (dropped at R4).
 * Never a seat count or a campaign id (none is sent); never a computed figure: the money is always the quote's own fields.
 */
export type QuoteOffer =
  | {
      readonly kind: 'campaign';
      /** null only from a legacy server that said CAMPAIGN without naming it (never sent; drawn without a label). */
      readonly labelKey: CampaignLabelKey | null;
      /** null only from a legacy server (the Founding Beta pill and line carry no percent). */
      readonly percent: number | null;
    }
  | { readonly kind: 'bundle'; readonly pct: 10 | 15 }
  | { readonly kind: 'none' };

type QuoteOfferFields = Pick<CartQuoteResponse, 'tier1_kind' | 'founding_beta_applied' | 'campaign'>;

export function quoteOffer(q: QuoteOfferFields): QuoteOffer {
  const bundle: QuoteOffer =
    q.tier1_kind === 'BUNDLE_10'
      ? { kind: 'bundle', pct: 10 }
      : q.tier1_kind === 'BUNDLE_15'
        ? { kind: 'bundle', pct: 15 }
        : { kind: 'none' };
  if (q.campaign !== undefined)
    return q.campaign === null
      ? bundle
      : { kind: 'campaign', labelKey: q.campaign.label_key, percent: q.campaign.percent };
  // a server before R1: the Founding Beta is the only campaign it knows
  if (q.tier1_kind === 'FOUNDING_BETA' || q.founding_beta_applied)
    return { kind: 'campaign', labelKey: 'campaign.founding_beta', percent: null };
  if (q.tier1_kind === 'CAMPAIGN') return { kind: 'campaign', labelKey: null, percent: null };
  return bundle;
}

/**
 * The words for a campaign: the Founding Beta keeps its existing (studio, pending) label; a campaign with no marketing label yet
 * (`campaign.sale`: none in marketing/04) is said by its server percent alone, never with invented words (UPSTREAM: marketing label).
 */
export function campaignWords(
  offer: Extract<QuoteOffer, { kind: 'campaign' }>,
  foundingBeta: string,
): { readonly text: string; readonly pending: 'offer-founding-beta' | 'offer-campaign' } | null {
  if (offer.labelKey === 'campaign.founding_beta')
    return { text: foundingBeta, pending: 'offer-founding-beta' };
  return offer.percent === null ? null : { text: `−${String(offer.percent)}%`, pending: 'offer-campaign' };
}
