interface ImportMetaEnv {
  /** pay. payment adapter, fixed at build time in astro.config.mjs: `stripe` (every image) or `local` (dev-server and test builds only). */
  readonly PUBLIC_PAYMENT_UI: 'stripe' | 'local';
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
