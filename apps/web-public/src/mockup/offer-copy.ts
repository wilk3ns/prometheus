// Founder decision 2026-12-16: the site launches on the FOUNDING BETA catalogue (server default BETA_PRE_VAT). The pricing band keeps the
// mockup's design (same card, same slots), but NOT the same sizes: the texts differ in length, so the ru card title wraps at 390 px and
// the band's height shifts between the beta and the BUNDLE_10 wording (flagged for the design review, R4a c3 N-H). The few labels that
// describe the OFFER follow what the server actually prices (its `campaign`, or the legacy `tier1_kind`, of the 3-university cart): Founding Beta wording while the
// server applies the beta, the mockup's Smart Bundle wording once it applies the 10% bundle. Every figure is a server field filled into a placeholder; nothing here computes money.
//
// Placeholders: {azn} = the 3-university cart's `approx_azn`; {t1} {t2} {t3} = `effective_cash_eur_cents` and {u1} {u2} {u3} =
// `unit_price_eur_cents` of each tier in the 1-of-each cart (formatted). Bundle wording = the mockup's own text (mockup/copy.ts), with its sample AZN figure made a placeholder.
// Founding Beta wording = studio drafts (no marketing/04 or finance/02 text exists for these slots), FLAGGED for marketing + finance
// review; the 30% is finance/02 §3.2's approved rate; "limited places" because the offer is seat-limited (finance/02: first 50 paid
// students) without naming a count. No seat count, no deadline (the quote returns neither).
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import type { OfferKind } from '../scripts/prices';
import { landingText } from './content';

/** The pricing labels that change with the offer, each as {beta, bundle} templates. */
export interface OfferLabels {
  readonly sub: string;
  readonly c2Title: string;
  readonly c2Azn: string;
  readonly c2R3: string;
  readonly c1FootR: string;
  readonly c3FootR: string;
  /** The band's footnote: the mockup text with its three list prices made placeholders ({u1} {u2} {u3}), in both wordings. */
  readonly footnote: string;
}

/** The mockup's sample AZN figure in `pricing.c2Azn` (every locale), replaced by the server's `approx_azn`. */
const MOCKUP_AZN_SAMPLE = '405';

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
  if (!p.c2Azn.includes(MOCKUP_AZN_SAMPLE))
    throw new Error(`pricing.c2Azn (${locale}) lost its sample figure`);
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

const BETA: Readonly<Record<UiLocale, OfferLabels>> = {
  en: {
    sub: 'Founding Beta, limited places: 30% off every application — or send a 1-tap checkout link to your parent.',
    c2Title: 'Founding Beta',
    c2Azn: '≈ {azn} AZN · 3-uni example (30% off)',
    c2R3: '30% Founding Beta discount',
    c1FootR: 'Beta: {t1}–{t2}',
    c3FootR: 'Beta: {t3}',
    footnote: '',
  },
  az: {
    sub: 'Founding Beta, yerlər məhduddur: hər müraciətə 30% endirim — ya da valideyninə ödəniş linki göndər.',
    c2Title: 'Founding Beta',
    c2Azn: '≈ {azn} AZN · 3 uni nümunəsi (30% endirim)',
    c2R3: '30% Founding Beta endirimi',
    c1FootR: 'Beta: {t1}–{t2}',
    c3FootR: 'Beta: {t3}',
    footnote: '',
  },
  ru: {
    sub: 'Founding Beta, мест ограниченно: скидка 30% на каждую заявку — или отправь родителю ссылку на оплату.',
    c2Title: 'Founding Beta',
    c2Azn: '≈ {azn} AZN · пример на 3 вуза (−30%)',
    c2R3: 'Скидка 30% Founding Beta',
    c1FootR: 'Beta: {t1}–{t2}',
    c3FootR: 'Beta: {t3}',
    footnote: '',
  },
};

export function offerLabels(locale: UiLocale, kind: OfferKind): OfferLabels {
  // the footnote names list prices only, which both offers share: the same text, the server's figures
  return kind === 'FOUNDING_BETA' ? { ...BETA[locale], footnote: footnote(locale) } : bundle(locale);
}
