#!/usr/bin/env node
import { loadProdCoreConfig } from '@prometheus/config';
import { connectAs } from '@prometheus/db';
import { openSecrets } from '@prometheus/infra-adapters/file-secrets';
import { coreSecretNames } from './composition/prod-secrets.js';
import { KyselyTicketAlertStore } from './modules/ops/index.js';
import { runEntry } from './serve/entry.js';

/**
 * One read and exit (ENG-T8 P8b): `pnpm selfhost:status` runs this INSIDE the running `core` container and prints its one JSON line. It uses the core's own configuration and login (`app_core`, which
 * may SELECT the tickets): no new database role and no new grant. It composes nothing else: no server, no job, no vendor.
 */
async function main(): Promise<void> {
  const config = loadProdCoreConfig(process.env);
  const secrets = openSecrets(config.secrets, coreSecretNames(config));
  const db = await connectAs('app_core', {
    ...config.postgres,
    password: await secrets.getSecret('app_core_db_password'),
    applicationName: 'ticket-counts',
    maxConnections: 1,
  });
  try {
    console.log(JSON.stringify(await new KyselyTicketAlertStore(db).counts()));
  } finally {
    await db.destroy();
  }
}

runEntry('ticket-counts', main);
