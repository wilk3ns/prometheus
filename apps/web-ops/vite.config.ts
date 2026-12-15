import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import { noNodeBuiltins } from '../../scripts/vite/no-node-builtins.mjs';

// ADR-S-T7-02/09: Preact + TanStack Router (react adapter on preact/compat, probe P-1). The edge serves `script-src 'self'; style-src
// 'self'`: Vite emits only external module scripts and stylesheets, and no asset is ever inlined as a `data:` URI.
export default defineConfig({
  plugins: [preact(), noNodeBuiltins()],
  // workspace packages resolve to their TypeScript sources (Vite 8 defaults spelled out: setting `conditions` replaces them)
  resolve: { conditions: ['@prometheus/source', 'module', 'browser', 'development|production'] },
  build: {
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // no source map in the deployable output (R2 NIT-2): dist/ is the served root, and a map there would publish the sources
    sourcemap: false,
  },
  server: { port: 7113, strictPort: true },
  preview: { port: 7113, strictPort: true },
});
