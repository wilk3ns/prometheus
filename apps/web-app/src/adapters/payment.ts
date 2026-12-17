import type { PaymentUiPort } from '@prometheus/ui-tokens/payment-ui';
import { runtimeConfig } from '../config';

/**
 * The checkout's `PaymentUiPort` (ADR-S-T7-12/21), chosen at BUILD time like the other vendor adapters (src/adapters/ports.ts): a literal
 * branch on `VITE_VENDOR_ADAPTERS`, so a production bundle carries only the Stripe adapter (its own chunk, loaded when the card form
 * mounts) and never the local stand-in (fitness `local-in-prod`). The publishable key is the runtime config's (ADR-S-T8-04); `null` means
 * payments are off in this deployment, and the port refuses before any vendor code loads, so the card form shows its existing unavailable
 * state (the same one a `503 PAYMENTS_UNAVAILABLE` deployment reaches).
 */
let loading: Promise<PaymentUiPort> | undefined;

export function paymentUi(): Promise<PaymentUiPort> {
  const key = runtimeConfig().stripePublishableKey;
  if (key === null) return Promise.reject(new Error('payments are off in this deployment'));
  loading ??=
    import.meta.env.VITE_VENDOR_ADAPTERS === 'local'
      ? import('./local/payment-ui').then((m) => m.localPaymentUi())
      : import('./prod/payment-ui').then((m) => m.stripePaymentUi(key));
  return loading;
}
