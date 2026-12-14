import type { UiLocale } from '../locale.js';

/**
 * `PaymentUiPort` (ADR-S-T7-12 / ADR-S-T7-21), shared by the parent page (pay.) and the student's Pay Myself (app.). INTERIM home
 * (DECISIONS 2026-12-17): this subpath of an existing package holds everything SDK-free — the port, the outcome union and its mapping
 * (`outcomeOf`), the Stripe appearance read from the brand tokens, and the adapter factory (`createStripePaymentUi`), which RECEIVES
 * `loadStripe`. It never imports `@stripe/stripe-js`: each app keeps a thin prod adapter (`adapters/prod/payment-ui.ts`) that imports
 * `@stripe/stripe-js/pure`, turns advanced fraud signals off as its first statement, and hands `loadStripe` in here (lint:deps keeps the
 * SDK in those adapters). The real `packages/payment-ui` (and its depcruise owner rule) replaces this at the next install window.
 *
 *   - `stripe` adapter (every deployable build): Stripe Payment Element in deferred-intent mode, Stripe test mode in T7, card only, mounted
 *     before the server creates the PaymentIntent; confirmation with the client secret the server returns.
 *   - `local` adapters (the local edge stack only): a stand-in form for core's in-process `stripe-fake`, per app, absent from every
 *     production build (fitness `local-in-prod`).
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

/** Why a payment definitely did not go through (nothing to settle; the payer may correct and try again). */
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
   * know). The intent may have succeeded: the payer is told to check before retrying, never that nothing was charged (R3a MED-2).
   */
  | { readonly kind: 'unconfirmed' };

export interface PaymentUiSession {
  /** Re-labels the form (the payer switched language). */
  setLocale(locale: UiLocale): void;
  /** Checks the card fields before the order is confirmed server-side; `ok: false` keeps focus in the form. */
  validate(): Promise<{ readonly ok: boolean }>;
  /** Confirms the PaymentIntent whose client secret the server returned. A vendor or network failure is an outcome, never a rejection. */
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

// ---- the slice of Stripe.js the factory uses, structurally (no SDK import here; the thin adapters pass the real `loadStripe`) ----

/** The fields of a Stripe `PaymentIntentResult` the outcome table reads. Stripe's `error.message` is never read, never shown. */
export interface ConfirmResultLike {
  readonly error?:
    | {
        readonly type: string;
        readonly code?: string | undefined;
        readonly decline_code?: string | undefined;
      }
    | undefined;
  readonly paymentIntent?: { readonly status: string } | undefined;
}

/** Stripe Elements' locales the factory uses (`auto` lets Stripe follow the browser: it has no Azerbaijani). */
export type StripeLocaleLike = 'auto' | 'ru' | 'en';

export interface AppearanceLike {
  readonly theme: 'stripe';
  readonly disableAnimations: boolean;
  readonly variables: Readonly<Record<string, string>>;
}

interface PaymentElementLike {
  mount(target: HTMLElement): void;
  clear(): void;
  destroy(): void;
}

export interface ElementsLike {
  create(
    type: 'payment',
    options: {
      readonly layout: 'tabs';
      readonly wallets: { readonly applePay: 'auto'; readonly googlePay: 'auto'; readonly link: 'never' };
    },
  ): PaymentElementLike;
  update(options: { readonly locale: StripeLocaleLike }): unknown;
  submit(): Promise<{ readonly error?: unknown }>;
}

/** Generic over the vendor's own Elements type, so the real `Stripe` instance satisfies it without a cast. */
export interface StripeLike<E extends ElementsLike> {
  elements(options: {
    readonly mode: 'payment';
    readonly amount: number;
    readonly currency: 'eur';
    readonly allowedPaymentMethodTypes: string[];
    readonly locale: StripeLocaleLike;
    readonly appearance: AppearanceLike;
  }): E;
  confirmPayment(options: {
    readonly elements: E;
    readonly clientSecret: string;
    readonly redirect: 'if_required';
    readonly confirmParams: { readonly return_url: string };
  }): Promise<ConfirmResultLike>;
}

/** `loadStripe` of `@stripe/stripe-js/pure`, as the factory calls it. */
export type LoadStripeLike<E extends ElementsLike> = (
  publishableKey: string,
  options: { readonly locale: StripeLocaleLike },
) => Promise<StripeLike<E> | null>;

/** Stripe Elements has no Azerbaijani: the payer's browser language decides (`auto`); ru and en map one to one. */
export const STRIPE_LOCALE: Readonly<Record<UiLocale, StripeLocaleLike>> = { az: 'auto', ru: 'ru', en: 'en' };

/** A Stripe test-mode publishable key and nothing else (`pk_live_`, `sk_`, `rk_`, an empty or garbled value are refused). */
const TEST_KEY = /^pk_test_[A-Za-z0-9]+$/;

/** Stripe card-data error codes, by the field the payer corrects (docs.stripe.com/error-codes). */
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

/** Stripe's codes for "the bank authentication did not complete": the intent is not charged, the payer may try again. */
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
 *   any other PaymentIntent status (requires_action, ...), no intent, and a thrown call -> unconfirmed
 */
export function outcomeOf(result: ConfirmResultLike): PaymentOutcome {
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
  switch (result.paymentIntent?.status) {
    case 'succeeded':
      return { kind: 'succeeded' };
    case 'processing':
      return { kind: 'processing' };
    default:
      return { kind: 'unconfirmed' };
  }
}

/** Brand tokens read from the page (tokens.css): Stripe's iframes get the same palette and radius, never a hard-coded colour. */
export function appearance(): AppearanceLike {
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

export interface StripePaymentUiConfig {
  /** The build's publishable key; only a `pk_test_` key can mount in T7 (going live is a T8 human gate, not a config slip). */
  readonly publishableKey: string | undefined;
  /** Absolute URL a redirect-based bank authentication returns to (the app's own scrubbed path); the shell reads and drops its query. */
  readonly returnUrl: () => string;
}

/**
 * The Stripe Payment Element adapter over an injected `loadStripe` (which the caller has already configured with
 * `setLoadParameters({ advancedFraudSignals: false })`, U-1 / G5). Card only, matching the server's PaymentIntent
 * (`allowed_payment_method_types: ['card']`, ENG-T4 NEW-3); no Link sign-up inside the form (zero-PII, SEC-02).
 */
export function createStripePaymentUi<E extends ElementsLike>(
  loadStripe: LoadStripeLike<E>,
  config: StripePaymentUiConfig,
): PaymentUiPort {
  return {
    async mount(target, options): Promise<PaymentUiSession> {
      const key = config.publishableKey;
      if (key === undefined || !TEST_KEY.test(key))
        throw new PaymentUiUnavailableError('this build has no Stripe test-mode publishable key');
      let stripe: StripeLike<E> | null;
      try {
        stripe = await loadStripe(key, { locale: STRIPE_LOCALE[options.locale] });
      } catch (cause) {
        throw new PaymentUiUnavailableError('Stripe.js did not load', { cause });
      }
      if (stripe === null) throw new PaymentUiUnavailableError('Stripe.js did not load');
      const elements = stripe.elements({
        mode: 'payment',
        amount: options.amountCents,
        currency: 'eur',
        allowedPaymentMethodTypes: ['card'],
        locale: STRIPE_LOCALE[options.locale],
        appearance: appearance(),
      });
      const element = elements.create('payment', {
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
                confirmParams: { return_url: config.returnUrl() },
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
