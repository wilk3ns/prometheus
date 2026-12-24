import type { PublicCampaign } from '@prometheus/contracts';
import { apiPath, createApiClient, type ApiClient } from '@prometheus/api-client';
import { applyCampaignCard, isPublicCampaign } from '../campaign/campaign.ts';

/**
 * ENG-T7 M-A item 1 / founder directive 2026-12-14 ("prices shown must come from the server"): the landing's price figures, in the
 * mockup's own slots, from `GET /api/v1/public/price-quote` (the cart's own pricing waterfall over the catalogue price table).
 * No money maths here: every figure is one server field, formatted (cents -> "€45" / "€150.50"); a sum the page needs is a request
 * for that cart (two T2 lines = `tiers=T2,T2`). Figure slots (`data-price` on the element whose text is the figure):
 *   unit:T1          T1 list price                 <- tiers=T1,T2,T3 lines[T1].unit_price_eur_cents   (stat "starting per application")
 *   range:T1:T2      "T1–T2" list price range      <- tiers=T1,T2,T3 lines[T1], lines[T2]             (left card pill)
 *   unit:T3          T3 list price                 <- tiers=T1,T2,T3 lines[T3]                        (right card pill)
 *   bundle:gross     centre card total             <- tiers=T2,T2,T3 gross_eur_cents                  (centre card big figure)
 *   bundle:line:T3   "1× Top EU Public" row        <- tiers=T2,T2,T3 lines[T3].unit_price_eur_cents
 *   pair:list        "2× Direct Public" row        <- tiers=T2,T2 list_subtotal_eur_cents
 *   bundle:discount  the discount row              <- tiers=T2,T2,T3 tier1_discount_eur_cents (shown as −€…)
 * Offer labels (`data-offer` with `data-offer-beta` / `data-offer-sale` / `data-offer-bundle` templates from mockup/offer-copy.ts): the
 * centre card's title, AZN line and discount row, the section sub-line and the two side feet describe the offer the SERVER applied
 * (ADR-S-T7-23b: a campaign is applied iff `campaign !== null`): the Founding Beta at finance/02's 30%, a sale campaign at the server's
 * percent, or no campaign and BUNDLE_10 (the mockup's Smart Bundle wording). The campaign card under the deck (campaign/campaign.ts)
 * follows the same answer.
 *   {azn} <- tiers=T2,T2,T3 approx_azn; {pct} <- campaign.percent; {t1} {t2} {t3} <- tiers=T1,T2,T3 lines[*].effective_cash_eur_cents;
 *   {u1} {u2} {u3} <- tiers=T1,T2,T3 lines[*].unit_price_eur_cents (the footnote's list prices).
 * All or nothing: the page is rewritten only when the three carts agree on one offer; any failure (offline, 422, 429, an unexpected
 * shape or kind) keeps the whole prerendered state, which is itself rendered from SEED_BETA_QUOTES (the Founding Beta catalogue the site
 * launches on), so the page never mixes two catalogues. Every price slot carries `data-copy-pending="pricing"` until marketing and
 * finance confirm the copy (the release gate refuses it).
 */

/** The `GET /public/price-quote` answer, as far as the landing reads it (apps/core commerce `PublicPriceQuote`; no contracts schema). */
export interface PublicPriceQuote {
  readonly tier1_kind: string;
  /** ADR-S-T7-23b: the campaign discounting this cart (null: none). Never a seat count. */
  readonly campaign: PublicCampaign | null;
  readonly lines: readonly {
    readonly pricing_tier: 'T1' | 'T2' | 'T3';
    readonly unit_price_eur_cents: number;
    readonly effective_cash_eur_cents?: number;
  }[];
  readonly list_subtotal_eur_cents: number;
  readonly tier1_discount_eur_cents: number;
  readonly gross_eur_cents: number;
  readonly approx_azn?: number;
}

export interface LandingQuotes {
  /** tiers=T1,T2,T3 */
  readonly units: PublicPriceQuote | null;
  /** tiers=T2,T2,T3 */
  readonly bundle: PublicPriceQuote | null;
  /** tiers=T2,T2 */
  readonly pair: PublicPriceQuote | null;
}

export type OfferKind = 'FOUNDING_BETA' | 'SALE' | 'BUNDLE_10';

/** The Founding Beta rate the landing's Beta wording states (finance/02 §3.2). */
export const BETA_PERCENT = 30;

export const FIGURE_SLOTS = [
  'unit:T1',
  'range:T1:T2',
  'unit:T3',
  'bundle:gross',
  'bundle:line:T3',
  'pair:list',
  'bundle:discount',
] as const;

const isCents = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** `4500` -> `€45`, `15050` -> `€150.50` (the mockup's own notation; the euro sign before the figure in every locale). */
export function formatEur(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const rest = cents % 100;
  return rest === 0 ? `€${String(whole)}` : `€${String(whole)}.${String(rest).padStart(2, '0')}`;
}

function unit(quote: PublicPriceQuote, tier: 'T1' | 'T2' | 'T3'): number | null {
  const line = quote.lines.find((l) => l.pricing_tier === tier);
  return line !== undefined && isCents(line.unit_price_eur_cents) ? line.unit_price_eur_cents : null;
}

function effective(quote: PublicPriceQuote, tier: 'T1' | 'T2' | 'T3'): number | null {
  const cents = quote.lines.find((l) => l.pricing_tier === tier)?.effective_cash_eur_cents;
  return isCents(cents) ? cents : null;
}

/** The offer the server applied, when the three carts agree on it; otherwise `null` (keep the prerendered page). */
export function offerOf(quotes: LandingQuotes): OfferKind | null {
  const { units, bundle, pair } = quotes;
  if (units === null || bundle === null || pair === null) return null;
  const { campaign } = bundle;
  if (campaign === null)
    return bundle.tier1_kind === 'BUNDLE_10' && units.campaign === null && pair.campaign === null
      ? 'BUNDLE_10'
      : null;
  // one campaign over all three carts, or no offer this page can state
  if (
    [units, pair].some((q) => q.campaign?.code !== campaign.code || q.campaign.percent !== campaign.percent)
  )
    return null;
  if (campaign.label_key === 'campaign.sale') return 'SALE';
  return campaign.percent === BETA_PERCENT ? 'FOUNDING_BETA' : null;
}

export interface LandingTexts {
  readonly offer: OfferKind | null;
  /** Figure slot -> text (`null`: keep the prerendered figure). */
  readonly figures: Readonly<Record<string, string | null>>;
  /** Offer-label placeholder values (server fields, formatted). */
  readonly values: Readonly<Record<string, string | undefined>>;
}

const NONE: LandingTexts = {
  offer: null,
  figures: Object.fromEntries(FIGURE_SLOTS.map((slot) => [slot, null])),
  values: {},
};

/** Every slot's server text and the offer-label values, all or nothing. */
export function priceTexts(quotes: LandingQuotes): LandingTexts {
  const offer = offerOf(quotes);
  const { units, bundle, pair } = quotes;
  if (offer === null || units === null || bundle === null || pair === null) return NONE;
  const t1 = unit(units, 'T1');
  const t2 = unit(units, 'T2');
  const t3 = unit(units, 'T3');
  const line3 = unit(bundle, 'T3');
  const e1 = effective(units, 'T1');
  const e2 = effective(units, 'T2');
  const e3 = effective(units, 'T3');
  const azn = bundle.approx_azn;
  if (
    t1 === null ||
    t2 === null ||
    t3 === null ||
    line3 === null ||
    e1 === null ||
    e2 === null ||
    e3 === null ||
    !isCents(bundle.gross_eur_cents) ||
    !isCents(bundle.tier1_discount_eur_cents) ||
    !isCents(pair.list_subtotal_eur_cents) ||
    !isCents(azn)
  )
    return NONE;
  return {
    offer,
    figures: {
      'unit:T1': formatEur(t1),
      'range:T1:T2': `${formatEur(t1)}–${formatEur(t2)}`,
      'unit:T3': formatEur(t3),
      'bundle:gross': formatEur(bundle.gross_eur_cents),
      'bundle:line:T3': formatEur(line3),
      'pair:list': formatEur(pair.list_subtotal_eur_cents),
      'bundle:discount': `−${formatEur(bundle.tier1_discount_eur_cents)}`,
    },
    values: {
      pct: bundle.campaign === null ? undefined : String(bundle.campaign.percent),
      azn: new Intl.NumberFormat('en-US').format(azn),
      t1: formatEur(e1),
      t2: formatEur(e2),
      t3: formatEur(e3),
      u1: formatEur(t1),
      u2: formatEur(t2),
      u3: formatEur(t3),
    },
  };
}

const PLACEHOLDER = /\{(azn|pct|t1|t2|t3|u1|u2|u3)\}/g;

/** The mockup's Option C list prices as they appear in running text, and the server value each one is (R4a c2 H-2). */
export const LIST_PRICE_TOKENS: readonly (readonly [string, 'u1' | 'u2' | 'u3'])[] = [
  ['€49', 'u1'],
  ['€72', 'u2'],
  ['€95', 'u3'],
];

/** A text's product price figures as placeholders (`€49` -> `{u1}` ...), for a `data-price-tpl` template. */
export function priceTemplate(text: string): string {
  let out = text;
  for (const [token, slot] of LIST_PRICE_TOKENS) out = out.split(token).join(`{${slot}}`);
  return out;
}

/** Fills an offer template from server-derived values; a missing value leaves the label untouched (`null`). */
export function fillOffer(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
): string | null {
  let missing = false;
  const out = template.replace(PLACEHOLDER, (_, key: string) => {
    const value = values[key];
    if (value === undefined) missing = true;
    return value ?? '';
  });
  return missing ? null : out;
}

/** The `data-offer-*` attribute that words each offer. */
const OFFER_TEMPLATE = { FOUNDING_BETA: 'offerBeta', SALE: 'offerSale', BUNDLE_10: 'offerBundle' } as const;

/**
 * Writes the server figures and the offer labels into the page; returns how many elements it rewrote (0: the prerendered page stays, as
 * a whole). An offer label without a template for the server's offer, or with a value missing, aborts the whole rewrite.
 */
export function applyPrices(root: ParentNode, quotes: LandingQuotes): number {
  const texts = priceTexts(quotes);
  if (texts.offer === null) return 0;
  const writes: [HTMLElement, string][] = [];
  for (const slot of root.querySelectorAll<HTMLElement>('[data-price]')) {
    const text = texts.figures[slot.dataset['price'] ?? ''];
    if (text === null || text === undefined) return 0;
    writes.push([slot, text]);
  }
  // R4a c2 H-2: product price figures OUTSIDE the band (hero match fee, control line, FAQ) carry a template over the same server
  // values; a hero dual field keeps both of its texts as attributes, so both are rewritten
  for (const element of root.querySelectorAll<HTMLElement>('[data-price-tpl]')) {
    const text = fillOffer(element.dataset['priceTpl'] ?? '', texts.values);
    if (text === null) return 0;
    writes.push([element, text]);
  }
  const dual: [HTMLElement, string, string][] = [];
  for (const element of root.querySelectorAll<HTMLElement>('[data-price-tpl-exploring]')) {
    const exploring = fillOffer(element.dataset['priceTplExploring'] ?? '', texts.values);
    const ready = fillOffer(element.dataset['priceTplReady'] ?? '', texts.values);
    if (exploring === null || ready === null) return 0;
    dual.push([element, exploring, ready]);
  }
  const key = OFFER_TEMPLATE[texts.offer];
  for (const label of root.querySelectorAll<HTMLElement>('[data-offer]')) {
    const template = label.dataset[key];
    const text = template === undefined ? null : fillOffer(template, texts.values);
    if (text === null) return 0;
    writes.push([label, text]);
  }
  for (const [element, text] of writes) {
    element.textContent = text;
    element.dataset['priceSource'] = 'server';
  }
  for (const [element, exploring, ready] of dual) {
    const showingReady = element.textContent === element.dataset['ready'];
    element.dataset['exploring'] = exploring;
    element.dataset['ready'] = ready;
    element.textContent = showingReady ? ready : exploring;
    element.dataset['priceSource'] = 'server';
  }
  applyCampaignCard(root, quotes.bundle?.campaign ?? null);
  return writes.length + dual.length;
}

/**
 * The prerendered state: the three carts as apps/core prices them on the Founding Beta catalogue the site launches on (BETA_PRE_VAT,
 * the migration 0005 seed: €45 / €65 / €85 list, 30% Founding Beta), recorded from a local core on 2026-12-16 (`GET
 * /api/v1/public/price-quote`). Read at build time only, so a visitor without JavaScript, or a failed quote, sees one consistent catalogue.
 */
export const SEED_RECORDED_AT = '2026-12-16';
/** How long a recorded fallback may be built into the page before it must be re-recorded (T8 runbook: `price-quote-record.ts`). */
export const SEED_MAX_AGE_DAYS = 30;

/**
 * R4a c2 M-8: the prerendered fallback may not outlive the offer it shows. The build fails when the recorded quotes are older than
 * SEED_MAX_AGE_DAYS, or when `PUBLIC_OFFER_FALLBACK=ended` says the campaign is over (T8 runbook: set it at campaign end, re-record the
 * quotes, rebuild).
 */
export function assertSeedFresh(now: Date, fallback: string | undefined): void {
  if (fallback === 'ended')
    throw new Error(
      'PUBLIC_OFFER_FALLBACK=ended: re-record the landing quotes (price-quote-record.ts) before building',
    );
  const age = (now.getTime() - Date.parse(`${SEED_RECORDED_AT}T00:00:00Z`)) / 86_400_000;
  if (age > SEED_MAX_AGE_DAYS)
    throw new Error(
      `SEED_BETA_QUOTES recorded ${SEED_RECORDED_AT} is older than ${String(SEED_MAX_AGE_DAYS)} days: re-record`,
    );
}

/** The Founding Beta campaign as the public quote names it (migration 0032 seed: code FOUNDING_BETA, 30%, open-ended, seat-limited). */
export const SEED_CAMPAIGN: PublicCampaign = {
  code: 'FOUNDING_BETA',
  label_key: 'campaign.founding_beta',
  percent: 30,
  ends_at: null,
  seat_limited: true,
};

export const SEED_BETA_QUOTES: LandingQuotes = {
  units: {
    tier1_kind: 'CAMPAIGN',
    campaign: SEED_CAMPAIGN,
    lines: [
      { pricing_tier: 'T1', unit_price_eur_cents: 4500, effective_cash_eur_cents: 3150 },
      { pricing_tier: 'T2', unit_price_eur_cents: 6500, effective_cash_eur_cents: 4550 },
      { pricing_tier: 'T3', unit_price_eur_cents: 8500, effective_cash_eur_cents: 5950 },
    ],
    list_subtotal_eur_cents: 19500,
    tier1_discount_eur_cents: 5850,
    gross_eur_cents: 13650,
    approx_azn: 257,
  },
  bundle: {
    tier1_kind: 'CAMPAIGN',
    campaign: SEED_CAMPAIGN,
    lines: [
      { pricing_tier: 'T2', unit_price_eur_cents: 6500, effective_cash_eur_cents: 4550 },
      { pricing_tier: 'T2', unit_price_eur_cents: 6500, effective_cash_eur_cents: 4550 },
      { pricing_tier: 'T3', unit_price_eur_cents: 8500, effective_cash_eur_cents: 5950 },
    ],
    list_subtotal_eur_cents: 21500,
    tier1_discount_eur_cents: 6450,
    gross_eur_cents: 15050,
    approx_azn: 283,
  },
  pair: {
    tier1_kind: 'CAMPAIGN',
    campaign: SEED_CAMPAIGN,
    lines: [
      { pricing_tier: 'T2', unit_price_eur_cents: 6500, effective_cash_eur_cents: 4550 },
      { pricing_tier: 'T2', unit_price_eur_cents: 6500, effective_cash_eur_cents: 4550 },
    ],
    list_subtotal_eur_cents: 13000,
    tier1_discount_eur_cents: 3900,
    gross_eur_cents: 9100,
    approx_azn: 172,
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * The shape the landing reads, checked before anything reads it (the header promises that an unexpected shape keeps the prerendered page): a 200 answer that is not a quote (a partial or
 * older answer, a proxy's reply) must never reach `offerOf` / `applyPrices`, where a missing `campaign` was a TypeError.
 */
export function isPublicPriceQuote(value: unknown): value is PublicPriceQuote {
  if (!isObject(value)) return false;
  const { campaign, lines } = value;
  return (
    typeof value['tier1_kind'] === 'string' &&
    (campaign === null || isPublicCampaign(campaign)) &&
    Array.isArray(lines) &&
    lines.every(
      (l) =>
        isObject(l) &&
        (l['pricing_tier'] === 'T1' || l['pricing_tier'] === 'T2' || l['pricing_tier'] === 'T3') &&
        isNumber(l['unit_price_eur_cents']),
    ) &&
    isNumber(value['list_subtotal_eur_cents']) &&
    isNumber(value['tier1_discount_eur_cents']) &&
    isNumber(value['gross_eur_cents'])
  );
}

async function quote(
  client: ApiClient,
  tiers: 'T1,T2,T3' | 'T2,T2,T3' | 'T2,T2',
): Promise<PublicPriceQuote | null> {
  try {
    const answer: unknown = await client.get<unknown>(apiPath`/api/v1/public/price-quote?tiers=${tiers}`);
    return isPublicPriceQuote(answer) ? answer : null;
  } catch {
    // 422 / 429 / offline: the prerendered state stays (progressive enhancement)
    return null;
  }
}

/** Requests the three carts the landing shows and fills the slots and the offer labels. */
export async function wirePrices(
  root: ParentNode = document,
  client: ApiClient = createApiClient(),
): Promise<number> {
  if (root.querySelector('[data-price]') === null) return 0;
  const [units, bundle, pair] = await Promise.all([
    quote(client, 'T1,T2,T3'),
    quote(client, 'T2,T2,T3'),
    quote(client, 'T2,T2'),
  ]);
  return applyPrices(root, { units, bundle, pair });
}
