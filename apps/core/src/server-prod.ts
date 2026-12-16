#!/usr/bin/env node
import { ConfigError, loadProdCoreConfig } from '@prometheus/config';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/file-secrets';
import { openCoreRuntime } from './bootstrap.js';
import { buildProdAdapters } from './composition/prod.js';
import { coreSecretNames } from './composition/prod-secrets.js';
import { buildApp } from './http/app.js';
import { coreJobs } from './serve/core-jobs.js';
import { deploymentMarkerCheck } from './serve/boot-checks.js';
import { CONTAINER_BIND, runEntry } from './serve/entry.js';
import { endProcessOnSignals, startManagedServer } from './serve/lifecycle.js';
import { capabilityNotices } from './serve/notices.js';
import { databaseCheck, valkeyCheck } from './serve/readiness.js';
import { withValkeyPassword } from './serve/valkey-credentials.js';

/**
 * The PRODUCTION core entry (ADR-S-T8-02/-03): the one process of the `core` image. It loads `loadProdCoreConfig` (every startup refusal of ADR-S-T8-01, the imprint gate included), reads its
 * secrets only through a `FileSecretsAdapter` in production mode with the allow-list of this configuration, composes `buildProdAdapters`, and refuses to start when the database's deployment marker contradicts `VENDOR_MODE` (`assertDeploymentMarker`, both directions). It mounts no dev route (`devRoutes` is empty and the dev route prefix is not in this build's route table). Dependency-cruiser `prod-entry-never-local` keeps every
 * local adapter, dev composition and compose mock out of everything this file can reach.
 */
async function main(): Promise<void> {
  const config = loadProdCoreConfig(process.env);
  if (config.secrets.kind !== 'dir')
    throw new ConfigError(['AZURE_KEY_VAULT_URL: the Key Vault secrets port arrives with T8 P16']);
  const secrets = new FileSecretsAdapter({
    dir: config.secrets.dir,
    allowed: coreSecretNames(config),
    mode: 'production',
  });
  for (const notice of capabilityNotices('core', config.vendors)) console.log(JSON.stringify(notice));
  const adapters = await buildProdAdapters(await withValkeyPassword(config, secrets), secrets);
  const runtime = await openCoreRuntime(config, config.ai, adapters, {
    bootChecks: deploymentMarkerCheck(config.deployment.vendorMode),
  });
  const { fetch } = buildApp({ ...runtime, devRoutes: [] });
  // COMMERCE_DRIVE: the settlement workers run in this process (4 per replica, 1 reserved for payments / disputes)
  runtime.commerce.driver.start();
  const server = await startManagedServer({
    service: 'core',
    fetch,
    port: config.httpPort,
    hostname: CONTAINER_BIND,
    checks: [databaseCheck(runtime.db), valkeyCheck(adapters.valkey)],
    jobs: coreJobs(runtime, config),
    closeRuntime: () => runtime.close(),
    log: (event) => console.log(JSON.stringify(event)),
  });
  endProcessOnSignals(server);
}

runEntry('core', main);
