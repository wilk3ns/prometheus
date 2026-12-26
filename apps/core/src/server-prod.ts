#!/usr/bin/env node
import { loadProdCoreConfig } from '@prometheus/config';
import { openSecrets } from '@prometheus/infra-adapters/file-secrets';
import { openCoreRuntime } from './bootstrap.js';
import { buildProdAdapters } from './composition/prod.js';
import { coreSecretNames } from './composition/prod-secrets.js';
import { allBootChecks, restoreCheck } from './composition/restore-check.js';
import { buildApp } from './http/app.js';
import { coreJobs, logSweepJobsRegistered } from './serve/core-jobs.js';
import { deploymentMarkerCheck } from '@prometheus/boot';
import { runEntry } from '@prometheus/boot';
import { capabilityNotices } from './serve/notices.js';
import { databaseCheck, valkeyCheck } from './serve/readiness.js';
import { withValkeyPassword } from '@prometheus/boot';
import { endProcessOnSignals, fetchApp, productionListener, startManagedServer } from '@prometheus/serve';

/**
 * The PRODUCTION core entry (ADR-S-T8-02/-03): the one process of the `core` image. It loads `loadProdCoreConfig` (every startup refusal of ADR-S-T8-01, the imprint gate included), reads its
 * secrets only through a `FileSecretsAdapter` in production mode with the allow-list of this configuration, composes `buildProdAdapters`, and refuses to start when the database's deployment marker contradicts `VENDOR_MODE` (`assertDeploymentMarker`, both directions). It mounts no dev route (`devRoutes` is empty and the dev route prefix is not in this build's route table). Dependency-cruiser `prod-entry-never-local` keeps every
 * local adapter, dev composition and compose mock out of everything this file can reach.
 */
async function main(): Promise<void> {
  const config = loadProdCoreConfig(process.env);
  const secrets = openSecrets(config.secrets, coreSecretNames(config));
  for (const notice of capabilityNotices('core', config.vendors, config.documents))
    console.log(JSON.stringify(notice));
  const credentialed = await withValkeyPassword(config, secrets);
  // the listener rules need no connection, so they refuse before anything is opened: a wildcard bind, a missing, expired or wrong certificate
  const listener = await productionListener({
    service: 'core',
    profile: config.profile,
    bindAddress: process.env['HTTP_BIND_ADDRESS'],
    secrets,
  });
  const adapters = await buildProdAdapters(credentialed, secrets);
  const runtime = await openCoreRuntime(
    config,
    config.ai,
    adapters,
    allBootChecks(
      deploymentMarkerCheck(config.deployment.vendorMode),
      restoreCheck(config.deployment.vendorMode),
    ),
  );
  const { fetch } = buildApp({ ...runtime, devRoutes: [] });
  // COMMERCE_DRIVE: the settlement workers run in this process (4 per replica, 1 reserved for payments / disputes)
  logSweepJobsRegistered(runtime);
  runtime.commerce.driver.start();
  const server = await startManagedServer({
    service: 'core',
    app: fetchApp(fetch),
    transport: listener.transport,
    port: config.httpPort,
    hostname: listener.hostname,
    checks: [databaseCheck(runtime.db), valkeyCheck(adapters.valkey)],
    jobs: coreJobs(runtime, config),
    // R1 early read M-8: the settlement driver stops claiming when the drain starts, not after HTTP has drained
    stopClaiming: () => runtime.commerce.driver.stop(),
    closeRuntime: () => runtime.close(),
    log: (event) => console.log(JSON.stringify(event)),
  });
  endProcessOnSignals(server);
}

runEntry('core', main);
