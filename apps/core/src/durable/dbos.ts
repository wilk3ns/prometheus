import { DBOS } from '@dbos-inc/dbos-sdk';

/**
 * DBOS Transact lifecycle of apps/core (ENG-T3 Q5, ENG-T4 consult item 4): system schema `dbos_core`, owned by its own
 * role `dbos_sys` and reached through its own direct connection. The schema is created by migration 0007 and its
 * tables by the migrator (`scripts/dbos-migrate.mjs`); the runtime launches with `runMigrations: false`, so no
 * application role ever runs DBOS DDL. After M-A only the voice post-call workflow (WF-11) is durable here: the
 * commerce workflows moved to the obligation machine, so the application version was bumped (epoch 2) and runs of
 * epoch 1 are never recovered by this code.
 * Workflows must be registered before `launchCoreDurable`.
 */
export const CORE_DBOS_APPLICATION_VERSION = 'core-wf-epoch-2';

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
