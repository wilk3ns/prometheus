import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PORT } from './support/ports.ts';

// ADR-S-T7-16: Chromium only. M-0.0 holds the probe project (P-1, P-2) over the built skeletons; M-D1/M-D3 add one project per origin
// behind the Caddy edge plus the serial smoke:t7 journey. Needs `pnpm build` first (the servers refuse to start without a build).
const serve = (dir: string, port: number, profile: 'strict' | 'astro-hashed', spa = false) =>
  `node --import tsx support/static-server.ts ${dir} ${String(port)} ${profile}${spa ? ' spa' : ''}`;
// T7 M-A3R: the pay. comparison needs the vault (mockup/) and its own stand-in build; without the vault (CI) neither is started
const vault = process.env['PROMETHEUS_VAULT_DIR'];
const mockupCompare = vault !== undefined && existsSync(join(vault, 'mockup', 'pay.html'));
// T7 M-A2: the SSR wiki reads the recorded wiki API (support/fixtures/wiki-api.json, replayed) unless WIKI_E2E_API_ORIGIN names a real
// loopback core (local evidence run: a scratch database seeded with the golden records)
const wikiApiOrigin = process.env['WIKI_E2E_API_ORIGIN'];

export default defineConfig({
  testDir: './specs',
  forbidOnly: !!process.env['CI'],
  retries: 0,
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  projects: [
    { name: 'probes', testMatch: /probes\/.*\.spec\.ts$/ },
    // M-0.3: the shared packages (ui-tokens primitives, feedback-whisper) in a real browser, under the strict app CSP
    { name: 'shared-packages', testMatch: /shared-packages\/.*\.spec\.ts$/ },
    // M-A1: every web-public route (az/ru/en x 390/768/1440) on the production build under the public CSP
    { name: 'web-public', testMatch: /web-public\/.*\.spec\.ts$/ },
    // T7 M-A1R: the landing next to the founder mockup it ports (needs PROMETHEUS_VAULT_DIR; skipped with a reason without it, e.g. CI)
    { name: 'mockup-compare', testMatch: /mockup-compare\/.*\.spec\.ts$/ },
    // T7 M-A2: the server-rendered SEO wiki (az/ru/en x 390/768/1440) through the apex edge headers, SSR CSP check, SEO, 404 behaviour
    { name: 'wiki', testMatch: /wiki\/.*\.spec\.ts$/ },
    // T8 P3 (ADR-S-T8-04): every origin under its runtime config (live, rehearsal banner, missing and invalid file) on the same builds
    { name: 'runtime-config', testMatch: /runtime-config\/.*\.spec\.ts$/ },
  ],
  webServer: [
    {
      // the student app's boot probe answers signed-out here (support/static-server.ts); no other API exists on this server
      command: `${serve('../../apps/web-app/dist', PORT.app, 'strict', true)} app-signed-out`,
      port: PORT.app,
      reuseExistingServer: false,
    },
    {
      // T7 M-C1: the back-office's first GET /api/v1/admin/me is answered as the ops-api answers a browser without its cookie (401)
      command: `${serve('../../apps/web-ops/dist', PORT.ops, 'strict', true)} ops-signed-out`,
      port: PORT.ops,
      reuseExistingServer: false,
    },
    {
      command: `node --import tsx support/build-probes.ts && ${serve('../../apps/web-public/dist-probe/client', PORT.publicProbe, 'astro-hashed')}`,
      port: PORT.publicProbe,
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      // P-2 negative control: the same probe build behind `script-src 'self'` without the pinned hashes
      command: serve('../../apps/web-public/dist-probe/client', PORT.publicProbeUnhashed, 'strict'),
      port: PORT.publicProbeUnhashed,
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      command: serve('../../apps/web-public/dist/client', PORT.public, 'astro-hashed'),
      port: PORT.public,
      reuseExistingServer: false,
    },
    {
      command: `node --import tsx support/build-gallery.ts && ${serve('dist/shared-packages-gallery', PORT.gallery, 'strict')}`,
      port: PORT.gallery,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    ...(wikiApiOrigin === undefined
      ? [
          {
            command: `node --import tsx support/wiki-api-replay.ts ${String(PORT.wikiApi)}`,
            port: PORT.wikiApi,
            reuseExistingServer: false,
          },
        ]
      : []),
    {
      command: 'node ../../apps/web-public/dist/server/entry.mjs',
      env: {
        HOST: '127.0.0.1',
        PORT: String(PORT.wikiSsr),
        // T8 P3 (ADR-S-T8-04): the SSR substitutes the placeholder origins with the apex the specs assert (support/runtime-config.ts LIVE)
        PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu',
        WIKI_API_ORIGIN: wikiApiOrigin ?? `http://127.0.0.1:${String(PORT.wikiApi)}`,
      },
      port: PORT.wikiSsr,
      reuseExistingServer: false,
    },
    {
      command: `node --import tsx support/wiki-proxy.ts ${String(PORT.wikiPublic)} ${String(PORT.wikiSsr)}`,
      port: PORT.wikiPublic,
      reuseExistingServer: false,
    },
    ...(mockupCompare
      ? [
          {
            command: `node --import tsx support/build-mockup-compare.ts && ${serve('../../apps/web-public/dist/mockup-compare/client', PORT.mockupPayBuild, 'astro-hashed')}`,
            // T8 P3: payments on in this server's /runtime-config.js, so the stand-in card form mounts (it never reads the key's value)
            env: { E2E_STRIPE_PUBLISHABLE_KEY: 'pk_test_mockupcompare' },
            port: PORT.mockupPayBuild,
            reuseExistingServer: false,
            timeout: 240_000,
          },
        ]
      : []),
  ],
});
