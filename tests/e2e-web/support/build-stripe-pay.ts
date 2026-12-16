// Builds web-public's Stripe pay. shell (ADR-S-T7-21, the env-gated Stripe spec) into apps/web-public/dist/stripe-spec/, never into the
// dist/client that ships or that the fitness gates scan. T8 P3 (ADR-S-T8-04): the key is no longer in the build; the spec's static server
// serves it in `/runtime-config.js` (E2E_STRIPE_PUBLISHABLE_KEY, playwright.stripe.config.ts). It comes from the environment only and is
// never written to the repository; anything but a pk_test_ key is refused before the build starts.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { STRIPE_TEST_KEY } from './stripe-key.ts';

const key = process.env['STRIPE_TEST_PUBLISHABLE_KEY'] ?? '';
if (!STRIPE_TEST_KEY.test(key)) throw new Error('STRIPE_TEST_PUBLISHABLE_KEY is not a Stripe pk_test_ key');

const cwd = join(import.meta.dirname, '../../../apps/web-public');
// a fixed command string (no argument interpolation) through the shell, so `pnpm` resolves to pnpm.cmd on Windows
const result = spawnSync('pnpm exec astro build', {
  cwd,
  stdio: 'inherit',
  shell: true,
  env: {
    ...process.env,
    // R3a NIT: this build sets its own switches; a developer shell's PUBLIC_PAYMENT_UI=local or WEB_PUBLIC_PROBES=1 is never inherited
    // (either would send the key-bearing build to another dist/ and leave the spec serving a stale dist/stripe-spec/)
    PUBLIC_PAYMENT_UI: 'stripe',
    WEB_PUBLIC_PROBES: '0',
    WEB_PUBLIC_STRIPE_SPEC: '1',
    ASTRO_TELEMETRY_DISABLED: '1',
  },
});
if (result.status !== 0)
  throw new Error(`web-public Stripe-spec build failed (exit ${String(result.status)})`);
