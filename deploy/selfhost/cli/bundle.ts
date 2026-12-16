import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * The secret generator as ONE script text, built in memory (nothing is written to disk) from the production generator (`apps/core/src/composition/prod-secret-set.ts`). It is piped to `node -`
 * inside the init container: the generator is therefore never part of a service image, never installed on the Windows side and never executed on it, so key material exists only in that container
 * and in the named volumes it writes.
 */
export async function bundleSecretGenerator(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./container/generate-secrets.ts', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    conditions: ['@prometheus/source'],
    logLevel: 'silent',
    legalComments: 'none',
    // a CommonJS dependency inside an ES module bundle needs `require`
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error('the secret generator bundle is empty');
  return output.text;
}
