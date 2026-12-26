import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadAiConfig, loadOpsApiConfig, type VendorMode } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { KyselyDeploymentMarker, connectAs } from '@prometheus/db';
import { adminSqlOn, createScratchDatabase, itConnection } from '@prometheus/db/testing';
import { FileSecretsAdapter } from '@prometheus/infra-adapters/local';
import { openDevRuntime } from '../src/composition/dev.js';
import { openOpsApi } from '../src/composition/ops-api.js';
import { deploymentMarkerCheck, nonCoreBootChecks, type BootChecks } from '@prometheus/boot';
import { opsApiLoginOptions } from './support/ops-api-it.js';
import { restoreWindows } from './support/restore-window-it.js';

/**
 * [P5b-2 H-1][A1 H-2][P4/P5 s2] the two-way deployment marker through the REAL runtimes. `openCoreRuntime` (via the dev composition) and `openOpsApi` are opened over migrated scratch
 * databases whose marker is false (`prometheus_p5b2_mfalse_it`) and true (`prometheus_p5b2_mtrue_it`), with the real `deploymentMarkerCheck` reading the real `ops.deployment_marker`: live over
 * true and rehearsal over false refuse with their code and leave no pool open; the other two states start. Deleting the `bootChecks` call of `bootstrap.ts` or of `composition/ops-api.ts` turns the
 * refusal rows red. `KyselyDeploymentMarker` itself is tested on the same databases, including the missing-row throw (a scratch database of its own).
 */
const FALSE_DB = 'prometheus_p5b2_mfalse_it';
const TRUE_DB = 'prometheus_p5b2_mtrue_it';
const NOROW_DB = 'prometheus_p5b2_norow_it';

const sessionsOf = (database: string, application: string): number =>
  Number(
    adminSqlOn(
      database,
      `SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND application_name = '${application}'`,
    ),
  );

const coreEnv = (database: string): Record<string, string | undefined> => ({
  ...process.env,
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  MAIL_FAKE_EVENTS: 'off',
  PG_DATABASE: database,
});

async function openCore(database: string, mode: VendorMode) {
  return openDevRuntime(loadCoreConfig(coreEnv(database)), loadAiConfig(coreEnv(database)), () => undefined, {
    bootChecks: deploymentMarkerCheck(mode),
  });
}

function opsApiConfig(database: string) {
  const login = opsApiLoginOptions('it-p5b2', 2);
  const url = new URL(`postgres://${login.host}:${String(login.port)}/${database}`);
  url.username = 'ops_api_server';
  url.password = login.password;
  return loadOpsApiConfig({
    ...process.env,
    INFRA_PROFILE: 'dev-test',
    OPS_API_SERVER_DATABASE_URL: url.toString(),
    PG_DATABASE: database,
  });
}

async function openOpsWith(database: string, checks: BootChecks) {
  const config = opsApiConfig(database);
  if (config.secrets.kind !== 'dir') throw new Error('the dev-test profile reads a secrets directory');
  return openOpsApi(config, new FileSecretsAdapter(config.secrets.dir), checks);
}
const openOps = (database: string, mode: VendorMode) => openOpsWith(database, deploymentMarkerCheck(mode));

const refusal = async (open: () => Promise<{ close(): Promise<void> }>): Promise<unknown> => {
  try {
    await (await open()).close();
    return undefined;
  } catch (error) {
    return error;
  }
};

describe('[P5b-2 H-1][A1 H-2] the marker check through the real core and ops-api runtimes', () => {
  beforeAll(() => {
    createScratchDatabase(FALSE_DB);
    createScratchDatabase(TRUE_DB);
    adminSqlOn(
      TRUE_DB,
      'UPDATE ops.deployment_marker SET rehearsal_ever = true, first_rehearsal_at = now() WHERE singleton',
    );
  }, 240_000);

  describe.each([
    ['core', 'core', openCore],
    ['ops-api', 'ops-api', openOps],
  ] as const)('%s', (_name, application, open) => {
    it('live over a TRUE marker: REHEARSAL_DATA_PRESENT, and the pool is closed', async () => {
      const error = await refusal(() => open(TRUE_DB, 'live'));
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).codes).toEqual(['REHEARSAL_DATA_PRESENT']);
      expect(sessionsOf(TRUE_DB, application)).toBe(0);
    });

    it('rehearsal over a FALSE marker: REHEARSAL_MARKER_MISSING, and the pool is closed', async () => {
      const error = await refusal(() => open(FALSE_DB, 'rehearsal'));
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).codes).toEqual(['REHEARSAL_MARKER_MISSING']);
      expect(sessionsOf(FALSE_DB, application)).toBe(0);
    });

    it('live over a FALSE marker starts (control)', async () => {
      expect(await refusal(() => open(FALSE_DB, 'live'))).toBeUndefined();
    });

    it('rehearsal over a TRUE marker starts (control)', async () => {
      expect(await refusal(() => open(TRUE_DB, 'rehearsal'))).toBeUndefined();
    });
  });

  // the core's own rows are in t8-restore-replay.it.ts, the curator's in apps/wiki-curator/test/restore-boot.it.ts
  describe.each([
    ['live', FALSE_DB],
    ['rehearsal', TRUE_DB],
  ] as const)(
    '[ENG-T8 P17.3-A][GDPR Art. 17] the ops-api over a restored database, VENDOR_MODE=%s',
    (mode, database) => {
      const sql = (text: string): string => adminSqlOn(database, text);
      const windows = restoreWindows(sql);
      const start = (): Promise<unknown> => refusal(() => openOpsWith(database, nonCoreBootChecks(mode)));
      afterEach(() => windows.closeAll());

      it('refuses to start while the erasures are not applied: RESTORE_REPLAY_PENDING, and the pool is closed', async () => {
        windows.open('2026-12-01T00:00:00Z');
        expect(await start()).toMatchObject({ codes: ['RESTORE_REPLAY_PENDING'] });
        expect(sessionsOf(database, 'ops-api')).toBe(0);
      });

      it('CONTROL: it starts with no restore, and while one only waits for its confirmation (the operator needs the back office to do the list)', async () => {
        expect(await start()).toBeUndefined();
        windows.open('2026-12-01T00:00:00Z');
        sql('SELECT compliance.restore_window_replayed()');
        expect(windows.rows()).toBe('true|false');
        expect(await start()).toBeUndefined();
      });
    },
  );
});

describe('[P5b-2 H-1] KyselyDeploymentMarker on a real database', () => {
  const reader = async (database: string): Promise<KyselyDeploymentMarker & { destroy(): Promise<void> }> => {
    const db = await connectAs('app_core', { ...itConnection('app_core'), database });
    return Object.assign(new KyselyDeploymentMarker(db), { destroy: () => db.destroy() });
  };

  beforeAll(() => {
    createScratchDatabase(NOROW_DB);
  }, 120_000);

  it('reads false on a fresh database and true once the marker is set, as app_core', async () => {
    const [off, on] = [await reader(FALSE_DB), await reader(TRUE_DB)];
    try {
      expect(await off.rehearsalEver()).toBe(false);
      expect(await on.rehearsalEver()).toBe(true);
    } finally {
      await off.destroy();
      await on.destroy();
    }
  });

  it('a missing marker row throws (it never reads as false), so a boot over it refuses', async () => {
    adminSqlOn(NOROW_DB, 'ALTER TABLE ops.deployment_marker DISABLE TRIGGER USER');
    adminSqlOn(NOROW_DB, 'DELETE FROM ops.deployment_marker');
    const marker = await reader(NOROW_DB);
    try {
      await expect(marker.rehearsalEver()).rejects.toThrow('no row');
    } finally {
      await marker.destroy();
    }
    expect(await refusal(() => openCore(NOROW_DB, 'live'))).toBeInstanceOf(Error);
    expect(sessionsOf(NOROW_DB, 'core')).toBe(0);
  });
});
