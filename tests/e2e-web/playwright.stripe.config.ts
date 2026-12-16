import { defineConfig, devices } from '@playwright/test';
import { PORT } from './support/ports.ts';
import { stripeTestKey } from './support/stripe-key.ts';

// ADR-S-T7-21 / R3a HIGH: the real Stripe Payment Element (test mode) on the pay. shell under the pay. PRODUCTION CSP. Not part of
// `test:e2e-web`: it reaches Stripe and needs STRIPE_TEST_PUBLISHABLE_KEY (a pk_test_ key, from the environment only). Without one the
// server is not started and the spec skips itself with the reason. CI: the manual `e2e-stripe` job. Required green before T8.
const key = stripeTestKey();
// R3a MED: where the run is REQUIRED (the CI e2e-stripe job sets STRIPE_SPEC_REQUIRED=1), a missing or non-test key fails the run instead
// of skipping two tests into a green job; a developer's local run without a key still skips with the reason
if (key === null && process.env['STRIPE_SPEC_REQUIRED'] === '1')
  throw new Error(
    'STRIPE_SPEC_REQUIRED=1 but STRIPE_TEST_PUBLISHABLE_KEY is missing or not a Stripe pk_test_ key',
  );

export default defineConfig({
  testDir: './specs/stripe',
  forbidOnly: !!process.env['CI'],
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  projects: [{ name: 'stripe', testMatch: /\.spec\.ts$/ }],
  webServer:
    key === null
      ? []
      : [
          {
            command: `node --import tsx support/build-stripe-pay.ts && node --import tsx support/static-server.ts ../../apps/web-public/dist/stripe-spec/client ${String(PORT.stripePay)} pay-prod`,
            port: PORT.stripePay,
            // T8 P3: the key reaches pay. through the server's /runtime-config.js, not the build
            env: { E2E_STRIPE_PUBLISHABLE_KEY: key },
            reuseExistingServer: false,
            timeout: 240_000,
          },
        ],
});
