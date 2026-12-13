import type { UiLocale } from '@prometheus/ui-tokens/primitives';

/**
 * `PaymentUiPort` (ADR-S-T7-12): the card form and its confirmation, behind a port chosen at BUILD time.
 *   - `stripe` (every deployable build): Stripe Payment Element in deferred-intent mode (`@stripe/stripe-js/pure`, Stripe test mode in
 *     T7), card only, mounted before the server creates the PaymentIntent; confirmation with the client secret `/pay/checkout` returns.
 *   - `local` (the local edge stack only, `PUBLIC_PAYMENT_UI=local`, built into `dist/local-edge/`): a stand-in form for core's in-process
 *     `stripe-fake`, driven with Stripe's published test card numbers. It is absent from every production build (fitness `local-in-prod`).
 * The page never sees a card number from the Stripe adapter (it lives in Stripe's iframes); the amount it shows Stripe is the server's.
 */
export interface PaymentUiOptions {
  readonly locale: UiLocale;
  /** The server's `gross_eur_cents` (the Payment Element's deferred-intent amount). */
  readonly amountCents: number;
}

export type PaymentOutcome =
  | { readonly kind: 'succeeded' }
  /** The bank has not answered yet (the webhook will settle the order; the receipt follows by email). */
  | { readonly kind: 'processing' }
  /** The issuer refused: the AZ bank soft-decline drawer (ux/01 Block 6). `code` is the vendor decline code, when there is one. */
  | { readonly kind: 'declined'; readonly code: string | null }
  /** Anything else (authentication abandoned, network): the payer may simply try again. */
  | { readonly kind: 'failed' };

export interface PaymentUiSession {
  /** Re-labels the form (the parent switched language). */
  setLocale(locale: UiLocale): void;
  /** Checks the card fields before the order is confirmed server-side; `ok: false` keeps focus in the form. */
  validate(): Promise<{ readonly ok: boolean }>;
  /** Confirms the PaymentIntent whose client secret `/pay/checkout` returned. */
  confirm(clientSecret: string): Promise<PaymentOutcome>;
  /** Clears the card fields for another attempt after a decline. */
  reset(): void;
  destroy(): void;
}

export interface PaymentUiPort {
  mount(target: HTMLElement, options: PaymentUiOptions): Promise<PaymentUiSession>;
}

/** The adapter could not start (no publishable key in this build, Stripe.js unreachable): the page shows "payment unavailable". */
export class PaymentUiUnavailableError extends Error {
  override readonly name = 'PaymentUiUnavailableError';
}
