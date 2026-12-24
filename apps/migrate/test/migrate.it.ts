import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectAs,
  KyselyDeploymentMarker,
  loginAccepted,
  openSession,
  type Database,
  type SqlSession,
} from '@prometheus/db';
import { createScratchDatabase, itConnection } from '@prometheus/db/testing';
import { adminUrl } from '../../../scripts/env.mjs';
import { setRehearsalMarker } from '../src/marker.js';
import {
  assertRoleSettings,
  assertSealed,
  proveDevPasswordsFail,
  provisionRoles,
  type LoginPasswords,
} from '../src/roles.js';

/**
 * [P5b item 1][A1 H-2][N-4][M-4] the migrate steps on a real database: the deployment marker is set once and read by `KyselyDeploymentMarker`, role provisioning replaces every public
 * development password, sets the ops-api role bounds, seals `ops_admin` and drops the development logins. ROLES ARE CLUSTER-WIDE: this file changes every login of the Postgres it runs against,
 * so it runs only against a throwaway container (`PG_CONTAINER` names a `prometheus-probe-*` container, as for the rollback ITs) and puts the development logins back in `afterAll`.
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const container = process.env['PG_CONTAINER'] ?? '';
const probe = container.startsWith('prometheus-probe-');
const db = process.env['PG_DATABASE'] ?? '';

const random = (): string => randomBytes(24).toString('base64url');
const PASSWORDS: LoginPasswords = {
  app_core: random(),
  dbos_sys: random(),
  wiki_writer: random(),
  tel_ingest_login: random(),
  ops_api_server: random(),
};

const url = new URL(adminUrl(db));
/** A plain (non-TLS) session to the throwaway cluster: the probe Postgres has no certificate. */
const options = (user: string, password: string, database = db) => ({
  host: url.hostname,
  port: Number(url.port),
  database,
  user,
  password,
  sslmode: 'disable' as const,
});
const tryLogin = (user: string, password: string): Promise<boolean> => loginAccepted(options(user, password));

describe.skipIf(!probe)('[P5b item 1] migrate steps on a real database (throwaway Postgres only)', () => {
  let admin: SqlSession;
  const original: { app_core?: string; wiki_writer?: string } = {};

  beforeAll(async () => {
    original.app_core = itConnection('app_core').password;
    original.wiki_writer = itConnection('wiki_writer').password;
    admin = await openSession(options(decodeURIComponent(url.username), decodeURIComponent(url.password)));
  });

  afterAll(async () => {
    // put the development state back: db:dev-roles recreates the dev logins, then the two logins that migration 0001 created get the passwords the IT secrets files hold
    for (const [role, password] of Object.entries(original))
      await admin.query(`ALTER ROLE ${role} PASSWORD '${password}'`);
    await admin.end();
    execFileSync(process.execPath, ['scripts/db.mjs', 'dev-roles'], { cwd: REPO, stdio: 'inherit' });
  });

  it('the marker: false on a fresh database, set once by migrate, then read as true through KyselyDeploymentMarker (the reader the entries use)', async () => {
    // a database of its own: the marker never goes back, and the other files read the shared one as a database that was never rehearsed
    const database = createScratchDatabase('prometheus_migrate_marker_it');
    const admin = await openSession(
      options(decodeURIComponent(url.username), decodeURIComponent(url.password), database),
    );
    const reader: Database = await connectAs('app_core', { ...itConnection('app_core'), database });
    try {
      const marker = new KyselyDeploymentMarker(reader);
      expect(await marker.rehearsalEver()).toBe(false);
      await setRehearsalMarker(admin, undefined);
      expect(await marker.rehearsalEver()).toBe(true);
      // idempotent: a second run keeps the first timestamp
      const first = (await admin.query('SELECT first_rehearsal_at FROM ops.deployment_marker')).rows[0];
      await setRehearsalMarker(admin, undefined);
      expect((await admin.query('SELECT first_rehearsal_at FROM ops.deployment_marker')).rows[0]).toEqual(
        first,
      );
      // and it never goes back (the trigger of migration 0034)
      await expect(admin.query('UPDATE ops.deployment_marker SET rehearsal_ever = false')).rejects.toThrow();
    } finally {
      await reader.destroy();
      await admin.end();
    }
  });

  it('provisioning replaces the public development passwords and passes the deploy gates; a second run changes nothing', async () => {
    await provisionRoles(admin, PASSWORDS);
    await assertRoleSettings(admin);
    await assertSealed(admin);
    await proveDevPasswordsFail(tryLogin, PASSWORDS);
    await provisionRoles(admin, PASSWORDS);
    await assertRoleSettings(admin);
    const logins = await admin.query(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('ops_local', 'migrator_local', 'fb_analyst_login')`,
    );
    expect(logins.rows).toEqual([]);
  });

  it('CONTROL: with the role bounds removed the gate refuses; with a development password put back the negative test refuses', async () => {
    await admin.query('ALTER ROLE ops_api_server RESET statement_timeout');
    await expect(assertRoleSettings(admin)).rejects.toMatchObject({ code: 'ROLE_SETTINGS_MISSING' });
    await provisionRoles(admin, PASSWORDS);
    await assertRoleSettings(admin);
    await admin.query(`ALTER ROLE app_core PASSWORD 'dev_app_core'`);
    await expect(proveDevPasswordsFail(tryLogin, PASSWORDS)).rejects.toMatchObject({
      code: 'PASSWORD_NOT_APPLIED',
    });
    await provisionRoles(admin, PASSWORDS);
  });

  it('CONTROL: a stray member of ops_admin is revoked by provisioning, and the sealed gate refuses it when it is put back afterwards', async () => {
    await admin.query(`GRANT ops_admin TO tel_ingest_login`);
    await expect(assertSealed(admin)).rejects.toThrow(/ops_admin must have no member/);
    await provisionRoles(admin, PASSWORDS);
    await assertSealed(admin);
  });
});
