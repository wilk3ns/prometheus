import { loadStripe } from '@stripe/stripe-js/pure';
import { createStripePaymentUi, outcomeOf, type PaymentUiPort } from '@prometheus/ui-tokens/payment-ui';
import { SCRUBBED_PATH } from '../../capability';

/**
 * The parent page's thin Stripe adapter (ADR-S-T7-12/21; interim sharing per DECISIONS 2026-12-17): the Payment Element, the outcome
 * table and the key gate live SDK-free in `@prometheus/ui-tokens/payment-ui`; this module is the only place on pay. that imports the
 * Stripe SDK (lint:deps `@stripe/stripe-js` owner rule), and it hands `loadStripe` to the shared factory. T7 runs Stripe in TEST mode only.
 *
 * U-1 / G5 (zero client storage, no cookie banner): Stripe.js is loaded WITHOUT advanced fraud signals. With the default load Stripe.js sets
 * the first-party cookies `__stripe_mid` (1 year) and `__stripe_sid` (30 min) on the page's own domain and loads `m.stripe.network`; with
 * `advancedFraudSignals: false` it sets no cookie on our domain, writes no Web Storage and loads no `m.stripe.network`. Pinned by
 * test/stripe-adapter.test.ts (load order, key gate, options) and the env-gated browser spec tests/e2e-web/specs/stripe/pay-stripe.spec.ts.
 *
 * This statement must stay the first thing the module does: `setLoadParameters` only works before the first `loadStripe` call (the
 * shared module imported above never calls `loadStripe` at evaluation).
 */
loadStripe.setLoadParameters({ advancedFraudSignals: false });

/** The vendor's own result type is read through the shared table (re-exported for the adapter test). */
export { outcomeOf };

export function stripePaymentUi(publishableKey: string | undefined): PaymentUiPort {
  return createStripePaymentUi(loadStripe, {
    publishableKey,
    // only a redirect-based bank authentication ever comes back here; the shell reads `redirect_status` and scrubs it
    returnUrl: () => new URL(SCRUBBED_PATH, location.origin).href,
  });
}
