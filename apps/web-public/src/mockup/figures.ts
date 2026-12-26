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

/** The two amounts the refund policy states (legal/03 §3 Scenario B, verbatim: a same-tier swap and the waived difference), on that page only. */
export const REFUND_POLICY_FIGURES: ReadonlySet<string> = new Set(['€0', '€0.50']);

/**
 * A currency figure: €12 / € 1,200.50 / €0–€150 / 3,000–4,000 AZN / 500 EUR / EUR 45 / 49 € / 49 евро / 300 ₼ / 300 manat (R4a c3 M-10:
 * suffix euro and the word forms the ru/az number formats and copy use; entity-encoded euros are decoded before the scan).
 */
export const FIGURE =
  /(?:€|\bEUR)\s?\d[\d,.]*(?:\s?[–-]\s?(?:€|EUR\s?)?\d[\d,.]*)?|\d[\d,.]*(?:\s?[–-]\s?\d[\d,.]*)?\s?(?:AZN|EUR|₼|€|евро|avro|manat|манат)/giu;

/**
 * The recorded-quote figures the prerendered slots may carry, formatted exactly as the slots render them; `texts` is
 * `priceTexts(SEED_BETA_QUOTES)` (scripts/prices.ts), passed in so this module stays dependency-free for the Node fitness test.
 */
export function recordedFigures(texts: {
  readonly figures: Readonly<Record<string, string | null>>;
  readonly values: Readonly<Record<string, string | undefined>>;
}): ReadonlySet<string> {
  const out = new Set<string>();
  for (const value of Object.values(texts.figures)) if (value !== null) out.add(value.replace(/^−/, ''));
  for (const [key, value] of Object.entries(texts.values)) {
    if (value === undefined) continue;
    out.add(key === 'azn' ? `${value} AZN` : value);
  }
  return out;
}

const decode = (html: string): string =>
  html
    .replace(/&euro;|&#8364;|&#x20ac;/gi, '€')
    .replace(/&#8381;|&nbsp;|&#160;/gi, (m) => (m === '&#8381;' ? '₽' : ' '));

/** Server-driven elements (their figures come from the quote): checked against the recorded quotes, then removed before the scan. */
const SLOT = /<(\w+)\b([^>]*\sdata-(?:price|offer|price-tpl|price-tpl-exploring)=[^>]*)>([^<]*)<\/\1>/g;
/** A slot's template attributes: once their `{…}` placeholders are removed, no figure may remain (a template never hard-codes a price). */
const TEMPLATE_ATTR = /\sdata-(?:offer-[\w-]+|price-tpl[\w-]*)="([^"]*)"/g;
const JSON_LD = /<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;

const figuresIn = (text: string): string[] => [...text.matchAll(FIGURE)].map((m) => m[0].trim());

export interface ScanOptions {
  /** the figures a prerendered slot may show: the recorded quotes, `recordedFigures(priceTexts(SEED_BETA_QUOTES))` */
  readonly recorded: ReadonlySet<string>;
  /** structured-data prices are allowed only where the page is about a third party's price (the wiki's tuition) */
  readonly allowJsonLdPrices?: boolean;
  /** figures this one page may state besides the allow-list (REFUND_POLICY_FIGURES) */
  readonly alsoAllowed?: ReadonlySet<string>;
}

/**
 * The figures of a built page that are neither a recorded-quote figure inside a server slot nor on the allow-list. Offenders inside a
 * slot are reported as `slot:<figure>`, in a slot template as `template:<figure>`, a structured-data price as `json-ld:priceCurrency`.
 */
export function unclassifiedFigures(html: string, options: ScanOptions): string[] {
  const recorded = options.recorded;
  const allowed = new Set([...ALLOWED_FIGURES.map((a) => a.figure), ...(options.alsoAllowed ?? [])]);
  // a slot figure is a recorded-quote figure, a range of two of them (`€31.50–€45.50`), or an allow-listed non-price figure
  const fromQuote = (figure: string): boolean =>
    allowed.has(figure) ||
    figure
      .replace(/^−/, '')
      .replace(/[.,]$/, '')
      .split(/\s?[–-]\s?/)
      .every((part) => recorded.has(part));
  const offenders: string[] = [];
  let rest = decode(html).replace(JSON_LD, (_block, body: string) => {
    if (options.allowJsonLdPrices !== true && /"price(?:Currency|Specification)?"\s*:/.test(body))
      offenders.push('json-ld:priceCurrency');
    return '';
  });
  rest = rest.replace(SLOT, (_element, _tag, attrs: string, text: string) => {
    for (const figure of figuresIn(text)) if (!fromQuote(figure)) offenders.push(`slot:${figure}`);
    for (const [, template = ''] of attrs.matchAll(TEMPLATE_ATTR))
      for (const figure of figuresIn(template.replace(/\{[a-z0-9_]+\}/g, '')))
        if (!allowed.has(figure)) offenders.push(`template:${figure}`);
    return '';
  });
  return [...offenders, ...figuresIn(rest).filter((figure) => !allowed.has(figure))];
}
