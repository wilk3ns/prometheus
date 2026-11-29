import { DBOS } from '@dbos-inc/dbos-sdk';

/**
 * DBOS Transact lifecycle of apps/core (ENG-T3 Q5): system schema `dbos_core`, connecting as `app_core`. The schema
 * is created (owned by app_core) by migration 0003 and its tables by the migrator (`scripts/dbos-migrate.mjs`);
 * the runtime launches with `runMigrations: false`, so app_core never runs DBOS DDL.
 * Workflows (WF-11) must be registered before `launchCoreDurable`.
 */
export const CORE_DBOS_APPLICATION_VERSION = 'core-wf-epoch-1';

export async function launchCoreDurable(systemDatabaseUrl: string): Promise<void> {
  DBOS.setConfig({
    name: 'prometheus-core',
    systemDatabaseUrl,
    systemDatabaseSchemaName: 'dbos_core',
    applicationVersion: CORE_DBOS_APPLICATION_VERSION,
    runMigrations: false,
    logLevel: 'warn',
  });
  await DBOS.launch();
}

export async function shutdownCoreDurable(): Promise<void> {
  await DBOS.shutdown({ deregister: true });
}
