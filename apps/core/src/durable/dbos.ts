import { DBOS } from '@dbos-inc/dbos-sdk';

/**
 * DBOS Transact lifecycle of apps/core (ENG-T3 Q5, ENG-T4 consult item 4): system schema `dbos_core`, owned by its own
 * role `dbos_sys` and reached through its own direct connection. The schema is created by migration 0007 and its
 * tables by the migrator (`scripts/dbos-migrate.mjs`); the runtime launches with `runMigrations: false`, so no
 * application role ever runs DBOS DDL. Durable here: the voice post-call workflow (WF-11) and, since T5 M-B, the
 * Blueprint Compiler WF-02 and the WF-07 notices. The commerce workflows moved to the obligation machine, so the
 * application version was bumped (epoch 2) and runs of epoch 1 are never recovered by this code.
 * Workflows must be registered before `launchCoreDurable`.
 */
export const CORE_DBOS_APPLICATION_VERSION = 'core-wf-epoch-2';

export async function launchCoreDurable(
  systemDatabaseUrl: string,
  /** Only an IT that proves timers survive an application-version bump passes another version. */
  applicationVersion: string = CORE_DBOS_APPLICATION_VERSION,
): Promise<void> {
  DBOS.setConfig({
    name: 'prometheus-core',
    systemDatabaseUrl,
    systemDatabaseSchemaName: 'dbos_core',
    applicationVersion,
    runMigrations: false,
    logLevel: 'warn',
  });
  await DBOS.launch();
}

export async function shutdownCoreDurable(): Promise<void> {
  await DBOS.shutdown({ deregister: true });
}
