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

/**
 * The tokens that open the AZ bank soft-decline drawer, exactly the six ux/01 §2.2 Block 6 names (ADR-S-T7-21). They are matched against
 * the vendor `decline_code` first, then its `code`: `card_declined` is a code, so every issuer or Radar refusal opens the drawer whatever
 * its decline code; card-data errors (`incorrect_cvc`, `expired_card`, ...) never do.
 */
export const SOFT_DECLINE_CODES = [
  'do_not_honor',
  'insufficient_funds',
  'transaction_not_allowed',
  'card_declined',
  'authentication_required',
  'generic_decline',
] as const;
export type SoftDeclineCode = (typeof SOFT_DECLINE_CODES)[number];

export const isSoftDeclineCode = (value: string | undefined): value is SoftDeclineCode =>
  value !== undefined && (SOFT_DECLINE_CODES as readonly string[]).includes(value);

/** Why a payment definitely did not go through (nothing to settle; the parent may correct and try again). */
export type NotCompletedReason =
  'card_number' | 'card_cvc' | 'card_expiry' | 'card_other' | 'authentication' | 'validation';

export type PaymentOutcome =
  | { readonly kind: 'succeeded' }
  /** The bank has not answered yet (the webhook will settle the order; the receipt follows by email). */
  | { readonly kind: 'processing' }
  /** The issuer refused with one of `SOFT_DECLINE_CODES`: the AZ bank soft-decline drawer (ux/01 Block 6). */
  | { readonly kind: 'declined'; readonly code: SoftDeclineCode }
  /** A card-data error, an authentication that failed or was abandoned, an incomplete form. */
  | { readonly kind: 'not_completed'; readonly reason: NotCompletedReason }
  /**
   * The page cannot tell what happened (a vendor API error, a dropped connection after the confirmation was sent, a status it does not
   * know). The intent may have succeeded: the parent is told to check before retrying, never that nothing was charged (R3a MED-2).
   */
  | { readonly kind: 'unconfirmed' };

export interface PaymentUiSession {
  /** Re-labels the form (the parent switched language). */
  setLocale(locale: UiLocale): void;
  /** Checks the card fields before the order is confirmed server-side; `ok: false` keeps focus in the form. */
  validate(): Promise<{ readonly ok: boolean }>;
  /** Confirms the PaymentIntent whose client secret `/pay/checkout` returned. A vendor or network failure is an outcome, never a rejection. */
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
