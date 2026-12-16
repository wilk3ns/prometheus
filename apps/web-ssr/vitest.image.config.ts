import { defineConfig } from 'vitest/config';

// The web-ssr and listener image tests (docker, a real built image). Not part of `pnpm test`: run with `pnpm test:web-ssr-image` (root script) after `docker build --target web-ssr (and edge, core, ops-api)`.
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['test/image/**/*.spec.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
