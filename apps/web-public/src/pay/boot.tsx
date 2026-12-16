import { createApiClient } from '@prometheus/api-client';
import { mountRehearsalBanner, readRuntimeConfig, type RuntimeConfig } from '@prometheus/runtime-config';
import { createTelemetry, type Telemetry } from '@prometheus/telemetry-core';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { render } from 'preact';
import { sitePath } from './site';
import { payApi } from './api';
import type { PayCapability } from './capability';
import { PayApp, PayUnconfigured } from './PayApp';
import type { PaymentUiPort } from '@prometheus/ui-tokens/payment-ui';

/**
 * Boots the pay. shell after the entry scrubbed the capability (ADR-S-T7-13). The token stays in this closure: the API client, the
 * Parent Pulse and the telemetry session read it through `token()` and place it only in same-origin POST bodies.
 *
 * The payment adapter is chosen at BUILD time (`PUBLIC_PAYMENT_UI`, defined in astro.config.mjs): the literal condition lets the bundler
 * drop the other branch, so a production build contains no local adapter (fitness `local-in-prod`), and the local build no Stripe.js.
 * The publishable key is the runtime config's (ADR-S-T8-04); `null` means payments are off in this deployment, and the port refuses
 * before any vendor code loads, so the card form shows its existing unavailable state.
 */
const paymentsOf = (config: RuntimeConfig) => (): Promise<PaymentUiPort> => {
  const key = config.stripePublishableKey;
  if (key === null) return Promise.reject(new Error('payments are off in this deployment'));
  return import.meta.env.PUBLIC_PAYMENT_UI === 'local'
    ? import('./adapters/local/payment-ui').then((m) => m.localPaymentUi())
    : import('./adapters/prod/payment-ui').then((m) => m.stripePaymentUi(key));
};

/** The first of the browser's languages that pay. speaks (`ru-RU` -> ru), else az (the default market, ux/01 Block 1). */
export function browserLocale(languages: readonly string[]): UiLocale {
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0];
    if (base === 'az' || base === 'ru' || base === 'en') return base;
  }
  return 'az';
}

export function boot(capability: PayCapability): void {
  const root = document.getElementById('pay-root');
  if (root === null) return;
  // until the order states its language (`locale_default`), the parent's browser languages pick one: a dead link (410) has no order,
  // and a parent whose phone is in Russian or English must still read why the link does not work
  let locale: UiLocale = browserLocale(navigator.languages);
  document.documentElement.lang = locale;
  let config: RuntimeConfig;
  try {
    config = readRuntimeConfig();
  } catch (failure) {
    // for the operator: the reason names the field, never a value (RuntimeConfigError)
    console.error(failure);
    const main = document.getElementById('payMain');
    if (main === null) return;
    main.textContent = '';
    render(<PayUnconfigured locale={locale} />, main);
    return;
  }
  mountRehearsalBanner(config);
  const token = (): string => (capability.kind === 'token' ? capability.token : '');
  const client = createApiClient();
  const api = payApi(client, token);

  // Tier-1 telemetry (docs/12, ENG-T7 1.1): RAM only, GPC honoured by telemetry-core; a parent's events count only with the opaque nonce
  // their live link buys (`x-ptn`), minted once the order resolved (a dead link asks for nothing). Without a nonce nothing is sent.
  let telemetry: Telemetry | null = null;
  let minting = false;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  const startTelemetry = (): void => {
    if (minting || nav.globalPrivacyControl === true) return;
    minting = true;
    api.parentSession().then(
      (ptn) => {
        if (ptn !== null)
          telemetry = createTelemetry({ locale: () => locale, headers: () => ({ 'x-ptn': ptn }) });
      },
      // best effort by design: analytics never blocks or surfaces to the parent (telemetry-core's own rule)
      () => undefined,
    );
  };

  root.textContent = '';
  render(
    <PayApp
      capability={capability}
      api={api}
      client={client}
      token={token}
      payments={paymentsOf(config)}
      initialLocale={locale}
      legalHref={(l, page) => new URL(sitePath(l, page), config.origins.site).href}
      onLocale={(next) => {
        locale = next;
        document.documentElement.lang = next;
      }}
      onResolved={startTelemetry}
      onCheckoutStarted={() => {
        if (telemetry?.track('checkout_started') === true) telemetry.flush();
      }}
    />,
    root,
  );
}
