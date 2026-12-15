import { loadStripe } from '@stripe/stripe-js/pure';
import { createStripePaymentUi, outcomeOf, type PaymentUiPort } from '@prometheus/ui-tokens/payment-ui';

/**
 * The student app's thin Stripe adapter for Pay Myself (ADR-S-T7-12/21; interim sharing per DECISIONS 2026-12-17): the Payment Element,
 * the outcome table and the pk_test_ key gate live SDK-free in `@prometheus/ui-tokens/payment-ui`; this module is the only place on app.
 * that imports the Stripe SDK (lint:deps `@stripe/stripe-js` owner rule: adapters/prod only), and it hands `loadStripe` to the shared
 * factory. It is its own chunk, loaded only when the checkout mounts the card form (Stripe.js only on the pay step, ADR-S-T7-21).
 *
 * U-1 / G5: Stripe.js loads WITHOUT advanced fraud signals (no `__stripe_mid` / `__stripe_sid` cookie on app., no Web Storage, no
 * `m.stripe.network`). This statement must stay the first thing the module does: `setLoadParameters` only works before the first
 * `loadStripe` call (the shared module imported above never calls `loadStripe` at evaluation). Pinned by test/stripe-adapter.test.ts.
 */
loadStripe.setLoadParameters({ advancedFraudSignals: false });

export { outcomeOf };

/** Where a redirect-based bank authentication returns: the checkout itself (boot/scrub.ts drops Stripe's query before anything runs). */
export const RETURN_PATH = '/checkout';

export function stripePaymentUi(publishableKey: string | undefined): PaymentUiPort {
  return createStripePaymentUi(loadStripe, {
    publishableKey,
    returnUrl: () => new URL(RETURN_PATH, location.origin).href,
  });
}
