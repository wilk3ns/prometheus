// @ts-check
import node from '@astrojs/node';
import preact from '@astrojs/preact';
import { defineConfig } from 'astro/config';
import { noNodeBuiltins } from '../../scripts/vite/no-node-builtins.mjs';
import { cspInlineHashGate } from './csp/inline-hashes.mjs';
import { payBudgetGate } from './pay-budget.mjs';

// ADR-S-T7-03: every route prerenders except the SEO wiki routes (on-demand via @astrojs/node locally; T8 swaps the adapter).
// ADR-S-T7-09: the edge serves `script-src 'self'; style-src 'self'`, so stylesheets are always external files and no asset is ever
// inlined as a `data:` URI.
const probes = process.env['WEB_PUBLIC_PROBES'] === '1';
// ADR-S-T7-12: the pay. payment adapter is fixed at build time. Every deployable build is `stripe`; `local` (the stand-in for core's
// stripe-fake, the only one the local edge CSP can run) builds into dist/local-edge/, never into the dist/client the fitness gates scan.
const paymentUi = process.env['PUBLIC_PAYMENT_UI'] === 'local' ? 'local' : 'stripe';
// ADR-S-T7-21: the env-gated Stripe spec builds with a Stripe test key into dist/stripe-spec/, never into the dist/client that ships
const stripeSpec = process.env['WEB_PUBLIC_STRIPE_SPEC'] === '1';
// T7 M-A3R: the mockup comparison builds pay. with the local stand-in (the mockup's own card fields) into dist/mockup-compare/, never into
// the dist/client that ships nor the dist/local-edge/ the local edge serves (tests/e2e-web/support/build-mockup-compare.ts)
const mockupCompare = process.env['WEB_PUBLIC_MOCKUP_COMPARE'] === '1';
// ADR-S-T8-04: one image for every target. Canonical, hreflang, the sitemap and the CTAs into app. are written with the placeholder origin
// (`SITE_PLACEHOLDER` of @prometheus/runtime-config, pinned equal by test/runtime.test.ts); the edge substitutes the deployment's origins
// at start, before its CSP hash pass, and the SSR wiki on each page (src/middleware.ts). No build ever bakes a real origin.
const SITE_PLACEHOLDER = 'https://site.invalid';
// `/runtime-config.js` is the edge's, never a build's: only `astro dev` serves the dev servers' own file (packages/runtime-config/dev)
const dev = process.argv.includes('dev');

export default defineConfig({
  // absolute canonical + hreflang URLs (src/routing.ts), on the placeholder origin above
  site: SITE_PLACEHOLDER,
  ...(dev ? { publicDir: '../../packages/runtime-config/dev' } : {}),
  // P-2 (ADR-S-T7-09): the CSP island probe page exists only in a probe build, which writes to dist-probe/ and never to dist/.
  outDir: probes
    ? './dist-probe'
    : paymentUi === 'local'
      ? mockupCompare
        ? './dist/mockup-compare'
        : './dist/local-edge'
      : stripeSpec
        ? './dist/stripe-spec'
        : './dist',
  integrations: [
    preact(),
    cspInlineHashGate(),
    payBudgetGate(),
    {
      name: 'prometheus:probes',
      hooks: {
        'astro:config:setup': ({ injectRoute }) => {
          if (probes) injectRoute({ pattern: '/__probes/islands', entrypoint: './src/probes/islands.astro' });
        },
      },
    },
  ],
  adapter: node({ mode: 'standalone' }),
  build: { inlineStylesheets: 'never' },
  server: { port: 7111, host: true },
  vite: {
    plugins: [noNodeBuiltins()],
    // a literal, so the bundler drops the adapter branch the build does not use (boot.tsx)
    define: { 'import.meta.env.PUBLIC_PAYMENT_UI': JSON.stringify(paymentUi) },
    // workspace packages resolve to their TypeScript sources (Vite 8 defaults spelled out: setting `conditions` replaces them)
    resolve: { conditions: ['@prometheus/source', 'module', 'browser', 'development|production'] },
    ssr: { resolve: { conditions: ['@prometheus/source', 'module', 'node', 'development|production'] } },
    build: { assetsInlineLimit: 0 },
  },
});
