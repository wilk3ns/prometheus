import type { CampaignLabelKey, CartQuoteResponse } from '@prometheus/contracts';

/**
 * ADR-S-T7-23b: which offer the SERVER applied to a quote, read from its `campaign` (a campaign is applied iff `campaign !== null`: its
 * label key and percent) and otherwise from its bundle kind. Never a seat count or a campaign id (none is sent); never a computed figure:
 * the money is always the quote's own fields.
 */
export type QuoteOffer =
  | { readonly kind: 'campaign'; readonly labelKey: CampaignLabelKey; readonly percent: number }
  | { readonly kind: 'bundle'; readonly pct: 10 | 15 }
  | { readonly kind: 'none' };

type QuoteOfferFields = Pick<CartQuoteResponse, 'tier1_kind' | 'campaign'>;

export function quoteOffer(q: QuoteOfferFields): QuoteOffer {
  if (q.campaign !== null)
    return { kind: 'campaign', labelKey: q.campaign.label_key, percent: q.campaign.percent };
  if (q.tier1_kind === 'BUNDLE_10') return { kind: 'bundle', pct: 10 };
  if (q.tier1_kind === 'BUNDLE_15') return { kind: 'bundle', pct: 15 };
  return { kind: 'none' };
}

/**
 * The words for a campaign: the Founding Beta keeps its existing (studio, pending) label; a campaign with no marketing label yet
 * (`campaign.sale`: none in marketing/04) is said by its server percent alone, never with invented words (UPSTREAM: marketing label).
 */
export function campaignWords(
  offer: Extract<QuoteOffer, { kind: 'campaign' }>,
  betaLabel: string,
): { readonly text: string; readonly pending: 'offer-founding-beta' | 'offer-campaign' } {
  if (offer.labelKey === 'campaign.founding_beta') return { text: betaLabel, pending: 'offer-founding-beta' };
  return { text: `−${String(offer.percent)}%`, pending: 'offer-campaign' };
}
