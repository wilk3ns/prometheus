// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { ComponentChildren } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// T7 R4c cycle 2 (reviewer CHANGES_REQUIRED on 0729018): R-1 both orders of a quote are watched by the checkout view whichever payer card is
// shown, and no parent link is minted while this tab holds a confirmed self order; M-22 a server-closed path is shown closed (the link is
// not shown as live, an order never confirmed clears silently, Pay states that it closes an open parent link); N-S ticks keyed by language
// and quote; N-T in-memory payment capabilities are dropped on sign-out. Failing controls inline.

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
  if (method === 'POST' && path === '/api/v1/cart/quote') return QUOTE;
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

async function payOnce(root: ParentNode) {
  for (const box of root.querySelectorAll<HTMLInputElement>('#checkoutLegalStack input[type="checkbox"]'))
    fireEvent.click(box);
  const pay = q(root, '#paySecurelyBtn') as HTMLElement;
  await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
  await act(async () => {
    fireEvent.click(pay);
  });
  await waitFor(() => expect(confirms).toHaveLength(1));
}

describe('R-1: both orders are watched by the view, whichever payer card is shown', () => {
  it('self "unconfirmed" that actually charged -> switch to Parent: no link can be minted, the watch shows the paid panel', async () => {
    const view = await mountCheckout();
    await payOnce(view.container);
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    const create = q(view.container, '#createParentLinkBtn') as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(q(view.container, '#parentLinkBlocked')).not.toBeNull();
    fireEvent.click(create);
    // the bank settles the first payment while the Parent card is on screen
    orderStatus['o-self'] = 'PAID';
    await waitFor(() => expect(q(view.container, '#openStage4Btn')).not.toBeNull(), { timeout: 6000 });
    expect(posts('/api/v1/orders/parent-link')).toHaveLength(0);
    expect(posts('/api/v1/orders')).toHaveLength(1);
  }, 10_000);

  it('a parent PAID while the student sits on Pay Myself shows the paid panel (mirror case)', async () => {
    const view = await mountCheckout();
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    fireEvent.click(q(view.container, '#createParentLinkBtn') as HTMLElement);
    await waitFor(() => expect(q(view.container, '#parentLinkDisplay')).not.toBeNull());
    fireEvent.click(q(view.container, '#payerSelfBtn') as HTMLElement);
    orderStatus['o-parent'] = 'PAID';
    await waitFor(() => expect(q(view.container, '#openStage4Btn')).not.toBeNull(), { timeout: 6000 });
    expect(posts('/api/v1/orders')).toHaveLength(0);
  }, 10_000);

  it('control: an order the self path never confirmed does not block the parent link', async () => {
    const view = await mountCheckout();
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    const create = q(view.container, '#createParentLinkBtn') as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    expect(q(view.container, '#parentLinkBlocked')).toBeNull();
  });
});

describe('M-22: a path the server closed is shown closed', () => {
  it('with an open parent link, Pay first says it closes the link; the closed link is then not shown as live', async () => {
    const view = await mountCheckout();
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    fireEvent.click(q(view.container, '#createParentLinkBtn') as HTMLElement);
    await waitFor(() => expect(q(view.container, '#parentLinkDisplay')).not.toBeNull());
    fireEvent.click(q(view.container, '#payerSelfBtn') as HTMLElement);
    for (const box of view.container.querySelectorAll<HTMLInputElement>(
      '#checkoutLegalStack input[type="checkbox"]',
    ))
      fireEvent.click(box);
    const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
    await waitFor(() => expect(q(view.container, '#payClosesLinkNote')).not.toBeNull());
    expect(pay.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      fireEvent.click(pay);
    });
    expect(posts('/api/v1/orders')).toHaveLength(0); // failing control: Pay does nothing before the student agreed
    fireEvent.click(q(view.container, '#payClosesLinkAckBtn') as HTMLElement);
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(1));
    // the server closed the parent order when the student's own order opened (CART_EDIT)
    orderStatus['o-parent'] = 'CANCELLED';
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    await waitFor(() => expect(q(view.container, '#parentLinkClosed')).not.toBeNull(), { timeout: 6000 });
    expect(q(view.container, '#parentLinkDisplay')).toBeNull();
    expect(q(view.container, '#copyParentLinkBtn')).toBeNull();
  }, 10_000);
});

describe('N-S / N-T', () => {
  it('ticks count only for the language and quote they were given to', async () => {
    const { consentTicks } = await import('../src/checkout/CheckoutView');
    const given = { lang: 'en' as const, quoteId: 'q-1', ticks: { a: true } };
    expect(consentTicks(given, 'en', 'q-1')).toEqual({ a: true });
    // failing controls: another language, another quote
    expect(consentTicks(given, 'az', 'q-1')).toEqual({});
    expect(consentTicks(given, 'en', 'q-2')).toEqual({});
  });

  it('a language switch after ticking asks again: Pay refuses until the boxes are ticked in the new language', async () => {
    const { setLocale } = await import('../src/locale');
    setLocale('en');
    const view = await mountCheckout();
    for (const box of view.container.querySelectorAll<HTMLInputElement>(
      '#checkoutLegalStack input[type="checkbox"]',
    ))
      fireEvent.click(box);
    void act(() => setLocale('az'));
    const boxes = [
      ...view.container.querySelectorAll<HTMLInputElement>('#checkoutLegalStack input[type="checkbox"]'),
    ];
    expect(boxes.every((b) => !b.checked)).toBe(true);
    await act(async () => {
      fireEvent.click(q(view.container, '#paySecurelyBtn') as HTMLElement);
    });
    expect(posts('/api/v1/orders')).toHaveLength(0);
    expect(q(view.container, '#checkoutForgivingHelper')?.hidden).toBe(false);
    void act(() => setLocale('en'));
  });

  it('sign-out drops the held order and link: the next mount opens nothing from memory', async () => {
    const view = await mountCheckout();
    await payOnce(view.container);
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    expect((q(view.container, '#createParentLinkBtn') as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    (await import('../src/forget')).forgetAll();
    const again = await mountCheckout();
    fireEvent.click(q(again.container, '#payerParentBtn') as HTMLElement);
    expect((q(again.container, '#createParentLinkBtn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('sign-out drops a held #t= upload token', async () => {
    const scrub = await import('../src/boot/scrub');
    expect(typeof scrub.dropCaptured).toBe('function');
    scrub.dropCaptured();
    expect(scrub.holdsCaptured('vaultToken')).toBe(false);
  });
});

const openOrder = (payment_state: string, extra: Record<string, unknown> = {}) => ({
  order_id: 'o-open',
  order_ref: 'PRM-2027-ABCDEFGHJK',
  kind: 'CART',
  status: payment_state === 'AWAITING_PARENT' ? 'PENDING_PARENT' : 'PENDING_PAYMENT',
  is_open: true,
  payment_state,
  paid_by_role: null,
  paid_at: null,
  items: [{ program_id: 'p-1', admission_season: '2027-FALL' }],
  parent_link: null,
  ...extra,
});

describe('H-1 restore after a reload / 3DS return (ENG-T7 M-Q GET /orders)', () => {
  it('an open self-pay order is resumed: Pay asks the SAME intent again (payment-session), never a second POST /orders', async () => {
    ordersList = { current_open_order_id: 'o-open', orders: [openOrder('DECLINED')] };
    const view = await mountCheckout();
    await waitFor(() => expect(view.container.textContent).toContain('still open'));
    for (const box of view.container.querySelectorAll<HTMLInputElement>(
      '#checkoutLegalStack input[type="checkbox"]',
    ))
      fireEvent.click(box);
    const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(confirms).toEqual(['pi_secret_resumed']));
    expect(posts('/api/v1/orders')).toHaveLength(0);
    expect(posts('/api/v1/orders/o-open/payment-session')).toHaveLength(1);
    // a confirmed restored order blocks a parent link (R-1 holds after a reload too)
    fireEvent.click(q(view.container, '#payerParentBtn') as HTMLElement);
    expect((q(view.container, '#createParentLinkBtn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('an open parent order is resumed on the parent card as "link exists" with Replace; nothing is minted', async () => {
    ordersList = { current_open_order_id: 'o-open', orders: [openOrder('AWAITING_PARENT')] };
    const { CheckoutView } = await import('../src/checkout/CheckoutView');
    const view = render(wrap(<CheckoutView />));
    await waitFor(() => expect(q(view.container, '#parentLinkHidden')).not.toBeNull());
    expect(q(view.container, '#replaceParentLinkBtn')).not.toBeNull();
    expect(posts('/api/v1/orders/parent-link')).toHaveLength(0);
  });

  it('control: an open order for ANOTHER cart is not resumed here', async () => {
    ordersList = {
      current_open_order_id: 'o-open',
      orders: [openOrder('DECLINED', { items: [{ program_id: 'p-other', admission_season: '2027-FALL' }] })],
    };
    const view = await mountCheckout();
    await act(async () => Promise.resolve());
    expect(view.container.textContent).not.toContain('still open');
  });

  it('a payment that just settled (reload after paid, shortlist cleared by the server) shows its paid panel again', async () => {
    ordersList = {
      current_open_order_id: null,
      orders: [
        openOrder('PAID', {
          is_open: false,
          status: 'PAID',
          paid_by_role: 'STUDENT',
          paid_at: new Date(Date.now() - 60_000).toISOString(),
        }),
      ],
    };
    const base = respond;
    respond = (method, path, body) =>
      method === 'GET' && path === '/api/v1/matches'
        ? { profile_version: 1, matches: [] }
        : base(method, path, body);
    const { CheckoutView } = await import('../src/checkout/CheckoutView');
    const view = render(wrap(<CheckoutView />));
    await waitFor(() => expect(q(view.container, '#orderPaidPanel')).not.toBeNull());
  });

  it('the M-Q refusal codes are said in the checkout words; others are left to the presenter', async () => {
    const { ApiProblemError } = await import('@prometheus/api-client');
    const { purchaseRefusal } = await import('../src/checkout/CheckoutView');
    const problem = (code: string, status = 409) =>
      new ApiProblemError({ status, code, type: 'x', title: code } as never);
    expect(purchaseRefusal(problem('PROGRAM_ALREADY_PURCHASED'), 'en')).toMatch(/already paid/);
    expect(purchaseRefusal(problem('PROGRAM_IN_OPEN_ORDER'), 'en')).toMatch(/open payment/);
    expect(purchaseRefusal(problem('PAYMENT_ATTEMPTS_EXHAUSTED', 429), 'en')).toMatch(/24 hours/);
    expect(purchaseRefusal(problem('STATE_CONFLICT'), 'en')).toBeNull();
    expect(purchaseRefusal(new Error('x'), 'en')).toBeNull();
  });
});

describe('M-R: an unknown PaymentIntent create outcome keeps the SAME order open (intent_state CONFIRMING)', () => {
  const confirming = (secret: string | null, state: string) => ({
    order_id: 'o-self',
    status: 'PENDING_PAYMENT',
    gross_eur_cents: 13_000,
    payment_intent_client_secret: secret,
    intent_state: state,
    attempts: { failed_confirms_24h: 0, max_failed_confirms_24h: 5, remaining: 5 },
  });

  it('awaitIntent asks payment-session of the same order until a secret arrives, and gives up after its waits', async () => {
    const { awaitIntent, INTENT_WAITS_MS } = await import('../src/checkout/CheckoutView');
    let asks = 0;
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/orders/o-self/payment-session') {
        asks += 1;
        return asks < 3 ? confirming(null, 'CONFIRMING') : confirming('pi_secret_late', 'READY');
      }
      return server(method, path);
    };
    const paused: number[] = [];
    expect(await awaitIntent('o-self', async (ms) => void paused.push(ms))).toEqual({
      secret: 'pi_secret_late',
      state: 'READY',
    });
    expect(paused).toEqual([INTENT_WAITS_MS[0], INTENT_WAITS_MS[1]]);
    // control: a server that never has the secret leaves the order CONFIRMING after every wait, nothing else is asked
    asks = -100;
    paused.length = 0;
    expect((await awaitIntent('o-self', async (ms) => void paused.push(ms))).state).toBe('CONFIRMING');
    expect(paused).toEqual([...INTENT_WAITS_MS]);
    expect(posts('/api/v1/orders')).toHaveLength(0);
  });

  it('Pay: a CONFIRMING create shows "being confirmed"; the next Pay re-asks the same order and confirms its secret; one POST /orders only', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let ready = false;
      respond = (method, path) => {
        if (method === 'POST' && path === '/api/v1/orders')
          return {
            ...confirming(null, 'CONFIRMING'),
            order_ref: 'PRM-1',
            priced_sha256: 'x',
            replaced_order_ids: [],
          };
        if (method === 'POST' && path === '/api/v1/orders/o-self/payment-session')
          return ready ? confirming('pi_secret_late', 'READY') : confirming(null, 'CONFIRMING');
        return server(method, path);
      };
      const view = await mountCheckout();
      for (const box of view.container.querySelectorAll<HTMLInputElement>(
        '#checkoutLegalStack input[type="checkbox"]',
      ))
        fireEvent.click(box);
      const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
      await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
      await act(async () => {
        fireEvent.click(pay);
        await vi.advanceTimersByTimeAsync(12_000);
      });
      await waitFor(() => expect(view.container.textContent).toContain('Your payment is being confirmed'));
      expect(confirms).toHaveLength(0); // nothing confirmed without a secret
      expect(posts('/api/v1/orders/o-self/payment-session')).toHaveLength(4);
      // control: the credit-order path (settled server-side) is NOT taken for a card order without a secret
      expect(q(view.container, '#openStage4Btn')).toBeNull();
      ready = true;
      await act(async () => {
        fireEvent.click(pay);
      });
      await waitFor(() => expect(confirms).toEqual(['pi_secret_late']));
      expect(posts('/api/v1/orders')).toHaveLength(1);
      expect(posts('/api/v1/orders/o-self/payment-session')).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('503 DEPENDENCY_DEGRADED with Retry-After is one more wait on the SAME order; without it (a definite refusal) it is not retried (control)', async () => {
    const { ApiProblemError } = await import('@prometheus/api-client');
    const { awaitIntent, degradedKind } = await import('../src/checkout/CheckoutView');
    const degraded = (retry?: number) =>
      new ApiProblemError(
        { status: 503, code: 'DEPENDENCY_DEGRADED', type: 'x', title: 'x' } as never,
        retry,
      );
    expect(degradedKind(degraded(5))).toBe('retry');
    expect(degradedKind(degraded())).toBe('closed');
    let asks = 0;
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/orders/o-self/payment-session') {
        asks += 1;
        if (asks === 1) throw degraded(5);
        return confirming('pi_secret_after_503', 'READY');
      }
      return server(method, path);
    };
    const paused: number[] = [];
    expect(await awaitIntent('o-self', async (ms) => void paused.push(ms))).toEqual({
      secret: 'pi_secret_after_503',
      state: 'READY',
    });
    expect(paused).toEqual([5000]); // the server's Retry-After, not the shorter local wait
    asks = 0;
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/orders/o-self/payment-session') {
        asks += 1;
        throw degraded();
      }
      return server(method, path);
    };
    await expect(awaitIntent('o-self', async () => undefined)).rejects.toThrow('DEPENDENCY_DEGRADED');
    expect(asks).toBe(1);
  });

  it('N-AL: a 409 IDEMPOTENCY_IN_PROGRESS on the create is not a definite answer (the key is kept); a 409 STATE_CONFLICT is (controls)', async () => {
    const { ApiProblemError } = await import('@prometheus/api-client');
    const { isUnknownCreate } = await import('../src/checkout/CheckoutView');
    const p = (status: number, code: string) =>
      new ApiProblemError({ status, code, type: 'x', title: 'x' } as never);
    expect(isUnknownCreate(p(409, 'IDEMPOTENCY_IN_PROGRESS'))).toBe(true);
    expect(isUnknownCreate(p(409, 'STATE_CONFLICT'))).toBe(false);
    expect(isUnknownCreate(p(422, 'VALIDATION_FAILED'))).toBe(false);
    expect(isUnknownCreate(new TypeError('Failed to fetch'))).toBe(true);
  });

  it('review F-4: the first Pay answered 409 IDEMPOTENCY_IN_PROGRESS -> the second Pay sends the SAME Idempotency-Key (control: after a definite 409 STATE_CONFLICT the next create is a new request)', async () => {
    const { ApiProblemError } = await import('@prometheus/api-client');
    let creates = 0;
    let first: 'IDEMPOTENCY_IN_PROGRESS' | 'STATE_CONFLICT' = 'IDEMPOTENCY_IN_PROGRESS';
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/orders') {
        creates += 1;
        if (creates === 1 || creates === 3)
          throw new ApiProblemError({ status: 409, code: first, type: 'x', title: 'x' } as never);
        throw new ApiProblemError({ status: 409, code: 'STATE_CONFLICT', type: 'x', title: 'x' } as never);
      }
      return server(method, path);
    };
    const keyOf = (i: number) =>
      (posts('/api/v1/orders')[i]?.options as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    const view = await mountCheckout();
    for (const box of view.container.querySelectorAll<HTMLInputElement>(
      '#checkoutLegalStack input[type="checkbox"]',
    ))
      fireEvent.click(box);
    const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(1));
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(2));
    expect(keyOf(1)).toBe(keyOf(0)); // still being processed: the same create, never a second order
    // control: the second answer was a definite STATE_CONFLICT, so the next create is a new request
    first = 'STATE_CONFLICT';
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(3));
    expect(keyOf(2)).not.toBe(keyOf(1));
  });

  it('N-AJ: an order create with no definite answer (503 + Retry-After) is retried with the SAME key; a definite 4xx ends it (control)', async () => {
    const { ApiProblemError } = await import('@prometheus/api-client');
    let creates = 0;
    let answer: 'unknown' | 'refused' = 'unknown';
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/orders') {
        creates += 1;
        if (creates <= 2)
          throw answer === 'unknown'
            ? new ApiProblemError(
                { status: 503, code: 'DEPENDENCY_DEGRADED', type: 'x', title: 'x' } as never,
                5,
              )
            : new ApiProblemError({ status: 422, code: 'VALIDATION_FAILED', type: 'x', title: 'x' } as never);
      }
      return server(method, path);
    };
    const keyOf = (i: number) =>
      (posts('/api/v1/orders')[i]?.options as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    const view = await mountCheckout();
    for (const box of view.container.querySelectorAll<HTMLInputElement>(
      '#checkoutLegalStack input[type="checkbox"]',
    ))
      fireEvent.click(box);
    const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(1));
    answer = 'refused';
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(2));
    expect(keyOf(1)).toBe(keyOf(0)); // the unknown create is asked again, never a second order
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(3));
    expect(keyOf(2)).not.toBe(keyOf(1)); // control: after a definite refusal the next create is a new request
  });

  it('Pay: a definite refusal (503 without Retry-After) shows the order not completed; nothing confirms and no second order is opened by itself', async () => {
    const { ApiProblemError } = await import('@prometheus/api-client');
    respond = (method, path) => {
      if (method === 'POST' && path === '/api/v1/orders')
        throw new ApiProblemError({
          status: 503,
          code: 'DEPENDENCY_DEGRADED',
          type: 'x',
          title: 'x',
        } as never);
      return server(method, path);
    };
    const view = await mountCheckout();
    for (const box of view.container.querySelectorAll<HTMLInputElement>(
      '#checkoutLegalStack input[type="checkbox"]',
    ))
      fireEvent.click(box);
    const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    await act(async () => {
      fireEvent.click(pay);
    });
    await waitFor(() => expect(view.container.textContent).toContain('The payment was not completed'));
    expect(confirms).toHaveLength(0);
    expect(posts('/api/v1/orders')).toHaveLength(1);
    expect(posts('/api/v1/orders/o-self/payment-session')).toHaveLength(0);
  });

  describe('H-5 language round trip (checkout waivers)', () => {
    it('waivers ticked in en -> az -> en are unticked and Pay sends nothing (control: fresh ticks pay)', async () => {
      const { setLocale } = await import('../src/locale');
      const view = await mountCheckout();
      const boxes = () => [
        ...view.container.querySelectorAll<HTMLInputElement>('#checkoutLegalStack input[type="checkbox"]'),
      ];
      for (const box of boxes()) fireEvent.click(box);
      await act(async () => setLocale('az'));
      await act(async () => setLocale('en'));
      for (const box of boxes()) expect(box.checked).toBe(false);
      const pay = q(view.container, '#paySecurelyBtn') as HTMLElement;
      await act(async () => {
        fireEvent.click(pay);
      });
      expect(posts('/api/v1/orders')).toHaveLength(0);
      for (const box of boxes()) fireEvent.click(box);
      await act(async () => {
        fireEvent.click(pay);
      });
      await waitFor(() => expect(posts('/api/v1/orders')).toHaveLength(1));
    });
  });
});
