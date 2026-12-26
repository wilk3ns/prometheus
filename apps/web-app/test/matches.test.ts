// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ReasonCode } from '@prometheus/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

// T7 M-B3 (matches): the requests the view sends (the server owns the shortlist flag and every price), the display formatting of server
// figures, the Undo toast, and the studio copy's coverage of the server's reason codes. Failing controls inline.

const calls: { method: string; path: string; body: unknown; options: unknown }[] = [];
vi.mock('../src/session/app-session', () => ({
  session: {
    api: {
      get: vi.fn(async (path: string) => {
        calls.push({ method: 'GET', path, body: undefined, options: undefined });
        return { profile_version: 1, matches: [] };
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

const row = (id: string) => ({
  match_id: `m-${id}`,
  fit_tier: 'ELIGIBLE_NOW' as const,
  match_score: 80,
  l3_boost: 0,
  reasons: [],
  action_flags: [],
  is_shortlisted: false,
  program_id: `prog-${id}`,
  program_name_en: 'CS',
  degree_level: 'BACHELOR',
  instruction_language: 'EN',
  university_id: 'u',
  university_name_en: 'Uni',
  country_iso2: 'PL',
  city_name_en: null,
  pricing_tier_code: 'T2',
  admission_season: '2027-FALL',
  tuition_annual_eur: 4000,
  app_window_close_at: '2027-07-15T21:59:00Z',
  purchase_state: 'NONE' as const,
  purchase_order_id: null,
  cart_eligible: true,
  unit_list_price_eur_cents: 7200,
  checkout_lock: null,
});

describe('matches API (server-authoritative)', () => {
  it('shortlist sends only the wanted state with a fresh Idempotency-Key per call', async () => {
    const { setShortlisted } = await import('../src/matches/api');
    await setShortlisted('m-1', true);
    await setShortlisted('m-1', true);
    expect(calls.map((c) => [c.path, c.body])).toEqual([
      ['/api/v1/matches/m-1/shortlist', { on: true }],
      ['/api/v1/matches/m-1/shortlist', { on: true }],
    ]);
    const keys = calls.map((c) => (c.options as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it('the cart quote carries programs and seasons only: never a price, a tier or a discount', async () => {
    const { quoteCart } = await import('../src/matches/api');
    await quoteCart([row('a'), row('b')]);
    expect(calls[0]?.body).toEqual({
      kind: 'CART',
      items: [
        { program_id: 'prog-a', admission_season: '2027-FALL' },
        { program_id: 'prog-b', admission_season: '2027-FALL' },
      ],
    });
    // failing control: a client-side figure would show up in the body
    expect(JSON.stringify(calls[0]?.body)).not.toMatch(/price|cents|tier|discount|4000/);
  });
});

describe('display formatting of server figures', () => {
  it('fees the mockup way (fmtEur: toFixed(2) in every language); tuition grouped', async () => {
    const { eur, wholeEur } = await import('../src/matches/format');
    expect(eur(9100)).toBe('€91.00');
    expect(eur(21510)).toBe('€215.10');
    expect(wholeEur(11040)).toBe('€11,040');
  });

  it('initials and UTC dates (a deadline instant never shifts a day with the viewer zone)', async () => {
    const { initials, longDate } = await import('../src/matches/format');
    expect(initials('Warsaw University of Technology')).toBe('WT');
    expect(initials('Politecnico')).toBe('PO');
    expect(longDate('en', '2027-07-15T23:30:00Z')).toBe('July 15, 2027');
  });
});

describe('Undo toast (mockup showToast with undoCallback)', () => {
  it('runs the reversal once and closes; a newer toast drops the older Undo', async () => {
    const { showToast, toast, toastUndo, undoToast } = await import('../src/toast');
    const undo = vi.fn();
    showToast('Removed', undo);
    expect(toastUndo.value).not.toBeNull();
    undoToast();
    undoToast();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(toast.value).toBeNull();
    const stale = vi.fn();
    showToast('Removed A', stale);
    showToast('Added B');
    expect(toastUndo.value).toBeNull();
    undoToast();
    expect(stale).not.toHaveBeenCalled();
  });
});

describe('matches copy', () => {
  it('every server reason code has a line in az, ru and en; ru plurals follow CLDR', async () => {
    const { MATCHES_COPY } = await import('../src/matches/copy');
    for (const locale of ['az', 'ru', 'en'] as const)
      for (const code of ReasonCode.options)
        expect(MATCHES_COPY[locale].reasons[code], `${locale} ${code}`).toMatch(/\S/);
    const programs = MATCHES_COPY.ru.programs;
    expect([1, 2, 5, 21, 22, 25].map(programs)).toEqual([
      '1 программа',
      '2 программы',
      '5 программ',
      '21 программа',
      '22 программы',
      '25 программ',
    ]);
    expect(MATCHES_COPY.en.programs(1)).toBe('1 program');
    expect(MATCHES_COPY.en.programs(3)).toBe('3 programs');
  });
});
