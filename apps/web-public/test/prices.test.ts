import { createApiClient } from '@prometheus/api-client';
import { describe, expect, it } from 'vitest';
import { offerLabels } from '../src/mockup/offer-copy';
import {
  SEED_BETA_QUOTES,
  assertSeedFresh,
  priceTemplate,
  applyPrices,
  fillOffer,
  formatEur,
  isPublicPriceQuote,
  offerOf,
  priceTexts,
  wirePrices,
  type LandingQuotes,
  type PublicPriceQuote,
} from '../src/scripts/prices';

// The landing's price slots (founder directive 2026-12-14: prices from the server) and offer labels (founder decision 2026-12-16: the
// site launches on the Founding Beta catalogue; the card describes what the server actually prices). All or nothing, never mixed.

const line = (
  pricing_tier: 'T1' | 'T2' | 'T3',
  unit_price_eur_cents: number,
  effective_cash_eur_cents: number,
) => ({
  pricing_tier,
  unit_price_eur_cents,
  effective_cash_eur_cents,
});
/** Option C (VAT inclusive) catalogue, as apps/core answers it after the beta (49 / 72 / 95 EUR; 10% Smart Bundle from 3 apps). */
const OPTION_C: LandingQuotes = {
  units: {
    tier1_kind: 'BUNDLE_10',
    campaign: null,
    lines: [line('T1', 4900, 4410), line('T2', 7200, 6480), line('T3', 9500, 8550)],
    list_subtotal_eur_cents: 21600,
    tier1_discount_eur_cents: 2160,
    gross_eur_cents: 19440,
    approx_azn: 366,
  },
  bundle: {
    tier1_kind: 'BUNDLE_10',
    campaign: null,
    lines: [line('T2', 7200, 6480), line('T2', 7200, 6480), line('T3', 9500, 8550)],
    list_subtotal_eur_cents: 23900,
    tier1_discount_eur_cents: 2390,
    gross_eur_cents: 21510,
    approx_azn: 405,
  },
  pair: {
    tier1_kind: 'NONE',
    campaign: null,
    lines: [line('T2', 7200, 7200), line('T2', 7200, 7200)],
    list_subtotal_eur_cents: 14400,
    tier1_discount_eur_cents: 0,
    gross_eur_cents: 14400,
    approx_azn: 271,
  },
};

/** A landing fragment as index.astro renders it: the seven figure slots and the offer labels, prerendered from the beta seed. */
function mountPage(): void {
  const seed = priceTexts(SEED_BETA_QUOTES);
  const beta = offerLabels('en', 'FOUNDING_BETA');
  const sale = offerLabels('en', 'SALE');
  const bundle = offerLabels('en', 'BUNDLE_10');
  const figures = Object.entries(seed.figures).map(([slot, figure]) => {
    const element = document.createElement('strong');
    element.dataset['price'] = slot;
    element.textContent = figure;
    return element;
  });
  const labels = (['sub', 'c2Title', 'c2Azn', 'c2R3', 'c1FootR', 'c3FootR', 'footnote'] as const).map(
    (key) => {
      const element = document.createElement('span');
      element.dataset['offer'] = key;
      element.dataset['offerBeta'] = beta[key];
      element.dataset['offerSale'] = sale[key];
      element.dataset['offerBundle'] = bundle[key];
      element.textContent = fillOffer(beta[key], seed.values);
      return element;
    },
  );
  document.body.replaceChildren(...figures, ...labels);
}

const text = (selector: string): string | null | undefined => document.querySelector(selector)?.textContent;

describe('landing price slots and offer labels (GET /public/price-quote)', () => {
  it('formats server cents in the mockup notation, never rounding a figure away', () => {
    expect(formatEur(4500)).toBe('€45');
    expect(formatEur(15050)).toBe('€150.50');
    expect(formatEur(2390)).toBe('€23.90');
    expect(formatEur(5)).toBe('€0.05');
  });

  it('the prerendered state is the Founding Beta catalogue: every figure one recorded server field', () => {
    const seed = priceTexts(SEED_BETA_QUOTES);
    expect(seed.offer).toBe('FOUNDING_BETA');
    expect(seed.figures).toEqual({
      'unit:T1': '€45',
      'range:T1:T2': '€45–€65',
      'unit:T3': '€85',
      'bundle:gross': '€150.50',
      'bundle:line:T3': '€85',
      'pair:list': '€130',
      'bundle:discount': '−€64.50',
    });
    expect(seed.values).toEqual({
      pct: '30',
      azn: '283',
      t1: '€31.50',
      t2: '€45.50',
      t3: '€59.50',
      u1: '€45',
      u2: '€65',
      u3: '€85',
    });
    // no Option C figure anywhere in the prerendered state
    expect(JSON.stringify(seed)).not.toMatch(/€(49|72|95|215|144)\b/);
  });

  it('Founding Beta wording while the server applies the beta; the mockup Smart Bundle wording once it applies BUNDLE_10', () => {
    expect(offerOf(SEED_BETA_QUOTES)).toBe('FOUNDING_BETA');
    expect(offerOf(OPTION_C)).toBe('BUNDLE_10');
    mountPage();
    expect(text('[data-offer="c2R3"]')).toBe('Founding Beta −30%');
    expect(text('[data-offer="c2Azn"]')).toBe('≈ 283 AZN · 3-uni example (30% off)');
    expect(applyPrices(document, OPTION_C)).toBe(14);
    expect(text('[data-price="bundle:gross"]')).toBe('€215.10');
    expect(text('[data-price="bundle:discount"]')).toBe('−€23.90');
    expect(text('[data-offer="c2Title"]')).toBe('Smart Bundle');
    expect(text('[data-offer="c2R3"]')).toBe('10% Smart Bundle discount');
    expect(text('[data-offer="c2Azn"]')).toBe('≈ 405 AZN · 3-uni example (10% off)');
    expect(text('[data-offer="sub"]')).toBe(
      'Bundle 3+ applications for 10% off — or send a 1-tap checkout link straight to your parent.',
    );
    // and back: a beta answer restores the beta wording with the server's own figures
    expect(applyPrices(document, SEED_BETA_QUOTES)).toBe(14);
    expect(text('[data-offer="c2Title"]')).toBe('Founding Beta');
    expect(text('[data-offer="c1FootR"]')).toBe('Beta: €31.50–€45.50');
    expect(text('[data-offer="c3FootR"]')).toBe('Beta: €59.50');
    expect(text('[data-offer="footnote"]')).toBe(
      'Turkey €45 · Poland & Hungary €65 · Italy & Germany €85 · Official university portal fees are always paid directly to the university.',
    );
  });

  it('ADR-S-T7-23b: a campaign is applied iff campaign !== null; answers that do not agree on one offer keep it prerendered (controls)', () => {
    const withCampaign = (
      q: LandingQuotes,
      campaign: PublicPriceQuote['campaign'],
      tier1_kind?: string,
    ): LandingQuotes => {
      const add = (x: PublicPriceQuote | null) =>
        x === null ? null : { ...x, campaign, ...(tier1_kind === undefined ? {} : { tier1_kind }) };
      return { units: add(q.units), bundle: add(q.bundle), pair: add(q.pair) };
    };
    const campaign = (label_key: 'campaign.founding_beta' | 'campaign.sale', percent: number) => ({
      code: label_key === 'campaign.sale' ? 'SPRING_27' : 'FOUNDING_BETA',
      label_key,
      percent,
      ends_at: null,
      seat_limited: label_key !== 'campaign.sale',
    });
    expect(offerOf(SEED_BETA_QUOTES)).toBe('FOUNDING_BETA');
    expect(offerOf(OPTION_C)).toBe('BUNDLE_10');
    const sale = withCampaign(SEED_BETA_QUOTES, campaign('campaign.sale', 20));
    expect(offerOf(sale)).toBe('SALE');
    // controls: a beta at another percent, CAMPAIGN kind without a campaign, two campaigns or two percents on one page
    expect(offerOf(withCampaign(SEED_BETA_QUOTES, campaign('campaign.founding_beta', 25)))).toBeNull();
    expect(offerOf(withCampaign(SEED_BETA_QUOTES, null))).toBeNull();
    expect(offerOf({ ...sale, pair: SEED_BETA_QUOTES.pair })).toBeNull();
    const at25 = withCampaign(SEED_BETA_QUOTES, campaign('campaign.sale', 25));
    expect(offerOf({ ...sale, units: at25.units })).toBeNull();
  });

  it('a sale campaign: COPY-U1 words at the percent the server sent, and nothing of the Founding Beta left on the band', () => {
    const add = (q: PublicPriceQuote | null): PublicPriceQuote | null =>
      q === null
        ? null
        : {
            ...q,
            campaign: {
              code: 'SPRING_27',
              label_key: 'campaign.sale',
              percent: 20,
              ends_at: '2027-02-01T00:00:00.000Z',
              seat_limited: false,
            },
          };
    mountPage();
    const { units, bundle, pair } = SEED_BETA_QUOTES;
    expect(applyPrices(document, { units: add(units), bundle: add(bundle), pair: add(pair) })).toBe(14);
    expect(text('[data-offer="sub"]')).toBe('20% campaign discount on per-university service fees');
    expect(text('[data-offer="c2Title"]')).toBe('Seasonal Offer');
    expect(text('[data-offer="c2R3"]')).toBe('Seasonal Offer −20%');
    expect(text('[data-offer="c2Azn"]')).toBe('≈ 283 AZN · 3-uni example (20% off)');
    expect(text('[data-offer="c1FootR"]')).toBe('−20%: €31.50–€45.50');
    expect(document.body.textContent).not.toMatch(/beta|30%/i);
  });

  it('mixed or unknown answers rewrite NOTHING (never two catalogues on one page) — failing controls', () => {
    mountPage();
    const before = document.body.innerHTML;
    const mixed: LandingQuotes = { ...OPTION_C, bundle: SEED_BETA_QUOTES.bundle };
    expect(offerOf(mixed)).toBeNull();
    expect(applyPrices(document, mixed)).toBe(0);
    const unknown: LandingQuotes = {
      ...OPTION_C,
      bundle: { ...(OPTION_C.bundle as PublicPriceQuote), tier1_kind: 'BUNDLE_15' },
    };
    expect(applyPrices(document, unknown)).toBe(0);
    // one cart without the campaign is not the beta (never two catalogues on one page)
    const partial: LandingQuotes = {
      ...SEED_BETA_QUOTES,
      pair: { ...(SEED_BETA_QUOTES.pair as PublicPriceQuote), campaign: null },
    };
    expect(applyPrices(document, partial)).toBe(0);
    expect(applyPrices(document, { units: null, bundle: null, pair: null })).toBe(0);
    expect(document.body.innerHTML).toBe(before);
  });

  it('a label whose template needs a value the server did not send aborts the whole rewrite', () => {
    mountPage();
    const before = document.body.innerHTML;
    const { approx_azn: _dropped, ...bundleWithoutAzn } = SEED_BETA_QUOTES.bundle as PublicPriceQuote;
    const noAzn: LandingQuotes = { ...SEED_BETA_QUOTES, bundle: bundleWithoutAzn };
    expect(applyPrices(document, noAzn)).toBe(0);
    expect(document.body.innerHTML).toBe(before);
    expect(fillOffer('≈ {azn} AZN', {})).toBeNull();
  });

  it('an answer that is not a quote (partial, older, another service) keeps the prerendered page and never throws; control: the real shape is accepted', async () => {
    const real = SEED_BETA_QUOTES.bundle as PublicPriceQuote;
    expect(isPublicPriceQuote(real)).toBe(true);
    expect(isPublicPriceQuote({ ...real, campaign: null })).toBe(true);
    const { campaign: _campaign, ...noCampaign } = real;
    for (const bad of [
      noCampaign,
      { ...real, campaign: 'x' },
      { ...real, campaign: { percent: 30 } },
      { ...real, lines: 'x' },
      { ...real, lines: [{ pricing_tier: 'T9', unit_price_eur_cents: 1 }] },
      { ...real, gross_eur_cents: '15050' },
      { method: 'GET', url: '/api/v1/public/price-quote', headers: {}, body: '' },
      null,
      [],
      'quote',
    ])
      expect(isPublicPriceQuote(bad), JSON.stringify(bad)).toBe(false);
    mountPage();
    const before = document.body.innerHTML;
    const client = createApiClient({
      origin: 'http://localhost:3000',
      retryDelaysMs: [],
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ method: 'GET', url: '/x', headers: {}, body: '' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    });
    expect(await wirePrices(document, client)).toBe(0);
    expect(document.body.innerHTML).toBe(before);
  });

  it('requests exactly the three carts, same-origin; a throttled cart keeps the prerendered page as a whole', async () => {
    mountPage();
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
        const body = tiers === 'T1,T2,T3' ? OPTION_C.units : OPTION_C.bundle;
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });
    expect(await wirePrices(document, client)).toBe(0);
    expect(asked.sort()).toEqual([
      '/api/v1/public/price-quote?tiers=T1,T2,T3',
      '/api/v1/public/price-quote?tiers=T2,T2',
      '/api/v1/public/price-quote?tiers=T2,T2,T3',
    ]);
    expect(text('[data-price="unit:T1"]')).toBe('€45');
    expect(text('[data-offer="c2Title"]')).toBe('Founding Beta');
  });

  it('every locale words every offer; the bundle wording is the mockup text with only its AZN sample made a placeholder', () => {
    for (const locale of ['az', 'ru', 'en'] as const) {
      const beta = offerLabels(locale, 'FOUNDING_BETA');
      const bundle = offerLabels(locale, 'BUNDLE_10');
      expect(Object.keys(beta).sort()).toEqual(Object.keys(bundle).sort());
      expect(bundle.c2Azn).toContain('{azn}');
      for (const kind of ['FOUNDING_BETA', 'SALE'] as const) {
        const { sub, c2Azn, c2R3 } = offerLabels(locale, kind);
        for (const label of [sub, c2Azn, c2R3]) expect(label).toContain('{pct}');
        expect(c2Azn).toContain('{azn}');
        expect(c2Azn).not.toContain('10%');
      }
      for (const text of Object.values(beta)) expect(text).not.toMatch(/WhatsApp/i);
    }
  });

  it('R4a c2 H-2: product figures in running text and hero dual fields follow the same all-or-nothing swap', () => {
    mountPage();
    const control = document.createElement('p');
    const tpl = priceTemplate('Pay a simple flat fee per university, starting at €49.');
    expect(tpl).toBe('Pay a simple flat fee per university, starting at {u1}.');
    control.dataset['priceTpl'] = tpl;
    control.textContent = fillOffer(tpl, priceTexts(SEED_BETA_QUOTES).values);
    const dual = document.createElement('span');
    dual.dataset['priceTplExploring'] = priceTemplate('€95 flat fee');
    dual.dataset['priceTplReady'] = priceTemplate('€72 flat fee');
    dual.dataset['exploring'] = '€85 flat fee';
    dual.dataset['ready'] = '€65 flat fee';
    dual.textContent = '€65 flat fee';
    document.body.append(control, dual);
    expect(control.textContent).toBe('Pay a simple flat fee per university, starting at €45.');
    expect(applyPrices(document, OPTION_C)).toBe(16);
    expect(control.textContent).toBe('Pay a simple flat fee per university, starting at €49.');
    expect([dual.dataset['exploring'], dual.dataset['ready'], dual.textContent]).toEqual([
      '€95 flat fee',
      '€72 flat fee',
      '€72 flat fee',
    ]);
    // failing control: a mixed answer leaves the running text as prerendered too
    mountPage();
    document.body.append(control);
    control.textContent = 'starting at €45.';
    expect(applyPrices(document, { ...OPTION_C, bundle: SEED_BETA_QUOTES.bundle })).toBe(0);
    expect(control.textContent).toBe('starting at €45.');
  });

  it('R4a c2 M-7: in bundle mode the side feet are empty (no unbacked Option C AZN figure)', () => {
    mountPage();
    applyPrices(document, OPTION_C);
    expect(text('[data-offer="c1FootR"]')).toBe('');
    expect(text('[data-offer="c3FootR"]')).toBe('');
  });

  it('R4a c2 M-8: the build refuses a stale or ended fallback (failing controls)', () => {
    expect(() => assertSeedFresh(new Date('2026-12-20T00:00:00Z'), undefined)).not.toThrow();
    expect(() => assertSeedFresh(new Date('2027-02-01T00:00:00Z'), undefined)).toThrow(/older than/);
    expect(() => assertSeedFresh(new Date('2026-12-20T00:00:00Z'), 'ended')).toThrow(/PUBLIC_OFFER_FALLBACK/);
  });
});
