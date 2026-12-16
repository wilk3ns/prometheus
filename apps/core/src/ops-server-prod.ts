#!/usr/bin/env node
import { assertNoRehearsalData, ConfigError, loadOpsApiConfig } from '@prometheus/config';
import { KyselyDeploymentMarker } from '@prometheus/db';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/file-secrets';
import { openOpsApi } from './composition/ops-api.js';
import { opsApiSecretNames } from './composition/prod-secrets.js';
import { CONTAINER_BIND, runEntry } from './serve/entry.js';
import { endProcessOnSignals, startManagedServer } from './serve/lifecycle.js';
import { databaseCheck, valkeyCheck } from './serve/readiness.js';

/**
 * The PRODUCTION ops-api entry (ADR-S-T8-05): a SECOND process, never the public core. Its own login `ops_api_server` takes its password from the `ops_api_server_db_password` secret FILE (the database
 * URL carries no password), its secrets are the closed allow-list of `prod-secrets.ts`, and it refuses a database that says a rehearsal ever ran while `VENDOR_MODE=live`.
 */
async function main(): Promise<void> {
  const loaded = loadOpsApiConfig(process.env);
  if (loaded.deployment === undefined)
    throw new ConfigError([
      'INFRA_PROFILE: this entry runs the production profiles only (self-hosted, azure)',
    ]);
  const deployment = loaded.deployment;
  const secrets = new FileSecretsAdapter({
    dir: loaded.secretsDir,
    allowed: opsApiSecretNames(loaded),
    mode: 'production',
  });
  const config = {
    ...loaded,
    postgres: { ...loaded.postgres, password: await secrets.getSecret('ops_api_server_db_password') },
  };
  const runtime = await openOpsApi(config, secrets, {
    bootChecks: async (db) =>
      assertNoRehearsalData(deployment.vendorMode, await new KyselyDeploymentMarker(db).rehearsalEver()),
  });
  const server = await startManagedServer({
    service: 'ops-api',
    fetch: runtime.fetch,
    port: config.httpPort,
    hostname: CONTAINER_BIND,
    checks: [databaseCheck(runtime.db), valkeyCheck(runtime.valkey)],
    jobs: [],
    closeRuntime: () => runtime.close(),
    log: (event) => console.log(JSON.stringify(event)),
  });
  endProcessOnSignals(server);
}

runEntry('ops-api', main);
