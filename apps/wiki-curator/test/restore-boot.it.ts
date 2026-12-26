import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { allBootChecks, nonCoreBootChecks, type BootChecks } from '@prometheus/boot';
import type { ProdCuratorConfig, VendorMode } from '@prometheus/config';
import { adminSqlOn, createScratchDatabase, itConnection } from '@prometheus/db/testing';
import type { SecretsPort } from '@prometheus/infra-ports';
import type { ProvenEgress } from '../src/composition/egress.js';
import { openProdRuntime } from '../src/composition/prod.js';

/**
 * [ENG-T8 P17.3-A][ARCHITECT-P17-3-RULING Q3][GDPR Art. 17] the curator and its seed job (both open `openProdRuntime` with `nonCoreBootChecks`, see prod-composition.test.ts) over a restored database, as
 * the real login `wiki_writer`: no Wiki work before the people erased after the backup are erased again. The whole start of both, through the image, is in deploy/selfhost/test/backup-restore.docker.test.ts.
 */
const DB = 'prometheus_p173a_curator_it';
const sql = (text: string): string => adminSqlOn(DB, text);

const AFTER_THE_CHECKS = 'AFTER_THE_CHECKS';

/** Opens the production runtime up to and including its database checks: what comes after them (a sealed `ops_admin`, the object store) a development cluster does not have. */
async function start(mode: VendorMode): Promise<string> {
  const { password = '', ...postgres } = itConnection('wiki_writer');
  const config = {
    profile: 'self-hosted',
    ai: { mode: 'replay' },
    postgres: { ...postgres, database: DB },
  } as unknown as ProdCuratorConfig;
  const secrets: SecretsPort = { getSecret: () => Promise.resolve(password) };
  const stopAfterThem: BootChecks = () => Promise.reject(new Error(AFTER_THE_CHECKS));
  try {
    await openProdRuntime(
      config,
      secrets,
      allBootChecks(nonCoreBootChecks(mode), stopAfterThem),
      {} as ProvenEgress,
    );
    return 'STARTED';
  } catch (error) {
    return (error as { codes?: readonly string[] }).codes?.join() ?? (error as Error).message;
  }
}

describe('[ENG-T8 P17.3-A] the curator over a restored database', () => {
  beforeAll(() => void createScratchDatabase(DB), 240_000);
  afterEach(() => void sql('DELETE FROM compliance.restore_window'));

  const open = (): void =>
    void sql(`INSERT INTO compliance.restore_window (backup_created_at) VALUES ('2026-12-01T00:00:00Z')`);

  it('refuses to start while the erasures are not applied', async () => {
    open();
    expect(await start('live')).toBe('RESTORE_REPLAY_PENDING');
  });

  it('CONTROL: with no restore, and while one only waits for its confirmation, it gets past the checks', async () => {
    expect(await start('live')).toBe(AFTER_THE_CHECKS);
    open();
    sql('SELECT compliance.restore_window_replayed()');
    expect(await start('live')).toBe(AFTER_THE_CHECKS);
  });

  it('refuses in a rehearsal too', async () => {
    sql('UPDATE ops.deployment_marker SET rehearsal_ever = true, first_rehearsal_at = now() WHERE singleton');
    expect(await start('rehearsal')).toBe(AFTER_THE_CHECKS); // CONTROL
    open();
    expect(await start('rehearsal')).toBe('RESTORE_REPLAY_PENDING');
  });
});
