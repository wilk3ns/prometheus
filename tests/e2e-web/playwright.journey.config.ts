import { defineConfig, devices } from '@playwright/test';

// ENG-T7 M-A3: the parent pay journey through the REAL local stack: the Caddy edge (`pnpm edge:up`, pay. on pay.prometheusedu.localhost)
// serving the local-adapter build of web-public, a real apps/core on a scratch database with the seeded catalogue (`pnpm e2e:seed`).
// Not part of `pnpm test:e2e-web` or CI (Docker + a running core): run it with `pnpm --filter @prometheus/e2e-web test:journey`.
//   1. PUBLIC_PAYMENT_UI=local PUBLIC_SITE_ORIGIN=http://prometheusedu.localhost:7080 astro build      (apps/web-public -> dist/local-edge)
//   2. core on 8787 (INFRA_PROFILE=local, CLIENT_IP_HEADER=cf-connecting-ip) + `pnpm e2e:seed` for the catalogue
//   3. EDGE_WEB_PUBLIC_DIST=<abs>/apps/web-public/dist/local-edge/client pnpm edge:up
export default defineConfig({
  testDir: './specs/journey',
  forbidOnly: !!process.env['CI'],
  retries: 0,
  workers: 1, // one core, one edge, one seeded catalogue
  timeout: 120_000,
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  projects: [{ name: 'pay-journey' }],
});
