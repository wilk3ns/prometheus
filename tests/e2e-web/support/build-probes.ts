// Builds the web-public probe variant (WEB_PUBLIC_PROBES=1 -> apps/web-public/dist-probe/, never dist/) for the P-2 spec.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const cwd = join(import.meta.dirname, '../../../apps/web-public');
// a fixed command string (no argument interpolation) through the shell, so `pnpm` resolves to pnpm.cmd on Windows
const result = spawnSync('pnpm exec astro build', {
  cwd,
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, WEB_PUBLIC_PROBES: '1', ASTRO_TELEMETRY_DISABLED: '1' },
});
if (result.status !== 0) throw new Error(`web-public probe build failed (exit ${String(result.status)})`);
