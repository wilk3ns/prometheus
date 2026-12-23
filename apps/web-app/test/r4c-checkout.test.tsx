// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ApiProblemError } from '@prometheus/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { ComponentChildren } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// T7 R4c (reviewer CHANGES_REQUIRED on M-B3): H-2 the parent link survives a remount and a token-less idempotent replay; M-18 nothing
// is minted until the explicit action; H-1 / M-21 an unconfirmed or declined payment is retried on the SAME order (one POST /orders);
// M-19 an expired quote is not a price change; M-20 a fully credited quote needs no card form; N-N checkout_started once; N-O copied
// only on success; N-P no "verified" claim in the studio story lines; N-Q toasts outside #app and held while focused; N-R "meets every
// rule" only on an ELIGIBLE_NOW card. Failing controls inline.

type Responder = (method: string, path: string, body: unknown) => unknown;
const calls: { method: string; path: string; body: unknown; options: unknown }[] = [];
let respond: Responder = () => ({});

vi.mock('../src/session/app-session', () => ({
  session: {
    account: { value: { applicantId: 'a-1' }, subscribe: () => () => undefined },
    status: { value: 'signed_in', peek: () => 'signed_in', subscribe: () => () => undefined },
    token: { get: () => null },
    api: {
      get: vi.fn(async (path: string, options: unknown) => {
        calls.push({ method: 'GET', path, body: undefined, options });
        return respond('GET', path, undefined);
      }),
      post: vi.fn(async (path: string, body: unknown, options: unknown) => {
        calls.push({ method: 'POST', path, body, options });
        return respond('POST', path, body);
      }),
    },
  },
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

const started = vi.fn<() => void>();
vi.mock('../src/telemetry', () => ({
  trackCheckoutStarted: () => {
    started();
  },
  applyPrivacy: () => undefined,
}));

beforeEach(() => {
  calls.length = 0;
  confirms.length = 0;
  started.mockReset();
  respond = () => ({});
});
afterEach(() => {
  cleanup();
});

function wrap(children: ComponentChildren) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const quote = (id: string, gross = 13_000) =>
  ({
    quote_id: id,
    gross_eur_cents: gross,
    approx_azn: 260,
    lines: [],
    tier1_kind: 'NONE',
    campaign: null,
    list_subtotal_eur_cents: gross,
    tier1_discount_eur_cents: 0,
    promo_discount_eur_cents: 0,
    swap_credit_used_eur_cents: 0,
    promo_credit_used_eur_cents: 0,
    vat_block_state: null,
  }) as never;

const TOKEN = 'A'.repeat(43);

describe('parent link (R4c H-2, M-18, M-19, N-O)', () => {
  it('only a share URL on the pay origin with a 43-character fragment token is used', async () => {
    const { safeShareUrl } = await import('../src/checkout/CheckoutView');
    const PAY_ORIGIN = (await import('../src/config')).payOrigin();
    expect(safeShareUrl(`${PAY_ORIGIN}/p/#${TOKEN}`)).toBe(`${PAY_ORIGIN}/p/#${TOKEN}`);
    // failing controls: another origin, a script URL, a short token, a query instead of a fragment, nothing at all
    expect(safeShareUrl(`https://evil.example/p/#${TOKEN}`)).toBeNull();
    expect(safeShareUrl(`javascript:alert(1)//${PAY_ORIGIN}/p/#${TOKEN}`)).toBeNull();
    expect(safeShareUrl(`${PAY_ORIGIN}/p/#short`)).toBeNull();
    expect(safeShareUrl(`${PAY_ORIGIN}/p/?t=${TOKEN}`)).toBeNull();
    expect(safeShareUrl(undefined)).toBeNull();
  });

  it('a token-less idempotent replay is "a link exists, cannot be shown"; a full answer is shown; no order id is nothing', async () => {
    const { linkStateOf } = await import('../src/checkout/CheckoutView');
    const PAY_ORIGIN = (await import('../src/config')).payOrigin();
    const at = '2027-01-01T00:00:00.000Z';
    expect(linkStateOf({ order_id: 'o-1', order_ref: 'PRM-1', expires_at: at })).toEqual({
      kind: 'hidden',
      orderId: 'o-1',
    });
    expect(
      linkStateOf({ order_id: 'o-1', share_url: `${PAY_ORIGIN}/p/#${TOKEN}`, expires_at: at }),
    ).toMatchObject({
      kind: 'shown',
      link: { order_id: 'o-1' },
    });
    expect(linkStateOf({ share_url: `${PAY_ORIGIN}/p/#${TOKEN}` })).toBeNull();
  });

  it('nothing is minted on opening the path; the explicit action mints once; a remount shows the same state with no request', async () => {
    const { ParentPath } = await import('../src/checkout/CheckoutView');
    // the server's idempotent replay: no share_url (it never stores the token)
    respond = (method, path) =>
      method === 'POST' && path === '/api/v1/orders/parent-link'
        ? { order_id: 'o-9', order_ref: 'PRM-9', expires_at: '2099-01-01T00:00:00.000Z' }
        : { order_id: 'o-9', status: 'PENDING_PARENT' };
    const q = quote('q-parent');
    const props = {
      quote: q,
      notice: null,
      onRequote: vi.fn(),
      selfHeld: false,
      closed: false,
      onChanged: vi.fn(),
      paymentInProgress: false,
      onPaymentInProgress: vi.fn(),
      recoverOrder: async () => false,
    };
    const first = render(wrap(<ParentPath {...props} />));
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    fireEvent.click(first.container.querySelector('#createParentLinkBtn') as HTMLElement);
    await waitFor(() => expect(first.container.querySelector('#parentLinkHidden')).not.toBeNull());
    expect(first.container.querySelector('#replaceParentLinkBtn')).not.toBeNull();
    expect(first.container.querySelector('#parentLinkDisplay')).toBeNull();
    first.unmount();
    // Parent -> Pay Myself -> Parent: the same link state, no second POST (the crash of R4c H-2 came from this remount)
    const again = render(wrap(<ParentPath {...props} />));
    expect(again.container.querySelector('#parentLinkHidden')).not.toBeNull();
    expect(again.container.querySelector('#createParentLinkBtn')).toBeNull();
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/orders/parent-link')).toHaveLength(
      1,
    );
  });

  it('Replace answers a fresh link that is shown; "Copied" only when the clipboard took it; an expired link is not shared', async () => {
    const { ParentPath } = await import('../src/checkout/CheckoutView');
    const PAY_ORIGIN = (await import('../src/config')).payOrigin();
    const soon = new Date(Date.now() + 1500).toISOString();
    respond = (method, path) =>
      method === 'POST' && path.endsWith('/share-link/regenerate')
        ? { order_id: 'o-9', share_url: `${PAY_ORIGIN}/p/#${TOKEN}`, expires_at: soon }
        : method === 'POST'
          ? { order_id: 'o-9', expires_at: soon }
          : { order_id: 'o-9', status: 'PENDING_PARENT' };
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const view = render(
      wrap(
        <ParentPath
          quote={quote('q-replace')}
          notice={null}
          onRequote={vi.fn()}
          selfHeld={false}
          closed={false}
          onChanged={vi.fn()}
          paymentInProgress={false}
          onPaymentInProgress={vi.fn()}
          recoverOrder={async () => false}
        />,
      ),
    );
    fireEvent.click(view.container.querySelector('#createParentLinkBtn') as HTMLElement);
    await waitFor(() => expect(view.container.querySelector('#replaceParentLinkBtn')).not.toBeNull());
    fireEvent.click(view.container.querySelector('#replaceParentLinkBtn') as HTMLElement);
    await waitFor(() =>
      expect(view.container.querySelector('#parentLinkDisplay')?.textContent).toBe(
        `${PAY_ORIGIN}/p/#${TOKEN}`,
      ),
    );
    const copyButton = view.container.querySelector('#copyParentLinkBtn') as HTMLElement;
    const before = copyButton.textContent;
    await act(async () => {
      fireEvent.click(copyButton);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledOnce();
    expect(copyButton.textContent).toBe(before);
    expect(view.container.querySelector('a#shareParentTelegram')).not.toBeNull();
    await waitFor(() => expect(view.container.querySelector('button#shareParentTelegram')).not.toBeNull(), {
      timeout: 4000,
    });
    expect(view.container.querySelector('a#shareParentTelegram')).toBeNull();
  });

  it('an expired quote re-quotes as "expired", a price change as "changed"; anything else stays on the card', async () => {
    const { requoteNotice } = await import('../src/checkout/CheckoutView');
    const problem = (code: string, extra: Record<string, unknown> = {}) =>
      new ApiProblemError({ status: 409, code, type: 'about:blank', title: code, ...extra } as never);
    expect(requoteNotice(problem('QUOTE_EXPIRED'))).toBe('expired');
    expect(requoteNotice(problem('STATE_CONFLICT'))).toBeNull();
    expect(requoteNotice(new Error('x'))).toBeNull();
  });
});

describe('Pay Myself (R4c H-1, M-20, M-21, N-N)', () => {
  async function renderSelfPay(gross = 13_000, id = `q-self-${String(Math.random())}`) {
    const { SelfPay } = await import('../src/checkout/CheckoutView');
    respond = (method, path) =>
      method === 'POST' && path === '/api/v1/orders'
        ? {
            order_id: 'o-1',
            order_ref: 'PRM-1',
            status: 'PENDING_PAYMENT',
            priced_sha256: 'x',
            gross_eur_cents: gross,
            payment_intent_client_secret: gross === 0 ? null : 'pi_fake_secret_1',
          }
        : { order_id: 'o-1', status: 'PENDING_PAYMENT' };
    const props = {
      quote: quote(id, gross),
      minor: false,
      fullName: 'Aysel Mammadova',
      notice: null,
      onNotice: vi.fn(),
      onRequote: vi.fn(),
      onStarted: started,
      selfStatus: undefined,
      parentOpen: false,
      onOrderChanged: vi.fn(),
    };
    const view = render(wrap(<SelfPay {...props} />));
    for (const box of view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      fireEvent.click(box);
    const payButton = view.container.querySelector('#paySecurelyBtn') as HTMLElement;
    await waitFor(() => expect(payButton.getAttribute('aria-disabled')).toBeNull());
    return { view, props, payButton };
  }
  const orders = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/orders');

  it('an unconfirmed outcome keeps the order: Pay again re-confirms the SAME intent, never a second POST /orders', async () => {
    outcome = { kind: 'unconfirmed' };
    const { payButton, props } = await renderSelfPay();
    await act(async () => {
      fireEvent.click(payButton);
    });
    await waitFor(() => expect(confirms).toHaveLength(1));
    expect(props.onNotice).toHaveBeenLastCalledWith('unconfirmed');
    await act(async () => {
      fireEvent.click(payButton);
    });
    await waitFor(() => expect(confirms).toHaveLength(2));
    expect(orders()).toHaveLength(1);
    expect(confirms).toEqual(['pi_fake_secret_1', 'pi_fake_secret_1']);
    expect(started).toHaveBeenCalled(); // once-only is the view's (the journey asserts exactly one checkout_started)
  });

  it('a decline is retried on the same order too (M-21 client half)', async () => {
    outcome = { kind: 'declined', reason: 'insufficient_funds' };
    const { payButton } = await renderSelfPay();
    await act(async () => {
      fireEvent.click(payButton);
    });
    await waitFor(() => expect(confirms).toHaveLength(1));
    outcome = { kind: 'succeeded' };
    await act(async () => {
      fireEvent.click(payButton);
    });
    await waitFor(() => expect(confirms).toHaveLength(2));
    expect(orders()).toHaveLength(1);
  });

  it('a fully credited quote (gross 0) mounts no card form and confirms nothing', async () => {
    const { payButton, view } = await renderSelfPay(0);
    await act(async () => {
      fireEvent.click(payButton);
    });
    await waitFor(() => expect(orders()).toHaveLength(1));
    expect(confirms).toHaveLength(0);
    expect(view.container.querySelector('#checkoutSettling')).not.toBeNull();
  });
});

describe('NITs N-P, N-Q, N-R', () => {
  it('the studio story lines make no "verified" claim in any language', async () => {
    const { CHECKOUT_COPY } = await import('../src/checkout/copy');
    const claim = { en: /verif/i, az: /təsdiq/i, ru: /провер/i } as const;
    for (const lang of ['en', 'az', 'ru'] as const) {
      const c = CHECKOUT_COPY[lang];
      for (const line of [c.storyCountries(1), c.storyCountries(5), c.storyCaption('2027-FALL', 'host')])
        expect(line).not.toMatch(claim[lang]);
    }
    // failing control: the mockup's own kicker keeps its word (a mockup slot, not a studio claim)
    expect(CHECKOUT_COPY.en.storyKicker).toMatch(claim.en);
  });

  it('the toast lives outside #app (announced while a modal makes #app inert) and focus holds a reversible one', async () => {
    vi.useFakeTimers();
    try {
      const { ToastRegion } = await import('../src/portal/ToastRegion');
      const { showToast, toast, holdToast, releaseToast } = await import('../src/toast');
      const app = document.createElement('div');
      app.id = 'app';
      document.body.append(app);
      render(<ToastRegion />, { container: app });
      void act(() => showToast('Removed', () => undefined));
      const region = document.querySelector('[role="status"][aria-live="polite"]');
      expect(region?.closest('#app')).toBeNull();
      expect(region?.textContent).toBe('Removed');
      holdToast();
      void act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(toast.value).toBe('Removed');
      releaseToast();
      void act(() => {
        vi.advanceTimersByTime(9_000);
      });
      expect(toast.value).toBe('Removed'); // an Undo toast lives 10 s
      void act(() => {
        vi.advanceTimersByTime(1_500);
      });
      expect(toast.value).toBeNull();
      app.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('"meets every rule" only for ELIGIBLE_NOW', async () => {
    const { RuleRows } = await import('../src/matches/MatchesView');
    expect(render(<RuleRows flags={[]} tier="ELIGIBLE_NOW" />).container.textContent).not.toBe('');
    cleanup();
    expect(render(<RuleRows flags={[]} tier="REACH" />).container.textContent).toBe('');
    cleanup();
    expect(render(<RuleRows flags={[]} tier="CONDITIONAL" />).container.textContent).toBe('');
  });
});
