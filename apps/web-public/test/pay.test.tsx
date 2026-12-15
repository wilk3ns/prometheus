import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiProblemError, ApiTransportError, createApiClient } from '@prometheus/api-client';
import { ENTRIES, copyString } from '@prometheus/copy/strings';
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAY_BUDGET_GZ_BYTES, measurePayShell } from '../pay-budget.mjs';
import { parseOrder, type PayApi, type PayCheckoutBody, type PayOrder } from '../src/pay/api.js';
import { browserLocale } from '../src/pay/boot.js';
import { SCRUBBED_PATH, takePayCapability } from '../src/pay/capability.js';
import { clock, eur, eurAmount, secondsLeft } from '../src/pay/format.js';
import { PAY_UI } from '../src/pay/copy.js';
import { PayApp, attestationsFor } from '../src/pay/PayApp.js';
import type { PaymentOutcome, PaymentUiPort } from '@prometheus/ui-tokens/payment-ui';

const TOKEN = 'a'.repeat(21) + '_' + 'B'.repeat(21);

function fakeLocation(href: string) {
  const url = new URL(href);
  const replaced: string[] = [];
  return {
    loc: { hash: url.hash, pathname: url.pathname, search: url.search },
    hist: {
      state: null,
      replaceState: (_s: unknown, _t: string, to?: string | URL | null) => replaced.push(String(to)),
    },
    replaced,
  };
}

describe('pay capability scrub (ADR-S-T7-13)', () => {
  it('takes the fragment token of the share URL and replaces the address with the bare /p/', () => {
    const f = fakeLocation(`https://pay.prometheusedu.eu/p/#${TOKEN}`);
    expect(takePayCapability(f.loc, f.hist)).toEqual({ kind: 'token', token: TOKEN });
    expect(f.replaced).toEqual([SCRUBBED_PATH]);
  });

  it('takes the /p/<token> path form too, and drops any query', () => {
    const f = fakeLocation(`https://pay.prometheusedu.eu/p/${TOKEN}?utm_source=wa`);
    expect(takePayCapability(f.loc, f.hist)).toEqual({ kind: 'token', token: TOKEN });
    expect(f.replaced).toEqual([SCRUBBED_PATH]);
  });

  it('a malformed token is invalid (no request is made for it); a bare /p/ is missing and not rewritten', () => {
    const bad = fakeLocation('https://pay.prometheusedu.eu/p/#short');
    expect(takePayCapability(bad.loc, bad.hist)).toEqual({ kind: 'invalid' });
    expect(bad.replaced).toEqual([SCRUBBED_PATH]);
    const bare = fakeLocation('https://pay.prometheusedu.eu/p/');
    expect(takePayCapability(bare.loc, bare.hist)).toEqual({ kind: 'missing' });
    expect(bare.replaced).toEqual([]);
  });

  it('reads and scrubs a Stripe redirect return without keeping its client secret', () => {
    const f = fakeLocation(
      'https://pay.prometheusedu.eu/p/?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded',
    );
    expect(takePayCapability(f.loc, f.hist)).toEqual({ kind: 'returned', status: 'succeeded' });
    expect(f.replaced).toEqual([SCRUBBED_PATH]);
    const failed = fakeLocation('https://pay.prometheusedu.eu/p/?redirect_status=failed');
    expect(takePayCapability(failed.loc, failed.hist)).toEqual({ kind: 'returned', status: 'failed' });
  });
});

describe('money and time display (no client money maths)', () => {
  it('formats integer cents digit by digit', () => {
    expect(eurAmount(25920)).toBe('259.20');
    expect(eurAmount(5)).toBe('0.05');
    expect(eurAmount(0)).toBe('0.00');
    expect(eur(-2880)).toBe('-€28.80');
    expect(() => eurAmount(12.5)).toThrow(TypeError);
  });

  it('counts the link down calmly and never below zero', () => {
    expect(clock(85278)).toBe('23:41:18');
    expect(secondsLeft('2026-12-14T00:00:00Z', Date.parse('2026-12-14T00:00:10Z'))).toBe(0);
  });

  it('picks the first browser language pay. speaks, else az', () => {
    expect(browserLocale(['ru-RU', 'en'])).toBe('ru');
    expect(browserLocale(['de-DE', 'en-GB'])).toBe('en');
    expect(browserLocale(['tr-TR'])).toBe('az');
  });
});

function order(over: Partial<PayOrder> = {}): PayOrder {
  return {
    order_ref: 'PRM-2027-ABCDEFGHJK',
    student_full_name: 'Leyla Aliyeva',
    lines: [
      {
        program_id: 'wut:bsc-cs-networks',
        university_name: 'Warsaw University of Technology (WUT)',
        program_name: 'BSc Computer Systems & Networks',
        source_url: 'https://www.students.pw.edu.pl/index.php/How-to-Apply',
        admission_season: '2027-FALL',
        pricing_tier: 'T2',
        unit_price_eur_cents: 6500,
        discount_eur_cents: 1950,
        effective_cash_eur_cents: 4550,
      },
    ],
    totals: {
      list_subtotal_eur_cents: 13000,
      tier1_discount_eur_cents: 3900,
      promo_discount_eur_cents: 0,
      swap_credit_used_eur_cents: 0,
      promo_credit_used_eur_cents: 0,
      gross_eur_cents: 9100,
      vat_eur_cents: 0,
      net_eur_cents: 9100,
      approx_azn: 172,
      vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
    },
    priced_sha256: 'a'.repeat(64),
    vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
    requires_guardian: false,
    locale_default: 'en',
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    ...over,
  };
}

describe('the /pay/resolve answer is narrowed before money is rendered', () => {
  it('accepts the documented shape', () => {
    expect(parseOrder(JSON.parse(JSON.stringify(order()))).totals.gross_eur_cents).toBe(9100);
  });

  it('keeps an https official source only (a javascript:, http: or credentialed URL is dropped, the order still renders)', () => {
    for (const bad of ['javascript:alert(1)', 'http://uw.edu.pl/', 'https://user:pw@uw.edu.pl/', 42, null])
      expect(
        parseOrder({ ...order(), lines: [{ ...order().lines[0], source_url: bad }] }).lines[0]?.source_url,
      ).toBeNull();
  });

  it.each([
    ['a float amount', { totals: { ...order().totals, gross_eur_cents: 91.5 } }],
    ['a short hash', { priced_sha256: 'abc' }],
    ['no lines', { lines: [] }],
    ['an unknown VAT state', { vat_block_state: 'MAYBE' }],
    ['a line without any name', { lines: [{ ...order().lines[0], university_name: '', program_name: '' }] }],
  ])('refuses %s as a malformed answer', (_name, over) => {
    expect(() => parseOrder({ ...order(), ...over })).toThrow(ApiTransportError);
  });
});

describe('attestations bind the SHA-256 of the text shown, in the language shown', () => {
  it('uses the COPY-U1 hash of each key in the given locale', () => {
    const out = attestationsFor('ru', [
      'checkout.waiver.service_scope',
      'checkout.waiver.immediate_delivery',
    ]);
    expect(out).toEqual([
      {
        copy_key: 'checkout.waiver.service_scope',
        copy_sha256: ENTRIES['checkout.waiver.service_scope']?.sha256.ru,
      },
      {
        copy_key: 'checkout.waiver.immediate_delivery',
        copy_sha256: ENTRIES['checkout.waiver.immediate_delivery']?.sha256.ru,
      },
    ]);
  });
});

/** A payment port test double (the adapters are proven in the browser journey; this pins the page's own state machine). */
function fakePayments(outcome: PaymentOutcome): { port: PaymentUiPort; confirmed: string[] } {
  const confirmed: string[] = [];
  return {
    confirmed,
    port: {
      mount: () =>
        Promise.resolve({
          setLocale: () => undefined,
          validate: () => Promise.resolve({ ok: true }),
          confirm: (secret: string) => {
            confirmed.push(secret);
            return Promise.resolve(outcome);
          },
          reset: () => undefined,
          destroy: () => undefined,
        }),
    },
  };
}

function mountApp(
  api: PayApi,
  outcome: PaymentOutcome = { kind: 'succeeded' },
  ports?: () => Promise<PaymentUiPort>,
) {
  const payments = fakePayments(outcome);
  const started = vi.fn();
  render(
    <PayApp
      capability={{ kind: 'token', token: TOKEN }}
      api={api}
      client={createApiClient({ fetch: () => Promise.reject(new Error('no network')) })}
      token={() => TOKEN}
      payments={ports ?? (() => Promise.resolve(payments.port))}
      onCheckoutStarted={started}
      onLocale={() => undefined}
      onResolved={() => undefined}
      legalHref={(l, page) => `https://prometheusedu.eu/${l}/${page}/`}
      initialLocale="az"
      statusBackoffMs={[5, 5, 5, 5]}
    />,
  );
  return { payments, started };
}

async function tickAll(): Promise<void> {
  for (const box of document.querySelectorAll<HTMLInputElement>('input[data-consent]'))
    await userEvent.click(box);
}

const problem = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  new ApiProblemError({ type: 'about:blank', title: code, status, code, ...extra } as never);

describe('<PayApp />', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('renders the server totals and verbatim texts, with every confirmation unticked', async () => {
    const api: PayApi = {
      resolve: () => Promise.resolve(order()),
      checkout: vi.fn(),
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    };
    mountApp(api);
    await screen.findByText(copyString('en', 'checkout.vat.beta_notice'));
    expect(screen.getByText('€91.00')).toBeTruthy();
    expect(screen.getByText('-€39.00')).toBeTruthy();
    const boxes = document.querySelectorAll<HTMLInputElement>('input[data-consent]');
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box.checked).toBe(false);
  });

  it('a Pay tap without the confirmations sends nothing and points at the first missing box', async () => {
    const checkout = vi.fn();
    mountApp({
      resolve: () => Promise.resolve(order()),
      checkout,
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    });
    const pay = await screen.findByRole('button', { name: /Pay securely/ });
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(pay);
    await waitFor(() => expect(document.activeElement?.id).toBe('pay-checkout-waiver-service_scope'));
    expect(document.getElementById('payForgivingHelper')?.textContent).toBe(PAY_UI.en.helper);
    expect(document.getElementById('payForgivingHelper')?.hidden).toBe(false);
    expect(document.getElementById('payConsentRow1')?.classList.contains('is-amber-pulse')).toBe(true);
    expect(checkout).not.toHaveBeenCalled();
  });

  it('H-5 language round trip: waivers ticked in en -> ru -> en are unticked and Pay sends nothing (control: fresh ticks pay)', async () => {
    const checkout = vi.fn(() => Promise.resolve({ payment_intent_client_secret: 'pi_fake_secret' }));
    mountApp({
      resolve: () => Promise.resolve(order()),
      checkout,
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    });
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(document.querySelector('button[data-lang="ru"]') as HTMLElement);
    await screen.findByText(copyString('ru', 'checkout.waiver.service_scope'));
    fireEvent.click(document.querySelector('button[data-lang="en"]') as HTMLElement);
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    for (const box of document.querySelectorAll<HTMLInputElement>('input[data-consent]'))
      expect(box.checked).toBe(false);
    const pay = screen.getByRole('button', { name: /Pay securely/ });
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(pay);
    await new Promise((r) => setTimeout(r, 200));
    expect(checkout).not.toHaveBeenCalled();
    await tickAll();
    fireEvent.click(pay);
    await waitFor(() => expect(checkout).toHaveBeenCalledTimes(1));
  });

  it('pays with both attestations, the server hash and a fresh idempotency key, then shows the paid screen', async () => {
    const bodies: PayCheckoutBody[] = [];
    const api: PayApi = {
      resolve: () => Promise.resolve(order()),
      checkout: (body) => {
        bodies.push(body);
        return Promise.resolve({ payment_intent_client_secret: 'pi_fake_secret' });
      },
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    };
    const { payments, started } = mountApp(api);
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    const pay = screen.getByRole('button', { name: /Pay securely/ });
    await waitFor(() => expect(pay.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(pay);
    await screen.findByRole('heading', { name: 'Payment confirmed successfully' });
    expect(started).toHaveBeenCalledTimes(1);
    expect(payments.confirmed).toEqual(['pi_fake_secret']);
    expect(bodies[0]?.priced_sha256).toBe('a'.repeat(64));
    expect(bodies[0]?.locale).toBe('en');
    expect(bodies[0]?.attestations.map((a) => a.copy_key)).toEqual([
      'checkout.waiver.service_scope',
      'checkout.waiver.immediate_delivery',
    ]);
    expect(bodies[0]?.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(document.querySelector('[data-cta="primary"]'), 'zero Ember after payment').toBeNull();
  });

  it('a <18 order needs the guardian name, email and authorisation before anything is sent', async () => {
    const bodies: PayCheckoutBody[] = [];
    const api: PayApi = {
      resolve: () => Promise.resolve(order({ requires_guardian: true })),
      checkout: (body) => {
        bodies.push(body);
        return Promise.resolve({ payment_intent_client_secret: 'pi_fake_secret' });
      },
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    };
    mountApp(api);
    await screen.findByText(
      copyString('en', 'checkout.guardian.checkbox').replace('{student_full_name}', 'Leyla Aliyeva'),
    );
    await tickAll();
    const pay = screen.getByRole('button', { name: /Pay securely/ });
    fireEvent.click(pay);
    await waitFor(() => expect(document.activeElement?.id).toBe('pay-guardian-name'));
    expect(bodies).toHaveLength(0);
    fireEvent.input(screen.getByLabelText(copyString('en', 'checkout.guardian.name_label')), {
      target: { value: 'Rena Aliyeva' },
    });
    fireEvent.input(screen.getByLabelText(copyString('en', 'checkout.guardian.email_label')), {
      target: { value: 'rena@example.test' },
    });
    fireEvent.click(pay);
    await screen.findByRole('heading', { name: 'Payment confirmed successfully' });
    expect(bodies[0]?.guardian).toEqual({ name: 'Rena Aliyeva', email: 'rena@example.test' });
    expect(bodies[0]?.attestations.map((a) => a.copy_key)).toContain('checkout.guardian.checkbox');
  });

  it('a 409 STATE_CONFLICT re-resolves the order and asks for every confirmation again', async () => {
    const resolve = vi
      .fn<PayApi['resolve']>()
      .mockResolvedValueOnce(order())
      .mockResolvedValueOnce(order({ priced_sha256: 'b'.repeat(64) }));
    const api: PayApi = {
      resolve,
      checkout: () => Promise.reject(problem(409, 'STATE_CONFLICT')),
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    };
    mountApp(api);
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByText('The order has changed. Please review it and confirm again.');
    expect(resolve).toHaveBeenCalledTimes(2);
    for (const box of document.querySelectorAll<HTMLInputElement>('input[data-consent]'))
      expect(box.checked).toBe(false);
  });

  it('a 409 PRICE_CHANGED renders the server new totals (never a client sum) and unticks the boxes', async () => {
    const newTotals = { ...order().totals, gross_eur_cents: 9900, approx_azn: 187 };
    const api: PayApi = {
      resolve: () => Promise.resolve(order()),
      checkout: () =>
        Promise.reject(
          problem(409, 'PRICE_CHANGED', { new_totals: newTotals, new_priced_sha256: 'c'.repeat(64) }),
        ),
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    };
    mountApp(api);
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByText('€99.00');
    for (const box of document.querySelectorAll<HTMLInputElement>('input[data-consent]'))
      expect(box.checked).toBe(false);
  });

  it('a decline opens the verbatim bank drawer; a 410 is the verbatim expiry text', async () => {
    mountApp(
      {
        resolve: () => Promise.resolve(order()),
        checkout: () => Promise.resolve({ payment_intent_client_secret: 'pi_fake_secret' }),
        parentSession: () => Promise.resolve(null),
        status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
      },
      { kind: 'declined', code: 'insufficient_funds' },
    );
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByText(copyString('en', 'parent.pay.decline_tips'));
    document.body.replaceChildren();
    mountApp({
      resolve: () => Promise.reject(problem(410, 'LINK_GONE')),
      checkout: vi.fn(),
      parentSession: () => Promise.resolve(null),
      status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    });
    await screen.findByText(copyString('az', 'parent.pay.expired'));
  });

  const live: PayApi = {
    resolve: () => Promise.resolve(order()),
    checkout: () => Promise.resolve({ payment_intent_client_secret: 'pi_fake_secret' }),
    parentSession: () => Promise.resolve(null),
    status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
  };
  const payWith = async (outcome: PaymentOutcome, api: PayApi = live) => {
    mountApp(api, outcome);
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
  };
  const NOT_CHARGED = /nothing has been charged/i;

  it('R3a MED-2: an unconfirmed outcome asks the parent to check before retrying and never says nothing was charged', async () => {
    await payWith({ kind: 'unconfirmed' });
    await screen.findByText('We couldn’t confirm the payment status');
    expect(document.body.textContent).toMatch(/check your email for a receipt and your bank app/);
    expect(document.body.textContent).not.toMatch(NOT_CHARGED);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a card-data error is the generic "not accepted" state, never the bank drawer', async () => {
    await payWith({ kind: 'not_completed', reason: 'card_cvc' });
    await screen.findByText('Your card was not accepted');
    expect(screen.queryByRole('dialog'), 'the drawer stays closed').toBeNull();
    expect(document.body.textContent).not.toMatch(NOT_CHARGED);
  });

  it('an abandoned bank authentication did not go through and may be retried', async () => {
    await payWith({ kind: 'not_completed', reason: 'authentication' });
    await screen.findByText('The payment did not go through. You can try again.');
    expect(document.body.textContent).not.toMatch(NOT_CHARGED);
  });

  it('a 409 PAYMENT_IN_PROGRESS is the processing state, not "order changed", and nothing is re-offered', async () => {
    const resolve = vi.fn<PayApi['resolve']>().mockResolvedValue(order());
    await payWith(
      { kind: 'succeeded' },
      {
        ...live,
        resolve,
        checkout: () =>
          Promise.reject(
            problem(409, 'PAYMENT_IN_PROGRESS', { detail: 'a payment for this order is being processed' }),
          ),
      },
    );
    await screen.findByRole('heading', { name: 'Your payment is being confirmed' });
    expect(screen.queryByText('The order has changed. Please review it and confirm again.')).toBeNull();
    expect(screen.queryByRole('button', { name: /Pay securely/ })).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('R3a NIT: a forged ?redirect_status=succeeded return shows processing, never "payment received"', async () => {
    render(
      <PayApp
        capability={{ kind: 'returned', status: 'succeeded' }}
        api={{ resolve: vi.fn(), checkout: vi.fn(), parentSession: vi.fn(), status: vi.fn() }}
        client={createApiClient({ fetch: () => Promise.reject(new Error('no network')) })}
        token={() => ''}
        payments={() => Promise.reject(new Error('not mounted'))}
        onCheckoutStarted={vi.fn()}
        onLocale={() => undefined}
        onResolved={() => undefined}
        legalHref={(l, page) => `https://prometheusedu.eu/${l}/${page}/`}
        initialLocale="en"
      />,
    );
    await screen.findByRole('heading', { name: 'Your payment is being confirmed' });
    expect(screen.queryByText('Payment confirmed successfully')).toBeNull();
  });

  it('R3a MED-5/6: reassurance is release-pending with no refund promise; legal links open in a new tab', async () => {
    mountApp(live);
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    const reassurance = document.querySelector('[data-legal-pending="reassurance"]');
    expect(reassurance).not.toBeNull();
    for (const locale of ['az', 'ru', 'en'] as const)
      for (const row of PAY_UI[locale].reassurance) expect(`${row.title} ${row.body}`).not.toMatch(/100\s?%/);
    const links = [...document.querySelectorAll<HTMLAnchorElement>('nav a')];
    expect(links).toHaveLength(3);
    for (const link of links) {
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noopener noreferrer');
      expect(link.textContent).toContain('(opens in a new tab)');
    }
  });
});

describe('<PayApp /> T7 M-A3R contracts', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });
  const live = (over: Partial<PayApi> = {}): PayApi => ({
    resolve: () => Promise.resolve(order()),
    checkout: () => Promise.resolve({ payment_intent_client_secret: 'pi_fake_secret' }),
    parentSession: () => Promise.resolve(null),
    status: () => Promise.resolve({ state: 'OPEN', order_ref: null }),
    ...over,
  });

  it('R3a MED-4: a line shows the university, the programme and the official source (new tab), never the internal program_id', async () => {
    mountApp(live());
    await screen.findByText('Warsaw University of Technology (WUT)');
    expect(screen.getByText('BSc Computer Systems & Networks')).toBeTruthy();
    const source = document.querySelector<HTMLAnchorElement>('.official-pill-link');
    expect(source?.href).toBe('https://www.students.pw.edu.pl/index.php/How-to-Apply');
    expect(source?.target).toBe('_blank');
    expect(source?.rel).toBe('noopener noreferrer');
    expect(source?.textContent).toContain('(www.students.pw.edu.pl)');
    expect(document.body.textContent).not.toContain('wut:bsc-cs-networks');
    expect(document.querySelector('.order-uni-fee')?.textContent).toBe('€65');
  });

  it('control: a STATE_CONFLICT whose detail TEXT says PAYMENT_IN_PROGRESS is not matched (the code is the contract)', async () => {
    const resolve = vi
      .fn<PayApi['resolve']>()
      .mockResolvedValueOnce(order())
      .mockResolvedValueOnce(order({ priced_sha256: 'b'.repeat(64) }));
    mountApp(
      live({
        resolve,
        checkout: () =>
          Promise.reject(problem(409, 'STATE_CONFLICT', { detail: 'PAYMENT_IN_PROGRESS: text' })),
      }),
    );
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByText('The order has changed. Please review it and confirm again.');
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('a 410 with detail PAID is the "already paid" screen; detail EXPIRED is the verbatim expiry text', async () => {
    mountApp(live({ resolve: () => Promise.reject(problem(410, 'LINK_GONE', { detail: 'PAID' })) }));
    await screen.findByRole('heading', { name: PAY_UI.az.alreadyPaidTitle });
    expect(screen.queryByText(copyString('az', 'parent.pay.expired'))).toBeNull();
    expect(document.querySelector('[data-cta="primary"]')).toBeNull();
    document.body.replaceChildren();
    mountApp(live({ resolve: () => Promise.reject(problem(410, 'LINK_GONE', { detail: 'EXPIRED' })) }));
    await screen.findByText(copyString('az', 'parent.pay.expired'));
    expect(screen.queryByRole('heading', { name: PAY_UI.az.alreadyPaidTitle })).toBeNull();
  });

  it('processing polls /pay/status with backoff until PAID, then shows the paid screen and the Parent Pulse', async () => {
    const status = vi
      .fn<PayApi['status']>()
      .mockResolvedValueOnce({ state: 'OPEN', order_ref: 'PRM-2027-ABCDEFGHJK' })
      .mockResolvedValueOnce({ state: 'PAID', order_ref: 'PRM-2027-ABCDEFGHJK' });
    mountApp(live({ status }), { kind: 'processing' });
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByRole('heading', { name: 'Your payment is being confirmed' });
    expect(document.getElementById('parentPulseCard')).toBeNull();
    await screen.findByRole('heading', { name: 'Payment confirmed successfully' });
    expect(status).toHaveBeenCalledTimes(2);
    expect(document.getElementById('parentPulseCard')).not.toBeNull();
    expect(
      document.querySelector('#parentPulseCard [data-cta="primary"]'),
      'zero Ember on the Pulse',
    ).toBeNull();
  });

  it('succeeded shows the paid screen at once; the Pulse waits for the server to say PAID', async () => {
    const status = vi
      .fn<PayApi['status']>()
      .mockResolvedValue({ state: 'PAID', order_ref: 'PRM-2027-ABCDEFGHJK' });
    mountApp(live({ status }));
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByRole('heading', { name: 'Payment confirmed successfully' });
    await waitFor(() => expect(document.getElementById('pulseClearBtn')).not.toBeNull());
    expect(screen.getByText('PRM-2027-ABCDEFGHJK')).toBeTruthy();
  });

  it('a processing payment that ends EXPIRED is "not completed", never paid', async () => {
    mountApp(live({ status: () => Promise.resolve({ state: 'EXPIRED', order_ref: null }) }), {
      kind: 'processing',
    });
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByRole('heading', { name: PAY_UI.en.failedTitle });
    expect(screen.queryByText('Payment confirmed successfully')).toBeNull();
  });

  it('R3a NIT: "nothing has been charged" shows when the form never loaded, never after a confirmation was sent', async () => {
    mountApp(live(), { kind: 'succeeded' }, () => Promise.reject(new Error('Stripe.js unreachable')));
    await screen.findByText(PAY_UI.en.unavailableTitle);
    expect(document.body.textContent).toContain(PAY_UI.en.unavailableBody);
    document.body.replaceChildren();

    // first attempt: unconfirmed; the retry meets a changed order (409), the re-mounted form fails to load
    let mounts = 0;
    const ok = fakePayments({ kind: 'unconfirmed' }).port;
    const resolve = vi
      .fn<PayApi['resolve']>()
      .mockResolvedValueOnce(order())
      .mockResolvedValueOnce(order({ priced_sha256: 'b'.repeat(64) }));
    const checkout = vi
      .fn<PayApi['checkout']>()
      .mockResolvedValueOnce({ payment_intent_client_secret: 'pi_fake_secret' })
      .mockRejectedValueOnce(problem(409, 'STATE_CONFLICT'));
    mountApp(live({ resolve, checkout }), { kind: 'unconfirmed' }, () => {
      mounts += 1;
      return mounts === 1 ? Promise.resolve(ok) : Promise.reject(new Error('Stripe.js unreachable'));
    });
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByText(PAY_UI.en.unconfirmedTitle);
    fireEvent.click(screen.getByRole('button', { name: /Pay securely/ }));
    await screen.findByText(PAY_UI.en.unavailableTitle);
    expect(document.body.textContent).toContain(PAY_UI.en.unavailableBodyRetry);
    expect(document.body.textContent).not.toMatch(/nothing has been charged/i);
  });

  it('the decline sheet: focus moves in, Escape closes it and focus returns to the Pay button', async () => {
    mountApp(live(), { kind: 'declined', code: 'card_declined' });
    await screen.findByText(copyString('en', 'checkout.waiver.service_scope'));
    await tickAll();
    const pay = screen.getByRole('button', { name: /Pay securely/ });
    fireEvent.click(pay);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(dialog.textContent).toContain(copyString('en', 'parent.pay.decline_title'));
    expect(dialog.querySelector('[data-cta="primary"]'), 'no Ember in the sheet').toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(pay);
  });
});

describe('pay. budget gate (G4, 110 KB gzipped)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fakeDist(chunkBytes: number): string {
    const dir = mkdtempSync(join(tmpdir(), 'pay-budget-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'pay'));
    mkdirSync(join(dir, '_astro'));
    writeFileSync(
      join(dir, 'pay', 'index.html'),
      '<link rel="stylesheet" href="/_astro/a.css"><script type="module" src="/_astro/entry.js"></script>',
    );
    writeFileSync(join(dir, '_astro', 'a.css'), 'body{color:red}');
    writeFileSync(join(dir, '_astro', 'entry.js'), 'import("./boot.js");');
    // incompressible content, so the gzipped size tracks `chunkBytes`
    const noise = randomBytes(chunkBytes).toString('base64');
    writeFileSync(join(dir, '_astro', 'boot.js'), `const x=${JSON.stringify(noise)};`);
    return dir;
  }

  it('follows the entry into its dynamic imports and counts every linked asset', () => {
    const { files, totalGz } = measurePayShell(fakeDist(1_000));
    expect(files.map((f) => f.file).sort()).toEqual(['a.css', 'boot.js', 'entry.js']);
    expect(totalGz).toBeLessThan(PAY_BUDGET_GZ_BYTES);
  });

  it('failing control: a shell whose closure is over 110 KB gzipped is over budget', () => {
    expect(measurePayShell(fakeDist(150_000)).totalGz).toBeGreaterThan(PAY_BUDGET_GZ_BYTES);
  });

  it('a build without /pay/index.html fails loudly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pay-budget-'));
    dirs.push(dir);
    expect(() => measurePayShell(dir)).toThrow(/pay\/index.html/);
  });
});
