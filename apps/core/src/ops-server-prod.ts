#!/usr/bin/env node
import { ConfigError, loadOpsApiConfig } from '@prometheus/config';
import { openSecrets } from '@prometheus/infra-adapters/file-secrets';
import { openOpsApi } from './composition/ops-api.js';
import { opsApiSecretNames } from './composition/prod-secrets.js';
import { nonCoreBootChecks } from '@prometheus/boot';
import { runEntry } from '@prometheus/boot';
import { databaseCheck, valkeyCheck } from './serve/readiness.js';
import { withValkeyPassword } from '@prometheus/boot';
import { endProcessOnSignals, fetchApp, productionListener, startManagedServer } from '@prometheus/serve';

/**
 * The PRODUCTION ops-api entry (ADR-S-T8-05): a SECOND process, never the public core. Its own login `ops_api_server` takes its password from the `ops_api_server_db_password` secret FILE (the database
 * URL carries no password), its secrets are the closed allow-list of `prod-secrets.ts`, its Valkey password is the `valkey_password` secret file (the URL carries none), and it refuses to start when the database's deployment marker contradicts `VENDOR_MODE` (both directions) or the database was restored and the erasures made since its backup are not applied yet.
 */
async function main(): Promise<void> {
  const loaded = loadOpsApiConfig(process.env);
  if (loaded.deployment === undefined)
    throw new ConfigError([
      'INFRA_PROFILE: this entry runs the production profiles only (self-hosted, azure)',
    ]);
  const deployment = loaded.deployment;
  const secrets = openSecrets(loaded.secrets, opsApiSecretNames(loaded));
  const config = await withValkeyPassword(
    {
      ...loaded,
      postgres: { ...loaded.postgres, password: await secrets.getSecret('ops_api_server_db_password') },
    },
    secrets,
  );
  // the listener rules need no connection, so they refuse before the database is opened
  const listener = await productionListener({
    service: 'ops-api',
    profile: loaded.infraProfile === 'azure' ? 'azure' : 'self-hosted',
    bindAddress: process.env['HTTP_BIND_ADDRESS'],
    secrets,
  });
  const runtime = await openOpsApi(config, secrets, nonCoreBootChecks(deployment.vendorMode));
  const server = await startManagedServer({
    service: 'ops-api',
    app: fetchApp(runtime.fetch),
    transport: listener.transport,
    port: config.httpPort,
    hostname: listener.hostname,
    checks: [databaseCheck(runtime.db), valkeyCheck(runtime.valkey)],
    jobs: runtime.jobs,
    closeRuntime: () => runtime.close(),
    log: (event) => console.log(JSON.stringify(event)),
  });
  endProcessOnSignals(server);
}

runEntry('ops-api', main);
