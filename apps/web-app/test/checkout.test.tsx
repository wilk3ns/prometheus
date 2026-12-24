// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { copySha256 } from '@prometheus/copy';
import { fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

// T7 M-B3 part 2 (checkout, story): what the client sends (programs, quote ids and hashed confirmations — never a figure), the display
// helpers over server values, the consent row's never-pre-ticked contract, the outcome -> notice mapping and the story card's data and
// font order. Failing controls inline. The integrated view runs in tests/e2e-web/specs/journey/checkout.spec.ts.

const calls: { method: string; path: string; body: unknown; options: unknown }[] = [];
vi.mock('../src/session/app-session', () => ({
  session: {
    account: { value: { applicantId: 'a-1' }, subscribe: () => () => undefined },
    token: { get: () => null },
    api: {
      get: vi.fn(async (path: string) => {
        calls.push({ method: 'GET', path, body: undefined, options: undefined });
        return {};
      }),
      post: vi.fn(async (path: string, body: unknown, options: unknown) => {
        calls.push({ method: 'POST', path, body, options });
        return {};
      }),
    },
  },
}));

afterEach(() => {
  calls.length = 0;
});

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  match_id: `m-${id}`,
  fit_tier: 'ELIGIBLE_NOW' as const,
  match_score: 80,
  l3_boost: 0,
  reasons: [],
  action_flags: [],
  is_shortlisted: true,
  program_id: `prog-${id}`,
  program_name_en: 'CS',
  degree_level: 'BACHELOR',
  instruction_language: 'EN',
  university_id: `u-${id}`,
  university_name_en: `Uni ${id}`,
  country_iso2: 'PL',
  city_name_en: null,
  pricing_tier_code: 'T2',
  admission_season: '2027-FALL',
  tuition_annual_eur: 4000,
  app_window_close_at: '2027-07-15T21:59:00Z',
  ...extra,
});

describe('checkout API (server-authoritative)', () => {
  it('the order binds the quote id and the hash of each COPY-U1 text shown; no amount, no price', async () => {
    const { createOrder } = await import('../src/checkout/api');
    const { attestationsFor } = await import('../src/checkout/ConsentRow');
    const keys = ['checkout.waiver.service_scope', 'checkout.waiver.immediate_delivery'] as const;
    await createOrder({ quote_id: 'q-1', locale: 'az', attestations: attestationsFor('az', keys) }, 'idem-1');
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/orders',
      body: {
        quote_id: 'q-1',
        locale: 'az',
        attestations: keys.map((key) => ({ copy_key: key, copy_sha256: copySha256('az', key) })),
      },
      options: { idempotencyKey: 'idem-1' },
    });
    // failing control: the en text has another hash; a client-side figure would show up in the body
    expect(copySha256('en', keys[0])).not.toBe(copySha256('az', keys[0]));
    expect(JSON.stringify(calls[0]?.body)).not.toMatch(/cents|price|amount|gross/);
  });

  it('the parent link sends the quote id and the language only; the regenerate call has a fresh key', async () => {
    const { createParentLink, regenerateLink } = await import('../src/checkout/api');
    await createParentLink({ quote_id: 'q-1', locale: 'ru' }, 'k');
    await regenerateLink('o-1');
    await regenerateLink('o-1');
    expect(calls.map((c) => [c.path, c.body])).toEqual([
      ['/api/v1/orders/parent-link', { quote_id: 'q-1', locale: 'ru' }],
      ['/api/v1/orders/o-1/share-link/regenerate', undefined],
      ['/api/v1/orders/o-1/share-link/regenerate', undefined],
    ]);
    const keys = calls.slice(1).map((c) => (c.options as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });
});

describe('display helpers over server values', () => {
  it('the TTL pill is the mockup formatTtl of the seconds left, never negative', async () => {
    const { formatTtl } = await import('../src/checkout/CheckoutView');
    expect(formatTtl(23 * 3600 + 59 * 60 + 42)).toBe('⏱ 23:59:42');
    expect(formatTtl(-5)).toBe('⏱ 00:00:00');
  });

  it('the discount label is chosen by the server offer (no client percentage maths)', async () => {
    const { offerPct } = await import('../src/checkout/CheckoutView');
    const beta = {
      code: 'FOUNDING_BETA',
      label_key: 'campaign.founding_beta' as const,
      percent: 30,
      ends_at: null,
      seat_limited: true,
    };
    expect(offerPct({ tier1_kind: 'BUNDLE_10', campaign: null })).toBe(10);
    expect(offerPct({ tier1_kind: 'BUNDLE_15', campaign: null })).toBe(15);
    expect(offerPct({ tier1_kind: 'CAMPAIGN', campaign: beta })).toBeNull();
    expect(offerPct({ tier1_kind: 'NONE', campaign: null })).toBeNull();
  });

  it('ADR-S-T7-23b: a campaign is applied iff campaign !== null; its words come from label_key and percent, never a seat count', async () => {
    const { campaignLabel, campaignNote, quoteOffer } = await import('../src/checkout/offer');
    const sale = {
      code: 'SPRING_27',
      label_key: 'campaign.sale' as const,
      percent: 20,
      ends_at: null,
      seat_limited: false,
    };
    const beta = {
      code: 'FOUNDING_BETA',
      label_key: 'campaign.founding_beta' as const,
      percent: 30,
      ends_at: null,
      seat_limited: true,
    };
    expect(quoteOffer({ tier1_kind: 'CAMPAIGN', campaign: sale })).toEqual({
      kind: 'campaign',
      labelKey: 'campaign.sale',
      percent: 20,
    });
    expect(quoteOffer({ tier1_kind: 'CAMPAIGN', campaign: beta })).toEqual({
      kind: 'campaign',
      labelKey: 'campaign.founding_beta',
      percent: 30,
    });
    expect(quoteOffer({ tier1_kind: 'BUNDLE_10', campaign: null })).toEqual({ kind: 'bundle', pct: 10 });
    expect(quoteOffer({ tier1_kind: 'BUNDLE_15', campaign: null })).toEqual({ kind: 'bundle', pct: 15 });
    expect(quoteOffer({ tier1_kind: 'NONE', campaign: null })).toEqual({ kind: 'none' });
    // the words are COPY-U1's name of the campaign and the server's percent, in the language shown
    const { setLocale } = await import('../src/locale');
    const betaOffer = { kind: 'campaign', labelKey: 'campaign.founding_beta', percent: 30 } as const;
    const saleOffer = { kind: 'campaign', labelKey: 'campaign.sale', percent: 20 } as const;
    setLocale('en');
    expect(campaignLabel(betaOffer)).toBe('Founding Beta −30%');
    expect(campaignLabel(saleOffer)).toBe('Seasonal Offer −20%');
    expect(campaignNote(saleOffer)).toBe(
      'Seasonal Offer (−20%) applied to initial order; does not stack with bundle discounts or promo codes.',
    );
    setLocale('ru');
    expect(campaignLabel(saleOffer)).toBe('Сезонное предложение −20%');
    setLocale('en');
  });

  it('review F-3: a discount line always carries its offer words; a discount with no named offer is not drawn with an empty label (controls: campaign and bundle lines)', async () => {
    const { Ledger } = await import('../src/checkout/CheckoutView');
    const base = {
      quote_id: 'q-f3',
      gross_eur_cents: 10_000,
      approx_azn: 200,
      lines: [],
      list_subtotal_eur_cents: 13_000,
      tier1_discount_eur_cents: 3_000,
      promo_discount_eur_cents: 0,
      swap_credit_used_eur_cents: 0,
      promo_credit_used_eur_cents: 0,
      vat_eur_cents: 0,
      net_eur_cents: 10_000,
      vat_block_state: null,
      official_portal_fees: { paid_separately: true, known_total_eur_cents: 0, programs_without_fee_data: 0 },
      priced_sha256: 'x'.repeat(64),
      expires_at: '2099-01-01T00:00:00.000Z',
    };
    const line = (over: Record<string, unknown>) => {
      const { container, unmount } = render(<Ledger quote={{ ...base, ...over } as never} />);
      const row = container.querySelector('[data-testid="ledger-offer-line"]');
      const out = row === null ? null : (row.firstElementChild?.textContent ?? '');
      unmount();
      return out;
    };
    const sale = {
      code: 'SPRING_27',
      label_key: 'campaign.sale',
      percent: 20,
      ends_at: null,
      seat_limited: false,
    };
    expect(line({ tier1_kind: 'CAMPAIGN', campaign: sale })).toContain('Seasonal Offer (−20%)');
    expect(line({ tier1_kind: 'BUNDLE_10', campaign: null })).toContain('10%');
    // no named offer: no money line with an empty label
    expect(line({ tier1_kind: 'NONE', campaign: null })).toBeNull();
  });

  it('a payment that did not go through: card errors are "not accepted", the rest "not completed", unknown stays unconfirmed', async () => {
    const { noticeOf } = await import('../src/checkout/CheckoutView');
    expect(noticeOf({ kind: 'not_completed', reason: 'card_cvc' })).toBe('refused');
    expect(noticeOf({ kind: 'not_completed', reason: 'card_other' })).toBe('refused');
    expect(noticeOf({ kind: 'not_completed', reason: 'authentication' })).toBe('failed');
    expect(noticeOf({ kind: 'not_completed', reason: 'validation' })).toBe('failed');
    // failing control: an unknown outcome never reads as a definite failure ("nothing was charged" is never implied)
    expect(noticeOf({ kind: 'unconfirmed' })).toBe('unconfirmed');
  });
});

describe('ConsentRow (never pre-ticked; re-consent by remount)', () => {
  it('first paint is unticked, it carries data-consent and autocomplete=off, and a new key unticks it', async () => {
    const { ConsentRow } = await import('../src/checkout/ConsentRow');
    const seen: boolean[] = [];
    const view = (key: string) => (
      <ConsentRow key={key} rowId="r" id="box" variant="plain" onChange={(c) => seen.push(c)}>
        text
      </ConsentRow>
    );
    const { container, rerender } = render(view('az:q1'));
    const box = () => container.querySelector<HTMLInputElement>('#box');
    expect(box()?.checked).toBe(false);
    expect(box()?.hasAttribute('data-consent')).toBe(true);
    expect(box()?.getAttribute('autocomplete')).toBe('off');
    fireEvent.click(box() as HTMLInputElement);
    expect(box()?.checked).toBe(true);
    // H-5: the mount itself reports `false` (the parent forgets any earlier instance), then the person's tick
    expect(seen).toEqual([false, true]);
    // the same key keeps the tick (control) ...
    rerender(view('az:q1'));
    expect(box()?.checked).toBe(true);
    // ... a new language or quote remounts it unticked
    rerender(view('en:q1'));
    expect(box()?.checked).toBe(false);
    expect(seen).toEqual([false, true, false]); // the new instance reports unticked
  });
});

describe('story card', () => {
  it('counts the server rows: distinct eligible universities, scholarship paths, €0 tuition, countries, the season', async () => {
    const { storyFacts } = await import('../src/checkout/story');
    const facts = storyFacts([
      row('a', { university_id: 'u-1' }),
      row('b', { university_id: 'u-1' }),
      row('c', {
        fit_tier: 'CONDITIONAL',
        country_iso2: 'IT',
        tuition_annual_eur: 0,
        reasons: [{ code: 'SCHOLARSHIP_DEPENDENT' }],
      }),
    ] as never);
    expect(facts).toEqual({
      season: '2027-FALL',
      eligible: 1,
      universities: 2,
      scholarships: 1,
      zeroTuition: 1,
      countries: 2,
    });
  });

  it('loads every self-hosted face before the first stroke, draws 1080x1920 from token colours only', async () => {
    const { drawStory } = await import('../src/checkout/story');
    const order: string[] = [];
    const fills: string[] = [];
    const ctx = {
      set fillStyle(v: string) {
        fills.push(v);
      },
      font: '',
      fillRect: () => order.push('fillRect'),
      fillText: (t: string) => order.push(`fillText ${t}`),
      measureText: (t: string) => ({ width: t.length * 10 }),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => {
        order.push('getContext');
        return ctx;
      },
      toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['png'], { type: 'image/png' })),
    } as unknown as HTMLCanvasElement;
    const fonts = {
      load: vi.fn(async (face: string) => {
        order.push(`load ${face}`);
        return [];
      }),
    };
    const blob = await drawStory(
      { brand: 'prometheus.', kickerLine: 'K', headline: 'H', highlights: ['a', 'b'], foot: 'host · claim' },
      { multilingual: false, token: (name) => `token(${name})`, fonts, canvas },
    );
    expect(blob.type).toBe('image/png');
    expect(canvas.width).toBe(1080);
    expect(canvas.height).toBe(1920);
    const firstDraw = order.indexOf('getContext');
    expect(order.slice(0, firstDraw).every((s) => s.startsWith('load '))).toBe(true);
    expect(fonts.load).toHaveBeenCalledWith('700 64px "Plus Jakarta Sans"');
    expect(fonts.load).toHaveBeenCalledWith('700 34px "JetBrains Mono"');
    // R4c N-P: the PNG states what the preview states: the kicker given, the highlights once, and the preview's foot line (host + claim)
    const texts = order.filter((o) => o.startsWith('fillText ')).map((o) => o.slice(9));
    expect(texts).toEqual(['prometheus.', 'K', 'H', 'a', 'b', 'host · claim']);
    // failing control: a raw colour would not come from token()
    expect(fills.every((f) => f.startsWith('token(--color-'))).toBe(true);
  });
});
