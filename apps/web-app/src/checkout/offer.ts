import type { CampaignLabelKey, CartQuoteResponse } from '@prometheus/contracts';
import { renderCopyString } from '@prometheus/copy/strings';
import { locale } from '../locale';
import { regulated } from '../regulated';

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

type Campaign = Extract<QuoteOffer, { kind: 'campaign' }>;

/** A campaign as a short label: its COPY-U1 name and the server's percent. */
export const campaignLabel = (offer: Campaign): string =>
  `${regulated(offer.labelKey)} −${String(offer.percent)}%`;

/** The ledger's words for a campaign discount: COPY-U1 `campaign.quote.applied_note` (which also says it does not stack). */
export const campaignNote = (offer: Campaign): string =>
  renderCopyString(
    locale.value,
    'campaign.quote.applied_note',
    { label: regulated(offer.labelKey), pct: offer.percent },
    { escape: 'none' },
  );
