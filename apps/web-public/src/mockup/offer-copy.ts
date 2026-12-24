// Founder decision 2026-12-16: the site launches on the FOUNDING BETA catalogue (server default BETA_PRE_VAT). The pricing band keeps the
// mockup's design (same card, same slots); the few labels that describe the OFFER follow what the server actually prices: the campaign it
// applied (Founding Beta or a sale), or the mockup's Smart Bundle wording once it applies the 10% bundle. Every figure is a server field
// filled into a placeholder; nothing here computes money.
//
// Placeholders: {azn} = the 3-university cart's `approx_azn`; {pct} = the campaign's percent; {t1} {t2} {t3} = `effective_cash_eur_cents`
// and {u1} {u2} {u3} = `unit_price_eur_cents` of each tier in the 1-of-each cart (formatted).
// Campaign wording = COPY-U1 §8 (`campaign.*`) for the sub-line, the card title and the discount row; the AZN line is the mockup's own
// text with its two sample figures made placeholders. The side feet ("Beta: €31.50–€45.50") have no COPY-U1 text yet: a sale shows them
// as figures only. No seat count, never a crossed-out price.
import { copyString } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { OfferKind } from '../scripts/prices';
import { landingText } from './content';

/** The pricing labels that change with the offer, as templates. */
export interface OfferLabels {
  readonly sub: string;
  readonly c2Title: string;
  readonly c2Azn: string;
  readonly c2R3: string;
  readonly c1FootR: string;
  readonly c3FootR: string;
  /** The band's footnote: the mockup text with its three list prices made placeholders ({u1} {u2} {u3}), in every wording. */
  readonly footnote: string;
}

/** The mockup's sample figures in `pricing.c2Azn` (every locale), replaced by the server's `approx_azn` and campaign percent. */
const MOCKUP_AZN_SAMPLE = '405';
const MOCKUP_PERCENT_SAMPLE = '10%';

/** The mockup footnote's Option C list prices, in order, replaced by the server's list prices of T1 / T2 / T3. */
function footnote(locale: UiLocale): string {
  const text = landingText(locale).pricing.footnote;
  const out = text.replace('€49', '{u1}').replace('€72', '{u2}').replace('€95', '{u3}');
  if (!['{u1}', '{u2}', '{u3}'].every((p) => out.includes(p)))
    throw new Error(`pricing.footnote (${locale}) lost a list price`);
  return out;
}

function bundle(locale: UiLocale): OfferLabels {
  const p = landingText(locale).pricing;
  if (!p.c2Azn.includes(MOCKUP_AZN_SAMPLE) || !p.c2Azn.includes(MOCKUP_PERCENT_SAMPLE))
    throw new Error(`pricing.c2Azn (${locale}) lost a sample figure`);
  return {
    sub: p.sub,
    c2Title: p.c2Title,
    c2Azn: p.c2Azn.replace(MOCKUP_AZN_SAMPLE, '{azn}'),
    c2R3: p.c2R3,
    // R4a c2 M-7: the mockup's per-university AZN figures are not server figures and the quote has no per-line AZN yet (builder adds
    // it): the line stays empty rather than show an unbacked figure
    c1FootR: '',
    c3FootR: '',
    footnote: footnote(locale),
  };
}

function campaign(locale: UiLocale, kind: 'FOUNDING_BETA' | 'SALE'): OfferLabels {
  const key = kind === 'SALE' ? 'campaign.sale' : 'campaign.founding_beta';
  const label = copyString(locale, key);
  const foot = kind === 'SALE' ? '−{pct}%' : 'Beta';
  const mockup = bundle(locale);
  return {
    sub: copyString(locale, `${key}.headline`),
    c2Title: label,
    c2Azn: mockup.c2Azn.replace(MOCKUP_PERCENT_SAMPLE, '{pct}%'),
    c2R3: `${label} −{pct}%`,
    c1FootR: `${foot}: {t1}–{t2}`,
    c3FootR: `${foot}: {t3}`,
    footnote: mockup.footnote,
  };
}

export const offerLabels = (locale: UiLocale, kind: OfferKind): OfferLabels =>
  kind === 'BUNDLE_10' ? bundle(locale) : campaign(locale, kind);
