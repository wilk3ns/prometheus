import { ConfigError, type VendorMode } from '@prometheus/config';
import { readRestoreState } from '@prometheus/db';
import { deploymentMarkerCheck, type BootChecks } from './marker-check.js';

/** A restored database is not served before the people erased after its backup are erased again, by no process and in no mode. */
const restoreReplayed =
  (waitsForConfirmation: boolean): BootChecks =>
  async (db) => {
    const state = await readRestoreState(db);
    if (state === 'REPLAY_PENDING')
      throw new ConfigError(
        [
          'RESTORE_REPLAY_PENDING: this database was restored from a backup and the erasures made since are not applied: run the restore replay',
        ],
        ['RESTORE_REPLAY_PENDING'],
      );
    if (state === 'AWAITING_CONFIRMATION' && waitsForConfirmation)
      throw new ConfigError(
        [
          'RESTORE_AWAITING_CONFIRMATION: this database was restored from a backup: do the list of the restore report, then confirm the restore',
        ],
        ['RESTORE_AWAITING_CONFIRMATION'],
      );
  };

/**
 * The core's rule. In live mode it also waits for a person: a restore brings back consents, orders and access that were taken back since, and the list of those is read before anything is sent or
 * charged, which only the core does. A rehearsal has nobody to protect with the second rule.
 */
export const restoreCheck = (vendorMode: VendorMode): BootChecks => restoreReplayed(vendorMode === 'live');

/** Every check in order; the first refusal stops the start. */
export const allBootChecks =
  (...checks: readonly BootChecks[]): BootChecks =>
  async (db) => {
    for (const check of checks) await check(db);
  };

/**
 * What the ops-api, the curator and its seed job ask of the database. They start while a restore waits for its confirmation: they send and charge nothing, and an operator may need the back office to
 * work the list of the restore.
 */
export const nonCoreBootChecks = (vendorMode: VendorMode): BootChecks =>
  allBootChecks(deploymentMarkerCheck(vendorMode), restoreReplayed(false));
