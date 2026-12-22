import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export type ContainerScript = 'generate-secrets' | 'restore-job' | 'admin-job';

/**
 * A script of `container/` as ONE text, built in memory (nothing is written to disk) from the production code it imports. It is piped to `node -` inside a short-lived container: it is therefore never part
 * of a service image and never executed on the Windows side. `request` becomes the constant `PROMETHEUS_JOB` in front of it (standard input only: never argv, never the environment).
 */
export async function bundleContainerScript(name: ContainerScript, request?: unknown): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(`./container/${name}.ts`, import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    conditions: ['@prometheus/source'],
    // parts that are not installed and never loaded here: the native and edge-runtime variants of `pg`, and the log and trace exporters of the workflow engine, which it requires only inside functions that
    // run when OTLP export is switched on (the restore job imports commerce, whose code reaches the engine; it starts none)
    external: ['pg-native', 'cloudflare:sockets', '@opentelemetry/*', 'winston', 'winston-transport'],
    logLevel: 'silent',
    legalComments: 'none',
    // a CommonJS dependency inside an ES module bundle needs `require`
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error(`the ${name} bundle is empty`);
  return request === undefined
    ? output.text
    : `const PROMETHEUS_JOB = ${JSON.stringify(request)};\n${output.text}`;
}

/** The secret generator of `selfhost:init`. */
export const bundleSecretGenerator = (): Promise<string> => bundleContainerScript('generate-secrets');
