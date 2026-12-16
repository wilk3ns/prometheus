import { defineConfig } from 'vitest/config';

// The edge-image tests (docker, a real built image). Not part of `pnpm test`: run with `pnpm test:edge-image` (root script) after `docker build --target edge`.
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
