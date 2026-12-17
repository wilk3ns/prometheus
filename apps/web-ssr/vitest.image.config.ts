import { defineConfig } from 'vitest/config';
import { workspaceSources } from '../../vitest.workspace-sources.mjs';

// The web-ssr and listener image tests (docker, a real built image). Not part of `pnpm test`: run with `pnpm test:web-ssr-image` (root script) after `docker build --target web-ssr (and edge, core, ops-api)`.
// Workspace packages resolve to their sources, as in the root configuration: CI builds the images, not the packages, so a dist folder must not be needed (run 49997432996).
export default defineConfig({
  ...workspaceSources,
  test: {
    root: import.meta.dirname,
    include: ['test/image/**/*.spec.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
