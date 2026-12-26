import { RUNTIME_GLOBAL, type RuntimeConfig } from '@prometheus/runtime-config';

/**
 * The runtime config a browser test runs under (ADR-S-T8-04): what `/runtime-config.js` assigns in a page, installed on the global before
 * any module under test reads it. Importing this module installs the live-like default; `installRuntimeConfig` swaps it (or removes it).
 */
export const TEST_RUNTIME_CONFIG = {
  v: 1,
  domain: 'prometheusedu.eu',
  origins: {
    site: 'https://prometheusedu.eu',
    app: 'https://app.prometheusedu.eu',
    pay: 'https://pay.prometheusedu.eu',
    ops: 'https://ops.prometheusedu.eu',
    blob: 'https://blob.example',
  },
  vendorMode: 'live',
  googleClientId: 'google-client.apps.googleusercontent.com',
  appleClientId: 'app.prometheus.test',
  turnstileSiteKey: '0x4AAAAAAA-test',
  stripePublishableKey: 'pk_test_runtime',
  voice: true,
  telegramBot: 'PrometheusEduBot',
} as const satisfies RuntimeConfig;

export function installRuntimeConfig(patch: Partial<Record<keyof RuntimeConfig, unknown>> | null = {}): void {
  const scope = globalThis as Record<string, unknown>;
  if (patch === null) delete scope[RUNTIME_GLOBAL];
  else scope[RUNTIME_GLOBAL] = { ...TEST_RUNTIME_CONFIG, ...patch };
}

installRuntimeConfig();
