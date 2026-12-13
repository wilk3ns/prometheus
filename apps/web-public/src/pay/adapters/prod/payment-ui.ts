import { loadStripe } from '@stripe/stripe-js/pure';
import type {
  Appearance,
  PaymentIntentResult,
  Stripe,
  StripeElementLocale,
  StripeElements,
  StripePaymentElement,
} from '@stripe/stripe-js';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import {
  PaymentUiUnavailableError,
  isSoftDeclineCode,
  type NotCompletedReason,
  type PaymentOutcome,
  type PaymentUiPort,
  type PaymentUiSession,
} from '../../payment-ui-port';
import { SCRUBBED_PATH } from '../../capability';

/**
 * The Stripe Payment Element adapter (ADR-S-T7-12, every deployable build). T7 runs Stripe in TEST mode only: a build whose publishable key
 * is not a `pk_test_` key cannot mount the form (going live is a T8 human gate, not a config slip).
 *
 * U-1 / G5 (zero client storage, no cookie banner): Stripe.js is loaded WITHOUT advanced fraud signals. With the default load Stripe.js sets
 * the first-party cookies `__stripe_mid` (1 year) and `__stripe_sid` (30 min) on the page's own domain and loads `m.stripe.network`; with
 * `advancedFraudSignals: false` it sets no cookie on our domain, writes no Web Storage and loads no `m.stripe.network`. The property is
 * pinned by test/stripe-adapter.test.ts (load order, key gate, options) and by the env-gated browser spec
 * tests/e2e-web/specs/stripe/pay-stripe.spec.ts (`STRIPE_TEST_PUBLISHABLE_KEY`). Stripe documents the trade-off (more card-testing risk; signals
 * inside its own Elements fields and 3DS2 device data are still collected; ADR-S-T7-21 records the compensating controls).
 * Card only, matching the server's PaymentIntent (`allowed_payment_method_types: ['card']`, ENG-T4 NEW-3).
 *
 * This statement must stay the first thing the module does: `setLoadParameters` only works before the first `loadStripe` call.
 */
loadStripe.setLoadParameters({ advancedFraudSignals: false });

/** Stripe Elements has no Azerbaijani: the parent's browser language decides (`auto`); ru and en map one to one. */
const STRIPE_LOCALE: Readonly<Record<UiLocale, StripeElementLocale>> = { az: 'auto', ru: 'ru', en: 'en' };

/** A Stripe test-mode publishable key and nothing else (`pk_live_`, `sk_`, `rk_`, an empty or garbled value are refused). */
const TEST_KEY = /^pk_test_[A-Za-z0-9]+$/;

/** Stripe card-data error codes, by the field the parent corrects (docs.stripe.com/error-codes). */
const CARD_FIELD: Readonly<Record<string, NotCompletedReason>> = {
  incorrect_number: 'card_number',
  invalid_number: 'card_number',
  incorrect_cvc: 'card_cvc',
  invalid_cvc: 'card_cvc',
  expired_card: 'card_expiry',
  invalid_expiry_month: 'card_expiry',
  invalid_expiry_year: 'card_expiry',
  invalid_expiry_month_past: 'card_expiry',
  invalid_expiry_year_past: 'card_expiry',
};

/** Stripe's codes for "the bank authentication did not complete": the intent is not charged, the parent may try again. */
const AUTHENTICATION_FAILED = new Set([
  'payment_intent_authentication_failure',
  'setup_intent_authentication_failure',
]);

/**
 * The outcome table of `confirmPayment` (ADR-S-T7-21; R3a HIGH + MED-2). Stripe's `error.message` is never shown.
 *   decline_code, else code, in SOFT_DECLINE_CODES     -> declined (the AZ bank drawer)
 *   card_error with a card-data code                   -> not_completed card_number | card_cvc | card_expiry
 *   any other card_error                               -> not_completed card_other
 *   authentication failed / abandoned                  -> not_completed authentication
 *   validation_error                                   -> not_completed validation
 *   any other error (api, connection, rate limit, ...) -> unconfirmed
 *   PaymentIntent succeeded / processing               -> succeeded / processing
 *   any other PaymentIntent status (requires_action, ...) and a thrown call -> unconfirmed
 */
export function outcomeOf(result: PaymentIntentResult): PaymentOutcome {
  if (result.error !== undefined) {
    const { type, code, decline_code: declineCode } = result.error;
    if (isSoftDeclineCode(declineCode)) return { kind: 'declined', code: declineCode };
    if (isSoftDeclineCode(code)) return { kind: 'declined', code };
    if (type === 'card_error')
      return {
        kind: 'not_completed',
        reason: (code === undefined ? undefined : CARD_FIELD[code]) ?? 'card_other',
      };
    if (code !== undefined && AUTHENTICATION_FAILED.has(code))
      return { kind: 'not_completed', reason: 'authentication' };
    if (type === 'validation_error') return { kind: 'not_completed', reason: 'validation' };
    return { kind: 'unconfirmed' };
  }
  switch (result.paymentIntent.status) {
    case 'succeeded':
      return { kind: 'succeeded' };
    case 'processing':
      return { kind: 'processing' };
    default:
      return { kind: 'unconfirmed' };
  }
}

/** Brand tokens read from the page (tokens.css): Stripe's iframes get the same palette and radius, never a hard-coded colour. */
function appearance(): Appearance {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string): string => css.getPropertyValue(name).trim();
  return {
    theme: 'stripe',
    disableAnimations: matchMedia('(prefers-reduced-motion: reduce)').matches,
    variables: {
      colorPrimary: token('--color-ink-primary'),
      colorBackground: token('--color-alabaster'),
      colorText: token('--color-ink-primary'),
      colorTextSecondary: token('--color-ink-secondary'),
      colorDanger: token('--color-crimson-600'),
      borderRadius: token('--radius-md'),
      fontSizeBase: '16px',
    },
  };
}

export function stripePaymentUi(publishableKey: string | undefined): PaymentUiPort {
  return {
    async mount(target, options): Promise<PaymentUiSession> {
      if (publishableKey === undefined || !TEST_KEY.test(publishableKey))
        throw new PaymentUiUnavailableError('this build has no Stripe test-mode publishable key');
      let stripe: Stripe | null;
      try {
        stripe = await loadStripe(publishableKey, { locale: STRIPE_LOCALE[options.locale] });
      } catch (cause) {
        throw new PaymentUiUnavailableError('Stripe.js did not load', { cause });
      }
      if (stripe === null) throw new PaymentUiUnavailableError('Stripe.js did not load');
      const elements: StripeElements = stripe.elements({
        mode: 'payment',
        amount: options.amountCents,
        currency: 'eur',
        allowedPaymentMethodTypes: ['card'],
        locale: STRIPE_LOCALE[options.locale],
        appearance: appearance(),
      });
      // no Link sign-up inside the form: it would ask a parent for a phone and email for a Stripe account (zero-PII page, SEC-02)
      const element: StripePaymentElement = elements.create('payment', {
        layout: 'tabs',
        wallets: { applePay: 'auto', googlePay: 'auto', link: 'never' },
      });
      element.mount(target);
      const ready = stripe;
      return {
        setLocale: (locale) => {
          void elements.update({ locale: STRIPE_LOCALE[locale] });
        },
        validate: async () => {
          const { error } = await elements.submit();
          return { ok: error === undefined };
        },
        confirm: async (clientSecret): Promise<PaymentOutcome> => {
          try {
            return outcomeOf(
              await ready.confirmPayment({
                elements,
                clientSecret,
                redirect: 'if_required',
                // only a redirect-based bank authentication ever comes back here; the shell reads `redirect_status` and scrubs it
                confirmParams: { return_url: new URL(SCRUBBED_PATH, location.origin).href },
              }),
            );
          } catch {
            // the confirmation may have reached Stripe before the connection dropped: the state is unknown, not failed
            return { kind: 'unconfirmed' };
          }
        },
        reset: () => {
          element.clear();
        },
        destroy: () => {
          element.destroy();
        },
      };
    },
  };
}
