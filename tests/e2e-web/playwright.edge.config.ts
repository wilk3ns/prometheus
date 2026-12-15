import { defineConfig, devices } from '@playwright/test';

// ENG-T7 M-D1: the specs that run behind the real Caddy edge (deploy/compose/compose.yaml, profile `edge`). They are NOT part of
// `pnpm test:e2e-web` (no Docker in that gate): run them with `pnpm e2e:edge`, which brings the edge up against the stub upstreams of
// support/edge-stubs.ts, runs this config and removes the edge service again.
export default defineConfig({
  testDir: './specs/edge',
  globalSetup: './support/edge-global-setup.ts',
  forbidOnly: !!process.env['CI'],
  retries: 0,
  workers: 1, // one shared edge and one shared set of stub request logs
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
  projects: [{ name: 'edge' }],
});
