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
  ],
  webServer: [
    {
      command: serve('../../apps/web-app/dist', PORT.app, 'strict', true),
      port: PORT.app,
      reuseExistingServer: false,
    },
    {
      command: serve('../../apps/web-ops/dist', PORT.ops, 'strict', true),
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
    ...(mockupCompare
      ? [
          {
            command: `node --import tsx support/build-mockup-compare.ts && ${serve('../../apps/web-public/dist/mockup-compare/client', PORT.mockupPayBuild, 'astro-hashed')}`,
            port: PORT.mockupPayBuild,
            reuseExistingServer: false,
            timeout: 240_000,
          },
        ]
      : []),
  ],
});
