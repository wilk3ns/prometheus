import type { PaymentUiPort } from '@prometheus/ui-tokens/payment-ui';

/**
 * The checkout's `PaymentUiPort` (ADR-S-T7-12/21), chosen at BUILD time like the other vendor adapters (src/adapters/ports.ts): a literal
 * branch on `VITE_VENDOR_ADAPTERS`, so a production bundle carries only the Stripe adapter (its own chunk, loaded when the card form
 * mounts) and never the local stand-in (fitness `local-in-prod`). `VITE_STRIPE_PUBLISHABLE_KEY` is a public `pk_test_` identifier
 * (T7 test mode); any other value cannot mount the form (the shared factory refuses it).
 */
let loading: Promise<PaymentUiPort> | undefined;

export function paymentUi(): Promise<PaymentUiPort> {
  loading ??=
    import.meta.env.VITE_VENDOR_ADAPTERS === 'local'
      ? import('./local/payment-ui').then((m) => m.localPaymentUi())
      : import('./prod/payment-ui').then((m) =>
          m.stripePaymentUi(import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY),
        );
  return loading;
}
