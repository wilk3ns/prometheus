// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { ComponentChildren } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiProblemError } from '@prometheus/api-client';
import { VendorStepError } from '../src/adapters/types';
import {
  CREATE_ATTEMPTS,
  createWithRetry,
  repeatAfterSeconds,
  RETRY_JITTER_MS,
} from '../src/checkout/create-attempt';
import { CHECKOUT_COPY } from '../src/checkout/copy';

type Responder = (method: string, path: string, body: unknown) => unknown;
const calls: { method: string; path: string; body: unknown; options?: unknown }[] = [];
let respond: Responder = () => ({});
let orderStatus: Record<string, string> = {};
let ordersList: unknown = { current_open_order_id: null, orders: [] };

vi.mock('../src/session/app-session', () => ({
  session: {
    account: { value: { applicantId: 'a-1' }, subscribe: () => () => undefined },
    status: { value: 'signed_in', peek: () => 'signed_in', subscribe: () => () => undefined },
    token: { get: () => null },
    api: {
      get: vi.fn(async (path: string) => {
        calls.push({ method: 'GET', path, body: undefined });
        return respond('GET', path, undefined);
      }),
      post: vi.fn(async (path: string, body: unknown, options?: unknown) => {
        calls.push({ method: 'POST', path, body, options });
        return respond('POST', path, body);
      }),
    },
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: (props: { readonly children?: ComponentChildren; readonly id?: string }) => (
    <a id={props.id}>{props.children}</a>
  ),
  useNavigate: () => vi.fn(),
}));

const confirms: string[] = [];
let outcome: { kind: string; reason?: string } = { kind: 'unconfirmed' };
vi.mock('../src/adapters/payment', () => ({
  paymentUi: async () => ({
    mount: async () => ({
      setLocale: () => undefined,
      validate: async () => ({ ok: true }),
      confirm: async (secret: string) => {
        confirms.push(secret);
        return outcome;
      },
      reset: () => undefined,
      destroy: () => undefined,
    }),
  }),
}));

// a fresh token per ask, as Turnstile gives; `captcha.fail` = the widget could not load
const captcha = { actions: [] as string[], n: 0, fail: false };
vi.mock('../src/adapters/ports', () => ({
  vendorAdapters: async () => ({
    captcha: {
      token: async (_host: HTMLElement, _locale: string, action: string) => {
        if (captcha.fail) throw new VendorStepError('unavailable');
        captcha.actions.push(action);
        captcha.n += 1;
        return `human-${String(captcha.n)}`;
      },
    },
  }),
}));

vi.mock('../src/telemetry', () => ({ trackCheckoutStarted: () => undefined, applyPrivacy: () => undefined }));

const QUOTE = {
  quote_id: 'q-r1',
  gross_eur_cents: 13_000,
  approx_azn: 260,
  lines: [],
  tier1_kind: 'NONE',
  campaign: null,
  list_subtotal_eur_cents: 13_000,
  tier1_discount_eur_cents: 0,
  promo_discount_eur_cents: 0,
  swap_credit_used_eur_cents: 0,
  promo_credit_used_eur_cents: 0,
  vat_eur_cents: 0,
  net_eur_cents: 13_000,
  vat_block_state: null,
  official_portal_fees: { paid_separately: true, known_total_eur_cents: 0, programs_without_fee_data: 0 },
  priced_sha256: 'x'.repeat(64),
  expires_at: '2099-01-01T00:00:00.000Z',
};
const CAMPAIGN_QUOTE = {
  ...QUOTE,
  quote_id: 'q-campaign',
  gross_eur_cents: 9_100,
  tier1_kind: 'CAMPAIGN',
  tier1_discount_eur_cents: 3_900,
  campaign: {
    code: 'FOUNDING_BETA',
    label_key: 'campaign.founding_beta',
    percent: 30,
    ends_at: null,
    seat_limited: true,
  },
};
const ORDINARY_QUOTE = { ...QUOTE, quote_id: 'q-ordinary' };
let quoteNow: () => unknown = () => CAMPAIGN_QUOTE;
const TOKEN = 'B'.repeat(43);

function server(method: string, path: string): unknown {
  if (method === 'GET' && path === '/api/v1/profile')
    return { status: 'PROFILE_READY', dob: '2000-01-01', full_name_latin: 'Aysel Mammadova' };
  if (method === 'GET' && path === '/api/v1/matches')
    return {
      profile_version: 1,
      matches: [
        {
          match_id: 'm-1',
          is_shortlisted: true,
          program_id: 'p-1',
          admission_season: '2027-FALL',
          university_name_en: 'University A',
          program_name_en: 'BSc A',
          country_iso2: 'PL',
          pricing_tier_code: 'T1',
        },
      ],
    };
  if (method === 'GET' && path === '/api/v1/orders') return ordersList;
  if (method === 'POST' && path.endsWith('/payment-session'))
    return {
      order_id: 'o-open',
      status: 'PENDING_PAYMENT',
      gross_eur_cents: 13_000,
      payment_intent_client_secret: 'pi_secret_resumed',
      attempts: { failed_confirms_24h: 1, max_failed_confirms_24h: 5, remaining: 4 },
    };
  if (method === 'POST' && path === '/api/v1/cart/quote') return quoteNow();
  if (method === 'POST' && path === '/api/v1/orders')
    return {
      order_id: 'o-self',
      order_ref: 'PRM-1',
      status: 'PENDING_PAYMENT',
      priced_sha256: 'x',
      gross_eur_cents: 13_000,
      payment_intent_client_secret: 'pi_secret_self',
    };
  if (method === 'POST' && path === '/api/v1/orders/parent-link')
    return {
      order_id: 'o-parent',
      share_url: `${PAY_ORIGIN_REF.value}/p/#${TOKEN}`,
      expires_at: '2099-01-01T00:00:00.000Z',
    };
  const read = /^\/api\/v1\/orders\/([^/]+)$/.exec(path);
  if (method === 'GET' && read !== null)
    return {
      order_id: read[1],
      order_ref: 'PRM-1',
      items: [],
      status: orderStatus[read[1] ?? ''] ?? 'PENDING_PAYMENT',
    };
  return {};
}
const PAY_ORIGIN_REF = { value: '' };

beforeEach(async () => {
  calls.length = 0;
  confirms.length = 0;
  orderStatus = {};
  ordersList = { current_open_order_id: null, orders: [] };
  outcome = { kind: 'unconfirmed' };
  respond = server;
  quoteNow = () => CAMPAIGN_QUOTE;
  captcha.actions.length = 0;
  captcha.n = 0;
  captcha.fail = false;
  PAY_ORIGIN_REF.value = (await import('../src/config')).payOrigin();
  // each test starts from a signed-out-and-in tab: nothing held from the previous one (N-T is what makes this possible)
  (await import('../src/forget')).forgetAll();
});
afterEach(() => {
  cleanup();
});

function wrap(children: ComponentChildren) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const posts = (path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);
const q = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector);

async function mountCheckout() {
  const { CheckoutView } = await import('../src/checkout/CheckoutView');
  const view = render(wrap(<CheckoutView />));
  await waitFor(() => expect(q(view.container, '#paySecurelyBtn')).not.toBeNull());
  return view;
}

const problem = (status: number, code: string, retryAfter?: number, extra: Record<string, unknown> = {}) =>
  new ApiProblemError(
    { type: 'about:blank', title: code, trace_id: 't', status, code, ...extra } as never,
    retryAfter,
  );
const bodies = (path: string) => posts(path).map((c) => c.body as Record<string, unknown>);
const keysOf = (path: string) =>
  posts(path).map((c) => (c.options as { idempotencyKey: string }).idempotencyKey);

async function tickAndPay(root: ParentNode) {
  for (const box of root.querySelectorAll<HTMLInputElement>('#checkoutLegalStack input[type="checkbox"]'))
    if (!box.checked) fireEvent.click(box);
  const pay = q(root, '#paySecurelyBtn') as HTMLElement;
  await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
  await act(async () => {
    fireEvent.click(pay);
  });
}
/** Answers `path` with the queued refusals first, then as the server does. */
function refuseWith(path: string, ...refusals: Error[]) {
  respond = (method, p) => {
    if (method === 'POST' && p === path) {
      const next = refusals.shift();
      if (next !== undefined) throw next;
    }
    return server(method, p);
  };
}
const ORDERS = '/api/v1/orders';
const LINK = '/api/v1/orders/parent-link';

describe('R4 Q1.1: the retry contract (createWithRetry)', () => {
  const base = { humanCheck: true, host: document.createElement('div'), locale: 'en' as const };

  it('503 + Retry-After: at most 4 sends, a fresh token for each, each wait = Retry-After + 0..1000 ms', async () => {
    const tokens: (string | undefined)[] = [];
    const waits: number[] = [];
    const draws = [0, 0.5, 0.999999];
    await expect(
      createWithRetry({
        ...base,
        signal: new AbortController().signal,
        random: () => draws.shift() ?? 0,
        pause: async (ms) => void waits.push(ms),
        send: async (token) => {
          tokens.push(token);
          throw problem(503, 'SERVICE_UNAVAILABLE', 1);
        },
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(tokens).toEqual(['human-1', 'human-2', 'human-3', 'human-4']);
    expect(tokens).toHaveLength(CREATE_ATTEMPTS);
    expect(captcha.actions).toEqual(['checkout', 'checkout', 'checkout', 'checkout']);
    expect(waits).toEqual([1000, 1500, 1999]);
    for (const ms of waits) {
      expect(ms).toBeGreaterThanOrEqual(1000);
      expect(ms).toBeLessThanOrEqual(1000 + RETRY_JITTER_MS);
    }
  });

  it('which answers are repeated: 503 with Retry-After and ORDER_CLOSING_IN_PROGRESS; nothing else (controls)', () => {
    expect(repeatAfterSeconds(problem(503, 'SERVICE_UNAVAILABLE', 3))).toBe(3);
    expect(repeatAfterSeconds(problem(409, 'ORDER_CLOSING_IN_PROGRESS', 2))).toBe(2);
    expect(repeatAfterSeconds(problem(409, 'ORDER_CLOSING_IN_PROGRESS'))).toBe(2);
    expect(repeatAfterSeconds(problem(503, 'DEPENDENCY_DEGRADED'))).toBeNull();
    expect(repeatAfterSeconds(problem(409, 'PAYMENT_IN_PROGRESS'))).toBeNull();
    expect(repeatAfterSeconds(problem(409, 'PRICE_CHANGED'))).toBeNull();
    expect(repeatAfterSeconds(problem(403, 'TURNSTILE_FAILED'))).toBeNull();
    expect(repeatAfterSeconds(problem(429, 'RATE_LIMITED', 9))).toBeNull();
    expect(repeatAfterSeconds(new TypeError('Failed to fetch'))).toBeNull();
  });

  it('no campaign on the quote: no bot check is asked and no token is sent', async () => {
    const send = vi.fn(async (token: string | undefined) => token ?? 'none');
    await expect(
      createWithRetry({ ...base, humanCheck: false, signal: new AbortController().signal, send }),
    ).resolves.toBe('none');
    expect(captcha.n).toBe(0);
  });

  it('a page that moved on during the wait sends nothing more', async () => {
    const run = new AbortController();
    const send = vi.fn(async () => {
      throw problem(503, 'SERVICE_UNAVAILABLE', 1);
    });
    await expect(
      createWithRetry({ ...base, signal: run.signal, send, pause: async () => run.abort() }),
    ).rejects.toMatchObject({ name: 'CreateStopped' });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('Pay Myself at a campaign price', () => {
  it('two "not now" answers, then the order: the button stays pending, one quote id, one key, three tokens', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      refuseWith(
        ORDERS,
        problem(503, 'SERVICE_UNAVAILABLE', 1),
        problem(409, 'ORDER_CLOSING_IN_PROGRESS', 2),
      );
      const view = await mountCheckout();
      await tickAndPay(view.container);
      await waitFor(() => expect(posts(ORDERS)).toHaveLength(1));
      const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
      expect(pay.getAttribute('aria-busy')).toBe('true');
      expect(view.container.querySelector('.payment-exec-card [role="alert"]')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5500);
      });
      await waitFor(() => expect(confirms).toEqual(['pi_secret_self']));
      expect(bodies(ORDERS).map((b) => b['turnstile_token'])).toEqual(['human-1', 'human-2', 'human-3']);
      expect(new Set(bodies(ORDERS).map((b) => b['quote_id']))).toEqual(new Set(['q-campaign']));
      expect(posts('/api/v1/cart/quote')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('after the fourth "not now": the generic retry message, the form free again, and no fifth send', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      refuseWith(ORDERS, ...Array.from({ length: 9 }, () => problem(503, 'SERVICE_UNAVAILABLE', 1)));
      const view = await mountCheckout();
      await tickAndPay(view.container);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      await waitFor(() => expect(view.container.textContent).toContain('Temporarily unavailable'));
      expect(posts(ORDERS)).toHaveLength(4);
      expect(new Set(keysOf(ORDERS)).size).toBe(1);
      expect(q(view.container, '#paySecurelyBtn')?.getAttribute('aria-busy')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('leaving the card during the wait ends the loop', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      refuseWith(ORDERS, problem(503, 'SERVICE_UNAVAILABLE', 1));
      const view = await mountCheckout();
      await tickAndPay(view.container);
      await waitFor(() => expect(posts(ORDERS)).toHaveLength(1));
      fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(posts(ORDERS)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // the server may check either first; each refusal must land in its own state whichever comes, and in any sequence
  for (const order of [
    ['TURNSTILE_FAILED', 'PRICE_CHANGED'],
    ['PRICE_CHANGED', 'TURNSTILE_FAILED'],
  ] as const)
    it(`${order.join(' then ')}: each re-quotes once and asks every confirmation again`, async () => {
      const status = { TURNSTILE_FAILED: 403, PRICE_CHANGED: 409 } as const;
      refuseWith(ORDERS, ...order.map((code) => problem(status[code], code)));
      let n = 0;
      quoteNow = () => ({ ...CAMPAIGN_QUOTE, quote_id: `q-${String((n += 1))}` });
      const view = await mountCheckout();
      for (const [i, code] of order.entries()) {
        await tickAndPay(view.container);
        await waitFor(() => expect(posts('/api/v1/cart/quote')).toHaveLength(i + 2));
        await waitFor(() =>
          expect(q(view.container, '#checkoutLegalStack')?.textContent).toContain(
            code === 'PRICE_CHANGED' ? CHECKOUT_COPY.en.priceChanged : 'We could not verify this browser',
          ),
        );
        for (const box of view.container.querySelectorAll<HTMLInputElement>('#checkoutLegalStack input'))
          expect(box.checked).toBe(false);
      }
      await tickAndPay(view.container);
      await waitFor(() => expect(confirms).toHaveLength(1));
      expect(bodies(ORDERS).map((b) => [b['quote_id'], b['turnstile_token']])).toEqual([
        ['q-1', 'human-1'],
        ['q-2', 'human-2'],
        ['q-3', 'human-3'],
      ]);
    });

  it('403 for a quote without a campaign (one started since): the new quote shows it, and the next create carries a token', async () => {
    refuseWith(ORDERS, problem(403, 'TURNSTILE_FAILED'));
    const quotes: unknown[] = [ORDINARY_QUOTE, CAMPAIGN_QUOTE];
    quoteNow = () => quotes.shift();
    const view = await mountCheckout();
    await tickAndPay(view.container);
    await waitFor(() => expect(q(view.container, '#checkoutTotalEur')?.textContent).toBe('€91.00'));
    expect(view.container.textContent).toContain(CHECKOUT_COPY.en.priceChanged); // another total: a price to review
    await tickAndPay(view.container);
    await waitFor(() => expect(posts(ORDERS)).toHaveLength(2));
    expect(bodies(ORDERS)[0]).not.toHaveProperty('turnstile_token');
    expect(bodies(ORDERS)[1]?.['turnstile_token']).toBe('human-1');
  });

  it('409 PRICE_CHANGED to the ordinary price: no seat wording, no struck-through price, no campaign line, and no token next', async () => {
    refuseWith(ORDERS, problem(409, 'PRICE_CHANGED'));
    const quotes: unknown[] = [CAMPAIGN_QUOTE, ORDINARY_QUOTE];
    quoteNow = () => quotes.shift();
    const view = await mountCheckout();
    await tickAndPay(view.container);
    await waitFor(() => expect(q(view.container, '#checkoutTotalEur')?.textContent).toBe('€130.00'));
    expect(view.container.textContent).toContain(CHECKOUT_COPY.en.priceChanged);
    expect(view.container.querySelector('[data-testid="ledger-offer-line"]')).toBeNull();
    expect(view.container.querySelector('s, del, strike')).toBeNull();
    expect(view.container.innerHTML).not.toMatch(/sold out|seat|taken|seat_cap|line-through/i);
    await tickAndPay(view.container);
    await waitFor(() => expect(posts(ORDERS)).toHaveLength(2));
    expect(bodies(ORDERS)[1]).not.toHaveProperty('turnstile_token');
  });

  it('409 PAYMENT_IN_PROGRESS: the payment-in-progress state, no retry; it ends when the server has no open order left', async () => {
    refuseWith(ORDERS, problem(409, 'PAYMENT_IN_PROGRESS'));
    ordersList = {
      current_open_order_id: 'o-other',
      orders: [{ order_id: 'o-other', kind: 'CART', items: [{ program_id: 'p-other' }] }],
    };
    const view = await mountCheckout();
    await tickAndPay(view.container);
    await waitFor(() => expect(q(view.container, '#checkoutSettling')).not.toBeNull());
    expect(q(view.container, '#paySecurelyBtn')?.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    expect(q(view.container, '#checkoutPathB #checkoutSettling')).not.toBeNull();
    expect((q(view.container, '#createParentLinkBtn') as HTMLButtonElement).disabled).toBe(true);
    ordersList = { current_open_order_id: null, orders: [] };
    await waitFor(() => expect(q(view.container, '#checkoutSettling')).toBeNull(), { timeout: 8000 });
    expect(posts(ORDERS)).toHaveLength(1);
  }, 12_000);

  it('no token can be made in this browser: said with the shared words, nothing is sent', async () => {
    captcha.fail = true;
    const view = await mountCheckout();
    await tickAndPay(view.container);
    await waitFor(() => expect(view.container.textContent).toContain('We could not verify this browser'));
    expect(posts(ORDERS)).toHaveLength(0);
    expect(posts('/api/v1/cart/quote')).toHaveLength(1);
  });

  it('a create whose answer was lost: the retry (another token, so no replay) is refused and the order it made is resumed', async () => {
    refuseWith(ORDERS, new TypeError('Failed to fetch'), problem(409, 'IDEMPOTENCY_KEY_REUSED'));
    const view = await mountCheckout();
    await tickAndPay(view.container);
    await waitFor(() => expect(view.container.textContent).toContain('Connection lost'));
    ordersList = {
      current_open_order_id: 'o-open',
      orders: [
        { order_id: 'o-open', kind: 'CART', payment_state: 'NOT_STARTED', items: [{ program_id: 'p-1' }] },
      ],
    };
    await tickAndPay(view.container);
    await waitFor(() => expect(view.container.textContent).toContain(CHECKOUT_COPY.en.resumeTitle));
    expect(new Set(keysOf(ORDERS)).size).toBe(1);
    await tickAndPay(view.container);
    await waitFor(() => expect(confirms).toEqual(['pi_secret_resumed']));
    expect(posts(ORDERS)).toHaveLength(2);
  });
});

describe('the parent link at a campaign price', () => {
  async function openParent() {
    const view = await mountCheckout();
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    return view;
  }
  const create = (root: ParentNode) => fireEvent.click(q(root, '#createParentLinkBtn') as HTMLElement);

  it('sends a fresh token per attempt and stays pending through a 503', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      refuseWith(LINK, problem(503, 'SERVICE_UNAVAILABLE', 1));
      const view = await openParent();
      create(view.container);
      await waitFor(() => expect(posts(LINK)).toHaveLength(1));
      expect((q(view.container, '#createParentLinkBtn') as HTMLButtonElement).disabled).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
      });
      await waitFor(() => expect(q(view.container, '#parentLinkDisplay')).not.toBeNull());
      expect(bodies(LINK).map((b) => b['turnstile_token'])).toEqual(['human-1', 'human-2']);
      expect(new Set(bodies(LINK).map((b) => b['quote_id'])).size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  for (const [status, code, words] of [
    [403, 'TURNSTILE_FAILED', 'We could not verify this browser'],
    [409, 'PRICE_CHANGED', CHECKOUT_COPY.en.priceChanged],
  ] as const)
    it(`${code}: re-quoted and said; nothing is minted`, async () => {
      refuseWith(LINK, problem(status, code));
      const view = await openParent();
      create(view.container);
      await waitFor(() => expect(q(view.container, '#checkoutPathB')?.textContent).toContain(words));
      expect(posts('/api/v1/cart/quote')).toHaveLength(2);
      expect(posts(LINK)).toHaveLength(1);
    });

  it('PAYMENT_IN_PROGRESS: the payment-in-progress state, no retry', async () => {
    refuseWith(LINK, problem(409, 'PAYMENT_IN_PROGRESS'));
    ordersList = {
      current_open_order_id: 'o-other',
      orders: [{ order_id: 'o-other', kind: 'CART', items: [] }],
    };
    const view = await openParent();
    create(view.container);
    await waitFor(() => expect(q(view.container, '#checkoutPathB #checkoutSettling')).not.toBeNull());
    expect(posts(LINK)).toHaveLength(1);
  });
});
