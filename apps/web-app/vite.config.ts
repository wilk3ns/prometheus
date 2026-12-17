import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import { noNodeBuiltins } from '../../scripts/vite/no-node-builtins.mjs';

// ADR-S-T7-02/09: Preact + TanStack Router (react adapter on preact/compat, probe P-1). The edge serves `script-src 'self'; style-src
// 'self'`: Vite emits only external module scripts and stylesheets, and no asset is ever inlined as a `data:` URI.
// ADR-S-T7-12: the browser vendor adapters are fixed at build time. Every deployable build is `prod`; `local` (the stand-ins for core's
// mock-oidc and Turnstile test fake, the only ones the local edge CSP can run) only when VITE_VENDOR_ADAPTERS=local. A literal, so the
// bundler drops the other set (src/adapters/ports.ts); the web-surfaces fitness gate refuses adapters/local in any scanned dist.
const vendorAdapters = process.env['VITE_VENDOR_ADAPTERS'] === 'local' ? 'local' : 'prod';
// ADR-S-T8-04: `/runtime-config.js` is the edge's, never a build's (no publicDir in a build). The dev server serves the dev servers' own
// file (packages/runtime-config/dev) in its place.
const DEV_RUNTIME_CONFIG = '../../packages/runtime-config/dev';

export default defineConfig(({ command }) => ({
  plugins: [preact(), noNodeBuiltins()],
  publicDir: command === 'serve' ? DEV_RUNTIME_CONFIG : false,
  define: { 'import.meta.env.VITE_VENDOR_ADAPTERS': JSON.stringify(vendorAdapters) },
  // workspace packages resolve to their TypeScript sources (Vite 8 defaults spelled out: setting `conditions` replaces them)
  resolve: { conditions: ['@prometheus/source', 'module', 'browser', 'development|production'] },
  build: {
    // the local-adapter build never lands in the deployable dist/ (the fitness gates scan it) nor anywhere under apps/ (dependency-cruiser
    // scans apps/): it is the test harness's own throwaway root, which the local edge mounts through EDGE_WEB_APP_DIST
    outDir: vendorAdapters === 'local' ? '../../tests/e2e-web/dist/web-app-local-edge' : 'dist',
    emptyOutDir: true,
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    // no source map in the deployable output (R2 NIT-2): dist/ is the served root, and a map there would publish the sources
    sourcemap: false,
  },
  server: { port: 7112, strictPort: true },
  preview: { port: 7112, strictPort: true },
}));
