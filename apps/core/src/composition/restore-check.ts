import type { BootChecks } from '@prometheus/boot';
import { ConfigError, type VendorMode } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import { KyselyRestoreWindow, type RestoreState } from '../modules/compliance/index.js';

/**
 * A restored database is not served before the people erased after its backup are erased again, in any mode. In live mode it also waits for a person: a restore brings back consents, orders and access that
 * were taken back since, and the list of those is read before anything is sent or charged. A rehearsal has nobody to protect with the second rule.
 */
export function restoreCheck(
  vendorMode: VendorMode,
  read: (db: Database) => Promise<RestoreState> = (db) => new KyselyRestoreWindow(db).state(),
): BootChecks {
  return async (db) => {
    const state = await read(db);
    if (state === 'REPLAY_PENDING')
      throw new ConfigError(
        [
          'RESTORE_REPLAY_PENDING: this database was restored from a backup and the erasures made since are not applied: run the restore replay',
        ],
        ['RESTORE_REPLAY_PENDING'],
      );
    if (state === 'AWAITING_CONFIRMATION' && vendorMode === 'live')
      throw new ConfigError(
        [
          'RESTORE_AWAITING_CONFIRMATION: this database was restored from a backup: do the list of the restore report, then confirm the restore',
        ],
        ['RESTORE_AWAITING_CONFIRMATION'],
      );
  };
}

/** Every check in order; the first refusal stops the start. */
export const allBootChecks =
  (...checks: readonly BootChecks[]): BootChecks =>
  async (db) => {
    for (const check of checks) await check(db);
  };
