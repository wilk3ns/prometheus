#!/usr/bin/env node
import { loadProdCoreConfig } from '@prometheus/config';
import { connectAs } from '@prometheus/db';
import { openSecrets } from '@prometheus/infra-adapters/file-secrets';
import { runEntry } from '@prometheus/boot';
import { openErasuresExport } from './composition/erasures-export.js';
import { coreSecretNames } from './composition/prod-secrets.js';
import { KyselyErasuresSource, writeErasuresExport } from './modules/compliance/index.js';

/**
 * One export and exit: what the core's daily job writes, now. `selfhost:backup --erasures-only` runs it, and `selfhost:down --purge-data` after the application stopped, so the last erasures of a
 * deployment are on record before its data goes. Prints `{"exported":"<file name>","erasures":n,"pending":n}`.
 */
async function main(): Promise<void> {
  const config = loadProdCoreConfig(process.env);
  const secrets = openSecrets(config.secrets, coreSecretNames(config));
  const db = await connectAs('app_core', {
    ...config.postgres,
    password: await secrets.getSecret('app_core_db_password'),
    applicationName: 'erasures-export',
    maxConnections: 1,
  });
  try {
    const payload = await new KyselyErasuresSource(db).read();
    const access = await openErasuresExport(config.erasuresExport, secrets);
    const written = await writeErasuresExport({ read: () => Promise.resolve(payload) }, access, new Date());
    console.log(
      JSON.stringify({
        exported: written.name,
        erasures: payload.ledger.length,
        pending: payload.pending.length,
      }),
    );
  } finally {
    await db.destroy();
  }
}

runEntry('erasures-export', main);
