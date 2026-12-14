/**
 * R4a c2 H-2: every currency figure on the public site is one of two things.
 *  1. A PRODUCT PRICE: a server slot (`data-price`, `data-price-tpl`, `data-price-tpl-exploring`/`-ready`, or an offer label `data-offer`)
 *     rewritten all or nothing from `GET /public/price-quote` and prerendered from the same recorded quotes (scripts/prices.ts).
 *  2. NOT a product price (agency comparisons, tuition and budget examples, a published grant): classified below, each with why, and
 *     release-pending as a whole (the landing's `<main>` carries `data-copy-pending="figures"` until marketing confirms them).
 * tests/e2e-web/fitness/public-figures.test.ts scans the BUILT HTML of every public page in every locale and fails on any figure that is
 * neither (failing control: the old "€95 flat fee").
 */
export interface AllowedFigure {
  /** the figure exactly as the figure pattern below matches it */
  readonly figure: string;
  readonly why: 'agency comparison' | 'tuition example' | 'budget example' | 'published grant';
}

export const ALLOWED_FIGURES: readonly AllowedFigure[] = [
  { figure: '4,000 AZN', why: 'agency comparison' },
  { figure: '3,500 AZN', why: 'agency comparison' },
  { figure: '3,000–4,000 AZN', why: 'agency comparison' },
  { figure: '€0–€150', why: 'tuition example' },
  { figure: '€2,000', why: 'budget example' },
  { figure: '€7,072', why: 'published grant' },
];

/** A currency figure: €12 / € 1,200.50 / €0–€150 / 3,000–4,000 AZN / 500 EUR / 300 ₼. */
export const FIGURE =
  /€\s?\d[\d,.]*(?:\s?[–-]\s?€?\d[\d,.]*)?|\d[\d,.]*(?:\s?[–-]\s?\d[\d,.]*)?\s?(?:AZN|EUR|₼)/g;

/** Server-driven elements (their figures come from the quote): removed before the scan. */
const SLOT = /<(\w+)\b[^>]*\sdata-(?:price|offer|price-tpl|price-tpl-exploring)=[^>]*>[^<]*<\/\1>/g;

/** The figures of a built page that are neither in a server slot nor on the allow-list. */
export function unclassifiedFigures(html: string): string[] {
  const rest = html.replace(SLOT, '');
  const allowed = new Set(ALLOWED_FIGURES.map((a) => a.figure));
  return [...rest.matchAll(FIGURE)].map((m) => m[0].trim()).filter((figure) => !allowed.has(figure));
}
