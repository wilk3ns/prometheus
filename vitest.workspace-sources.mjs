import { fileURLToPath } from 'node:url';

const src = (path) => fileURLToPath(new URL(path, import.meta.url));

// Workspace packages resolve to their TypeScript sources in tests (no build step needed). Explicit aliases
// keep third-party resolution untouched (custom export conditions break CJS deps such as `pg`).
export const workspaceSources = {
  resolve: {
    alias: {
      '@prometheus/boot': src('./packages/boot/src/index.ts'),
      '@prometheus/kernel': src('./packages/kernel/src/index.ts'),
      '@prometheus/claim-validator': src('./packages/claim-validator/src/index.ts'),
      '@prometheus/config/dev': src('./packages/config/src/dev-core.ts'),
      '@prometheus/config': src('./packages/config/src/index.ts'),
      '@prometheus/contracts': src('./packages/contracts/src/index.ts'),
      '@prometheus/evals': src('./packages/evals/src/index.ts'),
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
      '@prometheus/infra-adapters/s3-vault': src('./packages/infra-adapters/s3-vault/index.ts'),
      '@prometheus/infra-adapters/fs-erasures': src('./packages/infra-adapters/fs-erasures/index.ts'),
      '@prometheus/erasures-export': src('./packages/erasures-export/src/index.ts'),
      '@prometheus/copy/document-reasons': src('./packages/copy/src/document-reasons.ts'),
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
