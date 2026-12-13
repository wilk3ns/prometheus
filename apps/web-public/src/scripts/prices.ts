import { apiPath, createApiClient, type ApiClient } from '@prometheus/api-client';

/**
 * ENG-T7 M-A item 1 / founder directive 2026-12-14 ("prices shown must come from the server"): the landing's price figures, in the
 * mockup's own slots, from `GET /api/v1/public/price-quote` (the cart's own pricing waterfall over the catalogue price table).
 * Progressive enhancement: the prerendered page carries the mockup's figures; each slot is replaced only by a number the server
 * stated, and every failure (offline, 422 MIN_CART_2_APPS_115_EUR, 429 throttle, an unexpected shape) leaves the prerendered figure.
 * No money maths here: every figure is one server field, formatted (cents -> "€49" / "€215.10"); a sum the page needs is a request
 * for that cart (two T2 lines = `tiers=T2,T2`). Slots (`data-price` on the element whose text is the figure):
 *   unit:T1          T1 list price                 <- tiers=T1,T2,T3 lines[T1].unit_price_eur_cents   (stat "starting per application")
 *   range:T1:T2      "T1–T2" list price range      <- tiers=T1,T2,T3 lines[T1], lines[T2]             (left card pill)
 *   unit:T3          T3 list price                 <- tiers=T1,T2,T3 lines[T3]                        (right card pill)
 *   bundle:gross     Smart Bundle total            <- tiers=T2,T2,T3 gross_eur_cents                  (centre card big figure)
 *   bundle:line:T3   "1× Top EU Public" row        <- tiers=T2,T2,T3 lines[T3].unit_price_eur_cents
 *   pair:list        "2× Direct Public" row        <- tiers=T2,T2 list_subtotal_eur_cents
 *   bundle:discount  "10% Smart Bundle" row        <- tiers=T2,T2,T3 tier1_discount_eur_cents (shown as −€…)
 * The centre card's labels describe the 10% Smart Bundle: its four figures are replaced together, and only when the server priced
 * that cart as `BUNDLE_10` (during the Founding Beta the same cart is priced FOUNDING_BETA, which the labels do not say: the card
 * keeps its prerendered example and the mismatch is flagged upstream, never relabelled here).
 */

/** The `GET /public/price-quote` answer, as far as the landing reads it (apps/core commerce `PublicPriceQuote`; no contracts schema). */
export interface PublicPriceQuote {
  readonly tier1_kind: string;
  readonly lines: readonly {
    readonly pricing_tier: 'T1' | 'T2' | 'T3';
    readonly unit_price_eur_cents: number;
  }[];
  readonly list_subtotal_eur_cents: number;
  readonly tier1_discount_eur_cents: number;
  readonly gross_eur_cents: number;
}

export interface LandingQuotes {
  /** tiers=T1,T2,T3 */
  readonly units: PublicPriceQuote | null;
  /** tiers=T2,T2,T3 */
  readonly bundle: PublicPriceQuote | null;
  /** tiers=T2,T2 */
  readonly pair: PublicPriceQuote | null;
}

const isCents = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** `4900` -> `€49`, `21510` -> `€215.10` (the mockup's own notation; the euro sign before the figure in every locale). */
export function formatEur(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const rest = cents % 100;
  return rest === 0 ? `€${String(whole)}` : `€${String(whole)}.${String(rest).padStart(2, '0')}`;
}

function unit(quote: PublicPriceQuote | null, tier: 'T1' | 'T2' | 'T3'): number | null {
  const line = quote?.lines.find((l) => l.pricing_tier === tier);
  return line !== undefined && isCents(line.unit_price_eur_cents) ? line.unit_price_eur_cents : null;
}

/** Each slot's server text, or `null` to keep the prerendered figure. */
export function priceTexts(quotes: LandingQuotes): Readonly<Record<string, string | null>> {
  const t1 = unit(quotes.units, 'T1');
  const t2 = unit(quotes.units, 'T2');
  const t3 = unit(quotes.units, 'T3');
  const bundle = quotes.bundle;
  const pair = quotes.pair;
  const bundleOk =
    bundle !== null &&
    bundle.tier1_kind === 'BUNDLE_10' &&
    isCents(bundle.gross_eur_cents) &&
    isCents(bundle.tier1_discount_eur_cents) &&
    unit(bundle, 'T3') !== null &&
    pair !== null &&
    isCents(pair.list_subtotal_eur_cents);
  return {
    'unit:T1': t1 === null ? null : formatEur(t1),
    'range:T1:T2': t1 === null || t2 === null ? null : `${formatEur(t1)}–${formatEur(t2)}`,
    'unit:T3': t3 === null ? null : formatEur(t3),
    'bundle:gross': bundleOk ? formatEur(bundle.gross_eur_cents) : null,
    'bundle:line:T3': bundleOk ? formatEur(unit(bundle, 'T3') ?? 0) : null,
    'pair:list': bundleOk ? formatEur(pair.list_subtotal_eur_cents) : null,
    'bundle:discount': bundleOk ? `−${formatEur(bundle.tier1_discount_eur_cents)}` : null,
  };
}

/** Writes the server figures into the page's `[data-price]` slots; a slot without a server figure keeps its prerendered text. */
export function applyPrices(root: ParentNode, quotes: LandingQuotes): number {
  const texts = priceTexts(quotes);
  let written = 0;
  for (const slot of root.querySelectorAll<HTMLElement>('[data-price]')) {
    const text = texts[slot.dataset['price'] ?? ''];
    if (text === null || text === undefined) continue;
    slot.textContent = text;
    slot.dataset['priceSource'] = 'server';
    written += 1;
  }
  return written;
}

async function quote(
  client: ApiClient,
  tiers: 'T1,T2,T3' | 'T2,T2,T3' | 'T2,T2',
): Promise<PublicPriceQuote | null> {
  try {
    return await client.get<PublicPriceQuote>(apiPath`/api/v1/public/price-quote?tiers=${tiers}`);
  } catch {
    // 422 / 429 / offline: the prerendered figure stays (progressive enhancement)
    return null;
  }
}

/** Requests the three carts the landing shows and fills the slots. */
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
