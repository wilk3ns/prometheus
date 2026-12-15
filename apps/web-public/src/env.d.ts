interface ImportMetaEnv {
  readonly PUBLIC_APP_ORIGIN?: string;
  /** pay. payment adapter, fixed at build time in astro.config.mjs: `stripe` (every deployable build) or `local` (local edge only). */
  readonly PUBLIC_PAYMENT_UI: 'stripe' | 'local';
  /** Stripe publishable key of a deployable pay. build; T7 accepts `pk_test_` keys only (src/pay/adapters/prod). */
  readonly PUBLIC_STRIPE_PUBLISHABLE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
