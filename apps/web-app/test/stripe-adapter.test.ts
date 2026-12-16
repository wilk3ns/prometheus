// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
// R3a HIGH / ADR-S-T7-21 for app. Pay Myself (M-B3): the student app's thin prod PaymentUiPort (adapters/prod/payment-ui.ts) over the
// shared SDK-free factory (@prometheus/ui-tokens/payment-ui), Stripe.js mocked. The same pins as pay.'s test/stripe-adapter.test.ts: load
// order (`advancedFraudSignals: false` before any `loadStripe`), the pk_test_ key gate, the Elements options, the return URL, the outcome table.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Adapter from '../src/adapters/prod/payment-ui.js';
import { PaymentUiUnavailableError, type PaymentOutcome } from '@prometheus/ui-tokens/payment-ui';

const stripe = vi.hoisted(() => {
  const calls: string[] = [];
  const element = { mount: vi.fn(), clear: vi.fn(), destroy: vi.fn() };
  const elements = {
    create: vi.fn(() => element),
    update: vi.fn(() => Promise.resolve()),
    submit: vi.fn(() => Promise.resolve({})),
  };
  const instance = {
    elements: vi.fn(() => elements),
    confirmPayment: vi.fn<(options: unknown) => Promise<unknown>>(),
  };
  const loadStripe = Object.assign(
    vi.fn((key: string) => {
      calls.push(`loadStripe ${key}`);
      return Promise.resolve(instance as unknown);
    }),
    {
      setLoadParameters: vi.fn((params: unknown) => {
        calls.push(`setLoadParameters ${JSON.stringify(params)}`);
      }),
    },
  );
  return { calls, element, elements, instance, loadStripe };
});

vi.mock('@stripe/stripe-js/pure', () => ({ loadStripe: stripe.loadStripe }));

// a type-only import is erased, so the module is still first evaluated by the dynamic import below, after the mock is in place
let adapter: typeof Adapter;

beforeAll(async () => {
  adapter = await import('../src/adapters/prod/payment-ui.js');
});

const KEY = 'pk_test_51Abc0Example';
const mountWith = (key: string | undefined, amountCents = 25920) =>
  adapter.stripePaymentUi(key).mount(document.createElement('div'), { locale: 'en', amountCents });

describe('module evaluation (U-1 / G5)', () => {
  it('turns advanced fraud signals off at import, before Stripe.js is ever loaded', () => {
    // failing control: a module that loaded Stripe first, or never called setLoadParameters, has a different first entry
    expect(stripe.calls).toEqual(['setLoadParameters {"advancedFraudSignals":false}']);
    expect(stripe.loadStripe).not.toHaveBeenCalled();
  });
});

describe('mount', () => {
  beforeEach(() => {
    stripe.loadStripe.mockClear();
    stripe.instance.elements.mockClear();
    stripe.elements.create.mockClear();
  });

  it.each([
    ['no key', undefined],
    ['an empty key', ''],
    ['a garbled key', 'garbage'],
    ['a live key', 'pk_live_51Abc0Example'],
    ['a secret key', 'sk_test_51Abc0Example'],
    ['a restricted key', 'rk_test_51Abc0Example'],
    ['a bare prefix', 'pk_test_'],
    ['a key with a space', 'pk_test_51Abc Example'],
  ])('refuses %s without ever calling loadStripe', async (_name, key) => {
    await expect(mountWith(key)).rejects.toBeInstanceOf(PaymentUiUnavailableError);
    expect(stripe.loadStripe).not.toHaveBeenCalled();
  });

  it('a test key mounts a card-only Payment Element for exactly the server amount, Link off', async () => {
    await mountWith(KEY, 25920);
    expect(stripe.loadStripe).toHaveBeenCalledWith(KEY, { locale: 'en' });
    expect(stripe.instance.elements).toHaveBeenCalledTimes(1);
    expect(stripe.instance.elements.mock.calls[0]).toEqual([
      expect.objectContaining({
        mode: 'payment',
        amount: 25920,
        currency: 'eur',
        allowedPaymentMethodTypes: ['card'],
      }),
    ]);
    expect(stripe.elements.create).toHaveBeenCalledWith('payment', {
      layout: 'tabs',
      wallets: { applePay: 'auto', googlePay: 'auto', link: 'never' },
    });
    expect(stripe.element.mount).toHaveBeenCalledTimes(1);
  });

  it('Stripe.js that does not load is "payment unavailable", never a half-mounted form', async () => {
    stripe.loadStripe.mockImplementationOnce(() => Promise.resolve(null));
    await expect(mountWith(KEY)).rejects.toBeInstanceOf(PaymentUiUnavailableError);
    stripe.loadStripe.mockImplementationOnce(() => Promise.reject(new Error('blocked')));
    await expect(mountWith(KEY)).rejects.toBeInstanceOf(PaymentUiUnavailableError);
    expect(stripe.elements.create).not.toHaveBeenCalled();
  });
});

describe('confirm', () => {
  it('confirms in place, returning to the checkout (scrubbed by boot/scrub.ts) on a bank redirect', async () => {
    stripe.instance.confirmPayment.mockResolvedValueOnce({ paymentIntent: { status: 'succeeded' } });
    const session = await mountWith(KEY);
    expect(await session.confirm('pi_1_secret_2')).toEqual({ kind: 'succeeded' });
    expect(stripe.instance.confirmPayment).toHaveBeenCalledWith({
      elements: stripe.elements,
      clientSecret: 'pi_1_secret_2',
      redirect: 'if_required',
      confirmParams: { return_url: `${location.origin}/checkout` },
    });
  });

  it('a call that throws (connection dropped after sending) is unconfirmed, never "failed"', async () => {
    stripe.instance.confirmPayment.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const session = await mountWith(KEY);
    expect(await session.confirm('pi_1_secret_2')).toEqual({ kind: 'unconfirmed' });
  });
});

/** The result shape the outcome table reads, off the adapter (the shared structural `ConfirmResultLike`; the SDK stays in adapters/prod). */
type PaymentIntentResult = Parameters<typeof Adapter.outcomeOf>[0];

const error = (fields: Record<string, string>): PaymentIntentResult =>
  ({ error: { message: 'Stripe text that is never shown', ...fields } }) as unknown as PaymentIntentResult;
const intent = (status: string): PaymentIntentResult => ({ paymentIntent: { status } });

describe('outcome table (ADR-S-T7-21)', () => {
  it.each<[string, PaymentIntentResult, PaymentOutcome]>([
    ['succeeded', intent('succeeded'), { kind: 'succeeded' }],
    ['processing', intent('processing'), { kind: 'processing' }],
    ['requires_action', intent('requires_action'), { kind: 'unconfirmed' }],
    ['an unknown status', intent('requires_capture'), { kind: 'unconfirmed' }],
    ...(
      [
        'do_not_honor',
        'insufficient_funds',
        'transaction_not_allowed',
        'generic_decline',
        'authentication_required',
      ] as const
    ).map((code): [string, PaymentIntentResult, PaymentOutcome] => [
      `decline_code ${code}`,
      error({ type: 'card_error', code: 'card_declined', decline_code: code }),
      { kind: 'declined', code },
    ]),
    [
      '{card_declined, lost_card}: the code opens the drawer',
      error({ type: 'card_error', code: 'card_declined', decline_code: 'lost_card' }),
      { kind: 'declined', code: 'card_declined' },
    ],
    [
      'code card_declined without a decline code',
      error({ type: 'card_error', code: 'card_declined' }),
      { kind: 'declined', code: 'card_declined' },
    ],
    [
      'incorrect_cvc is NOT a decline',
      error({ type: 'card_error', code: 'incorrect_cvc' }),
      { kind: 'not_completed', reason: 'card_cvc' },
    ],
    [
      'expired_card',
      error({ type: 'card_error', code: 'expired_card' }),
      { kind: 'not_completed', reason: 'card_expiry' },
    ],
    [
      'incorrect_number',
      error({ type: 'card_error', code: 'incorrect_number' }),
      { kind: 'not_completed', reason: 'card_number' },
    ],
    [
      'another card error',
      error({ type: 'card_error', code: 'processing_error' }),
      { kind: 'not_completed', reason: 'card_other' },
    ],
    [
      '3DS failed or abandoned',
      error({ type: 'invalid_request_error', code: 'payment_intent_authentication_failure' }),
      { kind: 'not_completed', reason: 'authentication' },
    ],
    [
      'an incomplete form',
      error({ type: 'validation_error', code: 'incomplete_number' }),
      { kind: 'not_completed', reason: 'validation' },
    ],
    ['a connection error', error({ type: 'api_connection_error' }), { kind: 'unconfirmed' }],
    ['a Stripe API error', error({ type: 'api_error' }), { kind: 'unconfirmed' }],
    ['a rate limit', error({ type: 'rate_limit_error' }), { kind: 'unconfirmed' }],
    [
      'an unexpected intent state',
      error({ type: 'invalid_request_error', code: 'payment_intent_unexpected_state' }),
      { kind: 'unconfirmed' },
    ],
  ])('%s', (_name, result, outcome) => {
    expect(adapter.outcomeOf(result)).toEqual(outcome);
  });
});
