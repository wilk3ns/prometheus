import { defineConfig, devices } from '@playwright/test';

// ENG-T7 M-A3: the parent pay journey through the REAL local stack: the Caddy edge (`pnpm edge:up`, pay. on pay.prometheusedu.localhost)
// serving the local-adapter build of web-public, a real apps/core on a scratch database with the seeded catalogue (`pnpm e2e:seed`).
// Not part of `pnpm test:e2e-web` or CI (Docker + a running core): run it with `pnpm --filter @prometheus/e2e-web test:journey`.
//   1. PUBLIC_PAYMENT_UI=local astro build      (apps/web-public -> dist/local-edge), then (T8 P3, what the edge image does at start)
//      node --import tsx support/runtime-config.ts write ../../apps/web-public/dist/local-edge/client local-edge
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
  projects: [
    { name: 'pay-journey', testMatch: /pay\.spec\.ts$/ },
    // T7 M-B1: the student app (sign-in, Profile Gate, portal shell, Settings) through the edge and a real core:
    //   1. VITE_VENDOR_ADAPTERS=local vite build   (apps/web-app -> tests/e2e-web/dist/web-app-local-edge), then
    //      node --import tsx support/runtime-config.ts write dist/web-app-local-edge local-edge
    //   2. core on a scratch database (`pnpm db:reset` on a *_it name) with APP_PUBLIC_ORIGIN / PUBLIC_SITE_ORIGIN / OPS_ORIGIN = the edge
    //      origins, CLIENT_IP_HEADER=cf-connecting-ip, CORE_TELEMETRY_DRAIN_INTERVAL_MS=0 (never drain the shared telemetry stream)
    //   3. EDGE_WEB_APP_DIST=<abs>/tests/e2e-web/dist/web-app-local-edge CORE_HTTP_PORT=<core port> pnpm edge:up
    //   4. JOURNEY_PG_DATABASE=<the scratch database> [PROMETHEUS_VAULT_DIR=<vault>] playwright test -c playwright.journey.config.ts
    //      --project app-journey
    { name: 'app-journey', testMatch: /app\.spec\.ts$/ },
    // T7 M-B2: the Stage 1 intake (/intake) on the same stack, plus the catalogue `pnpm e2e:seed` imports (matches) and the core's
    // committed replay cassettes (AI_MODE=replay); CORE_HTTP_PORT = the scratch core (the voice post-call goes to it on loopback)
    // (Chromium's fake microphone: the local voice stand-in needs a granted getUserMedia, never a real device)
    {
      name: 'intake-journey',
      testMatch: /intake\.spec\.ts$/,
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
      },
    },
    // T7 M-B3: the matches view (and next the checkout) on the same stack; each locale seeds its own `student-matched` applicant through
    // `pnpm e2e:seed` (INFRA_PROFILE=local, PG_DATABASE = the scratch database, CORE_HTTP_PORT, PROMETHEUS_VAULT_DIR in the environment)
    { name: 'matches-journey', testMatch: /matches\.spec\.ts$/ },
    // T7 M-B3 part 2: Shortlist & Pay on the same stack, plus the local-adapter web-public build (pay.) for the parent path:
    //   EDGE_WEB_PUBLIC_DIST=<abs>/apps/web-public/dist/local-edge/client and core PAY_PUBLIC_ORIGIN=http://pay.prometheusedu.localhost:7080
    { name: 'checkout-journey', testMatch: /checkout\.spec\.ts$/ },
    // T7 M-B4: Applications + the Telegram upload deep link on the same stack (seeds PAID applications through the real checkout routes)
    { name: 'applications-journey', testMatch: /applications\.spec\.ts$/ },
    // T7 M-B5: Refer & Earn, Profile, Scenario A preview, program change, Telegram link, counselor disclosure + mockup comparison
    { name: 'mb5-journey', testMatch: /portal-mb5\.spec\.ts$/ },
    // T7 M-B5 M-34 + H-6: Stage 6 acts and the counselor on the real core, and a staff reply from ops. seen by a student without Telegram:
    // the M-C4 stack (core + ops-api on the SAME scratch database, the edge with all three dists), JOURNEY_PG_DATABASE = that database
    { name: 'stage6-counselor-journey', testMatch: /stage6-counselor\.spec\.ts$/ },
    // T7 M-C1: the back-office (ops.) through the edge and the BUILT ops-api on a scratch database (no public core needed):
    //   1. pnpm db:reset + db:dev-roles on a prometheus_*_it name; 2. apps/core/dist/ops-server.js with support/ops-stack.ts opsApiEnv('18788')
    //   (PUBLIC_BASE_DOMAIN=prometheusedu.localhost, OPS_ORIGIN = the edge ops. origin); 3. vite build --outDir ../../tests/e2e-web/dist/web-ops-local-edge (apps/web-ops), `node --import tsx support/runtime-config.ts write dist/web-ops-local-edge local-edge`,
    //   EDGE_WEB_OPS_DIST=<abs>/tests/e2e-web/dist/web-ops-local-edge OPS_API_HTTP_PORT=18788 pnpm edge:up (T8 P3: an edge root needs /runtime-config.js);
    //   4. JOURNEY_PG_DATABASE=<scratch> PROMETHEUS_VAULT_DIR=<vault> playwright test -c playwright.journey.config.ts --project ops-journey
    { name: 'ops-journey', testMatch: /ops\.spec\.ts$/ },
    // T7 M-C4: Modules 3 and 5 on the ops-journey stack PLUS a public core on the SAME scratch database (it seeds the student through the
    // real student routes: CORE_HTTP_PORT, PG_DATABASE, INFRA_PROFILE=local, after `pnpm e2e:seed`)
    { name: 'ops-mc4-journey', testMatch: /ops-mc4\.spec\.ts$/ },
    // T7 M-C5: Module 4 on the ops-journey stack (the catalogue `pnpm e2e:seed` imported gives the Wiki nodes; no curator runs)
    { name: 'ops-mc5-journey', testMatch: /ops-mc5\.spec\.ts$/ },
    // T8 P12: the Campaigns tab on the ops-mc4-journey stack. Its own run (smoke-t7.ts order): it needs one of the Beta's 50 seats free, then ends the Beta
    { name: 'campaigns-journey', testMatch: /campaigns\.spec\.ts$/ },
    // T8 P14: the Art. 9 withdrawal, the re-asked minor notice and the P13 back-office surfaces, on the ops-mc4-journey stack
    { name: 'p14-journey', testMatch: /p14\.spec\.ts$/ },
  ],
});
