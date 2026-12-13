// Builds the test-only shared-packages gallery (packages/feedback-whisper/test/gallery -> tests/e2e-web/dist/shared-packages-gallery) with
// the web-app's Vite, the same bundler and export conditions the apps use. Never deployed.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const cwd = join(import.meta.dirname, '../../../apps/web-app');
// a fixed command string (no argument interpolation) through the shell, so `pnpm` resolves to pnpm.cmd on Windows
const result = spawnSync(
  'pnpm exec vite build --config ../../packages/feedback-whisper/test/gallery/vite.config.mjs',
  { cwd, stdio: 'inherit', shell: true },
);
if (result.status !== 0)
  throw new Error(`shared-packages gallery build failed (exit ${String(result.status)})`);
