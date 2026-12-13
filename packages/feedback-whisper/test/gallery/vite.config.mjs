// Build of the test-only gallery (tests/e2e-web/support/build-gallery.ts runs it with the web-app's Vite). Same resolution as the apps:
// workspace packages from source through the '@prometheus/source' condition; JSX for Preact through Vite's own transform.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export default {
  root: here,
  base: '/',
  logLevel: 'warn',
  resolve: { conditions: ['@prometheus/source', 'module', 'browser', 'development|production'] },
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  build: {
    outDir: join(here, '../../../../tests/e2e-web/dist/shared-packages-gallery'),
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
};
