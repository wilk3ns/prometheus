import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { applyLocalDefaults } from './scripts/env.mjs';

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Workspace packages resolve to their TypeScript sources in tests (no build step needed). Explicit aliases
// keep third-party resolution untouched (custom export conditions break CJS deps such as `pg`).
const workspaceSources = {
  resolve: {
    alias: {
      '@prometheus/kernel': src('./packages/kernel/src/index.ts'),
      '@prometheus/claim-validator': src('./packages/claim-validator/src/index.ts'),
      '@prometheus/config/dev': src('./packages/config/src/dev-core.ts'),
      '@prometheus/config': src('./packages/config/src/index.ts'),
      '@prometheus/contracts': src('./packages/contracts/src/index.ts'),
      '@prometheus/infra-ports/telegram': src('./packages/infra-ports/src/telegram.ts'),
      '@prometheus/infra-ports/mail': src('./packages/infra-ports/src/mail-transport.ts'),
      '@prometheus/infra-ports': src('./packages/infra-ports/src/index.ts'),
      '@prometheus/infra-adapters/local': src('./packages/infra-adapters/local/index.ts'),
      '@prometheus/infra-adapters/azure': src('./packages/infra-adapters/azure/index.ts'),
      '@prometheus/infra-adapters/oidc': src('./packages/infra-adapters/oidc/index.ts'),
      '@prometheus/infra-adapters/google-oidc': src('./packages/infra-adapters/google-oidc/index.ts'),
      '@prometheus/infra-adapters/apple-oidc': src('./packages/infra-adapters/apple-oidc/index.ts'),
      '@prometheus/infra-adapters/caddy': src('./packages/infra-adapters/caddy/index.ts'),
      '@prometheus/infra-adapters/cloudflare': src('./packages/infra-adapters/cloudflare/index.ts'),
      '@prometheus/infra-adapters/mail': src('./packages/infra-adapters/mail/index.ts'),
      '@prometheus/infra-adapters/elevenlabs': src('./packages/infra-adapters/elevenlabs/index.ts'),
      '@prometheus/infra-adapters/valkey': src('./packages/infra-adapters/valkey/index.ts'),
      '@prometheus/infra-adapters/stripe': src('./packages/infra-adapters/stripe/index.ts'),
      '@prometheus/infra-adapters/telegram': src('./packages/infra-adapters/telegram/index.ts'),
      '@prometheus/infra-adapters/webauthn': src('./packages/infra-adapters/webauthn/index.ts'),
      '@prometheus/infra-adapters/sandbox': src('./packages/infra-adapters/sandbox/index.ts'),
      '@prometheus/copy': src('./packages/copy/src/index.ts'),
      '@prometheus/runtime-config': src('./packages/runtime-config/src/index.ts'),
      '@prometheus/secrets-file': src('./packages/secrets-file/src/index.ts'),
      '@prometheus/serve': src('./packages/serve/src/index.ts'),
      '@prometheus/db/testing': src('./packages/db/test/testing.ts'),
      '@prometheus/db': src('./packages/db/src/index.ts'),
      '@prometheus/ai': src('./packages/ai/src/index.ts'),
    },
  },
};

/** The T7 frontend workspaces: their tests run in the 'web' project, never in 'unit'. */
const WEB_SURFACES = [
  'apps/web-public',
  'apps/web-app',
  'apps/web-ops',
  'packages/ui-tokens',
  'packages/telemetry-core',
  'packages/feedback-whisper',
  'packages/api-client',
];

function itEnv(): Record<string, string> {
  const env: Record<string, string | undefined> = applyLocalDefaults({ ...process.env });
  const db = env['PG_DATABASE'] ?? 'prometheus';
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return { ...out, PG_DATABASE: db.endsWith('_it') ? db : `${db}_it`, ALLOW_LOCAL_FIXTURE_HOSTS: 'true' };
}

export default defineConfig({
  test: {
    projects: [
      {
        ...workspaceSources,
        test: {
          name: 'unit',
          include: [
            '{packages,apps}/**/test/**/*.test.ts',
            'tests/e2e-web/fitness/**/*.test.ts',
            'deploy/selfhost/test/**/*.test.ts',
          ],
          exclude: [
            '**/*.golden.test.ts',
            '**/*.docker.test.ts',
            '**/node_modules/**',
            ...WEB_SURFACES.map((dir) => `${dir}/**`),
          ],
          environment: 'node',
          // pure tests finish in milliseconds; the margin absorbs a stalled worker on a loaded host (138 files in parallel) and still catches a real hang.
          // Tests that start threads or processes set their own, larger timeout.
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        // T8 P5c: the founder CLI against REAL Docker (volumes, helper containers; only objects named prometheus-probe-p5c*): `pnpm test:selfhost`, never part of `pnpm test`
        ...workspaceSources,
        test: {
          name: 'selfhost',
          include: ['deploy/selfhost/test/**/*.docker.test.ts'],
          environment: 'node',
          fileParallelism: false,
          testTimeout: 600_000,
          hookTimeout: 600_000,
        },
      },
      {
        ...workspaceSources,
        test: {
          name: 'it',
          include: ['{packages,apps}/**/test/**/*.it.ts'],
          exclude: ['**/*.golden.it.ts', '**/node_modules/**'],
          environment: 'node',
          globalSetup: ['./scripts/it-global-setup.mjs'],
          // R1 HIGH-3: a file that leaves a breaker, a flag or a scheduled price set changed fails by name
          setupFiles: ['./apps/core/test/support/it-global-state-guard.ts'],
          env: itEnv(),
          // ITs share one database, bucket and fixture server; run files sequentially for determinism.
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        // T7 web surfaces (ADR-S-T7-02): browser code under happy-dom, Preact JSX, workspace packages from source through the
        // '@prometheus/source' export condition (no CJS server dependency is reachable from browser code).
        resolve: { conditions: ['@prometheus/source', 'module', 'browser', 'development|production'] },
        oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
        test: {
          name: 'web',
          include: WEB_SURFACES.map((dir) => `${dir}/test/**/*.test.{ts,tsx}`),
          environment: 'happy-dom',
          testTimeout: 30_000,
        },
      },
      {
        // Golden-record gates (6, 7, 9): need PROMETHEUS_VAULT_DIR (fixtures live only in the vault) and the stack.
        ...workspaceSources,
        test: {
          name: 'golden',
          // ENG-T2 §6 file names (matching-golden.it.ts) + golden unit tests; the vault is required for all of them
          include: ['tests/e2e/test/**/*.{golden.test,it}.ts'],
          environment: 'node',
          globalSetup: ['./scripts/it-global-setup.mjs'],
          env: itEnv(),
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
