import { createApiClient } from '@prometheus/api-client';
import { describe, expect, it } from 'vitest';
import { applyPrices, formatEur, priceTexts, wirePrices, type PublicPriceQuote } from '../src/scripts/prices';

// The landing's price slots (founder directive 2026-12-14: prices from the server; progressive enhancement over the mockup figures).

const line = (pricing_tier: 'T1' | 'T2' | 'T3', unit_price_eur_cents: number) => ({
  pricing_tier,
  unit_price_eur_cents,
});
/** Option C (VAT inclusive) catalogue, as apps/core answers it (49 / 72 / 95 EUR; 10% Smart Bundle from 3 applications). */
const UNITS: PublicPriceQuote = {
  tier1_kind: 'BUNDLE_10',
  lines: [line('T1', 4900), line('T2', 7200), line('T3', 9500)],
  list_subtotal_eur_cents: 21600,
  tier1_discount_eur_cents: 2160,
  gross_eur_cents: 19440,
};
const BUNDLE: PublicPriceQuote = {
  tier1_kind: 'BUNDLE_10',
  lines: [line('T2', 7200), line('T2', 7200), line('T3', 9500)],
  list_subtotal_eur_cents: 23900,
  tier1_discount_eur_cents: 2390,
  gross_eur_cents: 21510,
};
const PAIR: PublicPriceQuote = {
  tier1_kind: 'NONE',
  lines: [line('T2', 7200), line('T2', 7200)],
  list_subtotal_eur_cents: 14400,
  tier1_discount_eur_cents: 0,
  gross_eur_cents: 14400,
};

/** The landing's seven slots with their prerendered mockup figures. */
const PRERENDERED: readonly (readonly [string, string])[] = [
  ['unit:T1', '€49'],
  ['range:T1:T2', '€49–€72'],
  ['unit:T3', '€95'],
  ['bundle:gross', '€215'],
  ['bundle:line:T3', '€95'],
  ['pair:list', '€144'],
  ['bundle:discount', '−€24'],
];

function mountSlots(): void {
  document.body.replaceChildren(
    ...PRERENDERED.map(([slot, figure]) => {
      const element = document.createElement('strong');
      element.dataset['price'] = slot;
      element.textContent = figure;
      return element;
    }),
  );
}

const text = (root: ParentNode, slot: string): string | null | undefined =>
  root.querySelector(`[data-price="${slot}"]`)?.textContent;

describe('landing price slots (GET /public/price-quote)', () => {
  it('formats server cents in the mockup notation, never rounding a figure away', () => {
    expect(formatEur(4900)).toBe('€49');
    expect(formatEur(21510)).toBe('€215.10');
    expect(formatEur(2390)).toBe('€23.90');
    expect(formatEur(5)).toBe('€0.05');
  });

  it('maps every slot to one server field', () => {
    expect(priceTexts({ units: UNITS, bundle: BUNDLE, pair: PAIR })).toEqual({
      'unit:T1': '€49',
      'range:T1:T2': '€49–€72',
      'unit:T3': '€95',
      'bundle:gross': '€215.10',
      'bundle:line:T3': '€95',
      'pair:list': '€144',
      'bundle:discount': '−€23.90',
    });
  });

  it('keeps the whole Smart Bundle card prerendered when the server did not price it as the 10% bundle (Founding Beta)', () => {
    const beta = {
      ...BUNDLE,
      tier1_kind: 'FOUNDING_BETA',
      tier1_discount_eur_cents: 6450,
      gross_eur_cents: 15050,
    };
    const texts = priceTexts({ units: { ...UNITS, tier1_kind: 'FOUNDING_BETA' }, bundle: beta, pair: PAIR });
    expect([
      texts['bundle:gross'],
      texts['bundle:line:T3'],
      texts['pair:list'],
      texts['bundle:discount'],
    ]).toEqual([null, null, null, null]);
    expect(texts['unit:T1']).toBe('€49');
  });

  it('a failed quote leaves the prerendered figures; a partial answer fills only its own slots', () => {
    mountSlots();
    expect(applyPrices(document, { units: null, bundle: null, pair: null })).toBe(0);
    expect(text(document, 'bundle:gross')).toBe('€215');
    expect(applyPrices(document, { units: UNITS, bundle: null, pair: PAIR })).toBe(3);
    expect(text(document, 'unit:T3')).toBe('€95');
    expect(text(document, 'bundle:gross')).toBe('€215');
    expect(document.querySelector('[data-price="unit:T1"]')?.getAttribute('data-price-source')).toBe(
      'server',
    );
  });

  it('requests exactly the three carts, same-origin, and keeps the fallback on 422 / 429 (no client sums)', async () => {
    mountSlots();
    const asked: string[] = [];
    const client = createApiClient({
      origin: 'http://localhost:3000',
      retryDelaysMs: [],
      fetch: (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        asked.push(decodeURIComponent(url.pathname + url.search));
        const tiers = url.searchParams.get('tiers');
        const problem = (status: number, code: string) =>
          new Response(JSON.stringify({ type: 'about:blank', title: code, status, code, trace_id: 't' }), {
            status,
            headers: { 'content-type': 'application/problem+json' },
          });
        if (tiers === 'T2,T2') return Promise.resolve(problem(429, 'RATE_LIMITED'));
        const body = tiers === 'T1,T2,T3' ? UNITS : BUNDLE;
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });
    expect(await wirePrices(document, client)).toBe(3);
    expect(asked.sort()).toEqual([
      '/api/v1/public/price-quote?tiers=T1,T2,T3',
      '/api/v1/public/price-quote?tiers=T2,T2',
      '/api/v1/public/price-quote?tiers=T2,T2,T3',
    ]);
    // the pair cart was throttled: the bundle card stays the prerendered example as a whole
    expect(text(document, 'bundle:gross')).toBe('€215');
    expect(text(document, 'range:T1:T2')).toBe('€49–€72');
  });
});
