// T7 M-A3R: builds web-public with the LOCAL payment stand-in (PUBLIC_PAYMENT_UI=local: the mockup's own card fields, no vendor script)
// into apps/web-public/dist/mockup-compare/, for the pay. mockup comparison only (specs/mockup-compare/pay.spec.ts). Never the dist/client
// that ships or that the fitness gates scan, never the dist/local-edge/ the local edge serves. Every switch is set here, none inherited.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const cwd = join(import.meta.dirname, '../../../apps/web-public');
// a fixed command string (no argument interpolation) through the shell, so `pnpm` resolves to pnpm.cmd on Windows
const result = spawnSync('pnpm exec astro build', {
  cwd,
  stdio: 'inherit',
  shell: true,
  env: {
    ...process.env,
    PUBLIC_PAYMENT_UI: 'local',
    WEB_PUBLIC_MOCKUP_COMPARE: '1',
    WEB_PUBLIC_PROBES: '0',
    WEB_PUBLIC_STRIPE_SPEC: '0',
    PUBLIC_STRIPE_PUBLISHABLE_KEY: '',
    PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu',
    ASTRO_TELEMETRY_DISABLED: '1',
  },
});
if (result.status !== 0)
  throw new Error(`web-public mockup-compare build failed (exit ${String(result.status)})`);
