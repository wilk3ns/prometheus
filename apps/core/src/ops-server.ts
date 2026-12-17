#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { loadOpsApiConfig } from '@prometheus/config';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import { noBootChecks } from './composition/dev-boot-checks.js';
import { startBackgroundJobs, stopJobsThenClose } from '@prometheus/serve';
import { openOpsApi } from './composition/ops-api.js';

/**
 * The ops-api entry (TC-19 F-04): a SECOND process, never the public core. Loopback only; the container `core-ops` is the one the `ops.<domain>`
 * ingress reaches. Like `server.ts`, only the local profile is runnable before T8 (secrets come from `.secrets/`); the Azure composition arrives
 * with the Key Vault secrets port.
 */
async function main(): Promise<void> {
  const config = loadOpsApiConfig(process.env);
  if (config.infraProfile !== 'dev-test')
    throw new Error(
      'this entry runs the dev-test profile only; the production profiles have their own entry (T8)',
    );
  if (config.secrets.kind !== 'dir')
    throw new Error('the dev-test profile reads its secrets from a directory');
  const runtime = await openOpsApi(config, new FileSecretsAdapter(config.secrets.dir), noBootChecks);
  const server = serve({ fetch: runtime.fetch, port: config.httpPort, hostname: '127.0.0.1' }, (info) =>
    console.log(JSON.stringify({ service: 'ops-api', listening: `http://127.0.0.1:${info.port}` })),
  );
  const log = (event: Record<string, unknown>): void =>
    console.log(JSON.stringify({ service: 'ops-api', ...event }));
  const schedule = startBackgroundJobs(runtime.jobs, log);
  const stop = (): void => {
    server.close();
    void stopJobsThenClose(schedule, () => runtime.close(), log).catch((error: unknown) => {
      console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
