import { loadStripe } from '@stripe/stripe-js/pure';
import type {
  Appearance,
  Stripe,
  StripeElementLocale,
  StripeElements,
  StripePaymentElement,
} from '@stripe/stripe-js';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import {
  PaymentUiUnavailableError,
  type PaymentOutcome,
  type PaymentUiPort,
  type PaymentUiSession,
} from '../../payment-ui-port';
import { SCRUBBED_PATH } from '../../capability';

/**
 * The Stripe Payment Element adapter (ADR-S-T7-12, every deployable build). T7 runs Stripe in TEST mode only: a build whose publishable key
 * is not a `pk_test_` key cannot mount the form (going live is a T8 human gate, not a config slip).
 *
 * U-1 / G5 (zero client storage, no cookie banner): Stripe.js is loaded WITHOUT advanced fraud signals. Measured 2026-12-14 (Chromium, the
 * pay. production CSP, Stripe test mode): with the default load Stripe.js sets the first-party cookies `__stripe_mid` (1 year) and
 * `__stripe_sid` (30 min) on the page's own domain and loads `m.stripe.network`; with `advancedFraudSignals: false` it sets no cookie on our
 * domain, writes no Web Storage and loads no `m.stripe.network`. Stripe documents the trade-off (more card-testing risk; signals inside its
 * own Elements fields and 3DS2 device data are still collected). Card only, matching the server's PaymentIntent (`allowed_payment_method_types:
 * ['card']`, ENG-T4 NEW-3); Apple Pay / Google Pay appear inside the element where the device offers them.
 */
loadStripe.setLoadParameters({ advancedFraudSignals: false });

/** Stripe Elements has no Azerbaijani: the parent's browser language decides (`auto`); ru and en map one to one. */
const STRIPE_LOCALE: Readonly<Record<UiLocale, StripeElementLocale>> = { az: 'auto', ru: 'ru', en: 'en' };

/** Issuer refusals that open the AZ bank soft-decline drawer (ux/01 §2.2 Block 6). */
const SOFT_DECLINES = new Set([
  'do_not_honor',
  'insufficient_funds',
  'transaction_not_allowed',
  'card_declined',
  'authentication_required',
  'generic_decline',
]);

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
      if (publishableKey === undefined || !/^pk_test_[A-Za-z0-9]+$/.test(publishableKey))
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
          const result = await ready.confirmPayment({
            elements,
            clientSecret,
            redirect: 'if_required',
            // only a redirect-based bank authentication ever comes back here; the shell reads `redirect_status` and scrubs it
            confirmParams: { return_url: new URL(SCRUBBED_PATH, location.origin).href },
          });
          if (result.error !== undefined) {
            const code = result.error.decline_code ?? result.error.code ?? null;
            if (result.error.type === 'card_error' || (code !== null && SOFT_DECLINES.has(code)))
              return { kind: 'declined', code };
            return { kind: 'failed' };
          }
          if (result.paymentIntent.status === 'succeeded') return { kind: 'succeeded' };
          if (result.paymentIntent.status === 'processing') return { kind: 'processing' };
          return { kind: 'failed' };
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
