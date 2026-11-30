#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { loadAiConfig, loadCoreConfig } from '@prometheus/config';
import { openDevRuntime } from './composition/dev.js';
import { buildApp } from './http/app.js';

/**
 * apps/core entry: Hono on @hono/node-server, loopback only. Before T8 only the local composition (dev.ts) is
 * runnable (`loadCoreConfig` requires INFRA_PROFILE=local); prod.ts is wired and unit-tested, composed in T8.
 */
async function main(): Promise<void> {
  const config = loadCoreConfig(process.env);
  const runtime = await openDevRuntime(config, loadAiConfig(process.env));
  const { fetch } = buildApp(runtime);
  const server = serve({ fetch, port: config.httpPort, hostname: '127.0.0.1' }, (info) =>
    console.log(JSON.stringify({ service: 'core', listening: `http://127.0.0.1:${info.port}` })),
  );
  // V1 / HIGH-4 / HIGH-5: the reconciler + TTL purge sweeper (idempotent; overlapping runs are skipped)
  let sweeping = false;
  const timer =
    config.sweepIntervalMs > 0
      ? setInterval(() => {
          if (sweeping) return;
          sweeping = true;
          runtime
            .sweep()
            .then((report) => console.log(JSON.stringify({ service: 'core', event: 'SWEEP', ...report })))
            .catch((error: unknown) =>
              console.error(
                JSON.stringify({
                  service: 'core',
                  event: 'SWEEP_FAILED',
                  error: error instanceof Error ? error.name : 'unknown',
                }),
              ),
            )
            .finally(() => {
              sweeping = false;
            });
        }, config.sweepIntervalMs)
      : undefined;
  const stop = (): void => {
    if (timer !== undefined) clearInterval(timer);
    server.close();
    void runtime.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
