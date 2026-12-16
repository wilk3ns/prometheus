import { assertOpsAdminSealed, type SqlSession } from '@prometheus/db';
import { MigrateRefusal } from './errors.js';

/**
 * Production role provisioning (ADR-S-T8-07 `role-bootstrap`). Migrations create the group roles and, in 0001, two LOGIN roles with development passwords; no migration sets a production
 * password. This module is the one place that does, from files, and it removes the development logins `pnpm db:dev-roles` creates. The sequence is idempotent: a second run changes nothing.
 */

/** Login roles this stack runs with, the secret file that holds each password, and who uses it. */
export const LOGIN_SECRETS = {
  app_core: 'app_core_db_password',
  dbos_sys: 'dbos_sys_db_password',
  wiki_writer: 'wiki_writer_db_password',
  tel_ingest_login: 'tel_ingest_login_db_password',
  ops_api_server: 'ops_api_server_db_password',
} as const;
export type LoginRole = keyof typeof LOGIN_SECRETS;

/**
 * The passwords migration 0001 and `db:dev-roles` give (`dev_<role>`), which must NOT log in after provisioning (they are public in the repository). Built from the role name, never written out:
 * the image check refuses a development password literal anywhere in an image but migration 0001 itself, and this module ships in the migrate image.
 */
export const DEV_PASSWORDS: Readonly<Record<string, string>> = Object.fromEntries(
  ['app_core', 'wiki_writer', 'dbos_sys', 'tel_ingest_login', 'ops_api_server'].map((role) => [
    role,
    `dev_${role}`,
  ]),
);

/** Roles that exist only on a developer database (`db:dev-roles`): dropped here. */
export const DEV_LOGINS = ['ops_local', 'migrator_local', 'fb_analyst_login'] as const;

/**
 * R1 early read M-7: the login roles the migrations create themselves. 0001 creates `wiki_writer` and `app_core` (`IF NOT EXISTS`, with the public development passwords) and 0007 creates `dbos_sys`
 * (`IF NOT EXISTS`, no password). Every other login (`tel_ingest_login`, `ops_api_server`) is created only by {@link provisioningStatements}, after the migrations. Created HERE, before `dbmate up`, with
 * the real password and the same attributes the migrations would give (`LOGIN`, nothing else), the migrations' guarded `CREATE ROLE` is skipped, and a development password never works at any moment.
 */
export const MIGRATION_LOGIN_ROLES = [
  'app_core',
  'wiki_writer',
  'dbos_sys',
] as const satisfies readonly LoginRole[];

/** The three role-level bounds of the ops-api login (reviewer R3 M-4); the same values as `OPS_API_SERVER_TIMEOUTS_SQL` of `scripts/db.mjs`. They bound stuck code, not an attacker. */
export const OPS_API_SERVER_SETTINGS = {
  statement_timeout: '10s',
  lock_timeout: '5s',
  idle_in_transaction_session_timeout: '5s',
} as const;

const PASSWORD = /^[A-Za-z0-9_-]{24,128}$/;

export type LoginPasswords = Readonly<Record<LoginRole, string>>;

/** A password reaches SQL only as a literal of this closed alphabet; anything else is refused before a statement is built. */
export function assertPasswordFormat(role: string, password: string): void {
  if (!PASSWORD.test(password) || /^dev_/i.test(password))
    throw new MigrateRefusal(
      'SECRET_FORMAT',
      `the password of ${role} is not 24 to 128 characters of [A-Za-z0-9_-] or is a dev placeholder`,
    );
}

const lit = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** The statements of one provisioning run, in order. Pure, so the order and the absence of a development login are testable without a database. */
export function provisioningStatements(passwords: LoginPasswords): readonly string[] {
  for (const [role, password] of Object.entries(passwords)) assertPasswordFormat(role, password);
  return [
    'SELECT pg_advisory_xact_lock(7240001)',
    ...(['tel_ingest_login', 'ops_api_server'] as const).map(
      (role) =>
        `DO $c$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN; END IF; END $c$`,
    ),
    ...Object.entries(passwords).map(([role, password]) => `ALTER ROLE ${role} PASSWORD ${lit(password)}`),
    'REVOKE telemetry_writer FROM tel_ingest_login',
    'GRANT telemetry_writer TO tel_ingest_login WITH INHERIT FALSE, SET TRUE',
    'REVOKE app_core FROM ops_api_server',
    'REVOKE ops_api FROM ops_api_server',
    'REVOKE ops_admin FROM ops_api_server',
    'GRANT ops_api TO ops_api_server WITH INHERIT TRUE, SET FALSE',
    ...Object.entries(OPS_API_SERVER_SETTINGS).map(
      ([name, value]) => `ALTER ROLE ops_api_server SET ${name} = '${value}'`,
    ),
    ...DEV_LOGINS.map((role) => `DROP ROLE IF EXISTS ${role}`),
    // nothing that serves traffic may hold ops_admin: only superusers and `migrator` stay
    `DO $s$ DECLARE m record; BEGIN
       FOR m IN SELECT u.rolname FROM pg_auth_members a JOIN pg_roles u ON u.oid = a.member
                 WHERE a.roleid = 'ops_admin'::regrole AND NOT u.rolsuper AND u.rolname <> 'migrator'
       LOOP EXECUTE format('REVOKE ops_admin FROM %I', m.rolname); END LOOP;
     END $s$`,
  ];
}

/** The statements that run BEFORE the migrations (see {@link MIGRATION_LOGIN_ROLES}): create each role with its real password, or set the real password on one that already exists. Pure. */
export function preMigrationStatements(passwords: LoginPasswords): readonly string[] {
  for (const [role, password] of Object.entries(passwords)) assertPasswordFormat(role, password);
  return MIGRATION_LOGIN_ROLES.map((role) => {
    const password = lit(passwords[role]);
    return `DO $c$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} LOGIN PASSWORD ${password}; ELSE ALTER ROLE ${role} PASSWORD ${password}; END IF; END $c$`;
  });
}

/** Runs {@link preMigrationStatements} in one transaction, as the database administrator, before `dbmate up`. */
export async function createMigrationLoginRoles(
  client: SqlSession,
  passwords: LoginPasswords,
): Promise<void> {
  const statements = preMigrationStatements(passwords);
  await client.query('BEGIN');
  try {
    for (const statement of statements) await client.query(statement);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Applies {@link provisioningStatements} in one transaction. */
export async function provisionRoles(client: SqlSession, passwords: LoginPasswords): Promise<void> {
  const statements = provisioningStatements(passwords);
  await client.query('BEGIN');
  try {
    for (const statement of statements) await client.query(statement);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Deploy gate (conditions P5, M-4): the ops-api login carries exactly the three role-level bounds in `pg_db_role_setting` (rolconfig), whatever the migrations or an operator did. */
export async function assertRoleSettings(client: SqlSession): Promise<void> {
  const { rows } = await client.query<{ rolconfig: string[] | null }>(
    `SELECT rolconfig FROM pg_roles WHERE rolname = 'ops_api_server'`,
  );
  const have = new Set(rows[0]?.rolconfig ?? []);
  const missing = Object.entries(OPS_API_SERVER_SETTINGS)
    .map(([name, value]) => `${name}=${value}`)
    .filter((entry) => !have.has(entry));
  if (missing.length > 0)
    throw new MigrateRefusal(
      'ROLE_SETTINGS_MISSING',
      `ops_api_server lacks ${missing.join(', ')} in rolconfig`,
    );
}

/** `ops_admin` has no member besides superusers and `migrator`, and no development login survives (the production boot check of core and ops-api, made at deploy time too). */
export async function assertSealed(client: SqlSession): Promise<void> {
  const members = await client.query<{ name: string; superuser: boolean }>(
    `SELECT u.rolname AS name, u.rolsuper AS superuser FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member WHERE m.roleid = 'ops_admin'::regrole`,
  );
  assertOpsAdminSealed(members.rows);
  const dev = await client.query<{ rolname: string }>(
    `SELECT rolname FROM pg_roles WHERE rolname = ANY($1)`,
    [[...DEV_LOGINS]],
  );
  if (dev.rows.length > 0)
    throw new MigrateRefusal('DEV_LOGIN_PRESENT', dev.rows.map((r) => r.rolname).join(', '));
}

/** Opens a session as `user` with `password`; resolves true when the server accepts it. Only an authentication failure (28P01 / 28000) is "refused"; any other error is thrown. */
export type TryLogin = (user: string, password: string) => Promise<boolean>;

/**
 * The negative test (ADR-S-T8-07): every public development password must fail to log in, and the real password must succeed (otherwise a failing login proves nothing). A development password
 * that works is `DEV_PASSWORD_STILL_VALID`.
 */
export async function proveDevPasswordsFail(tryLogin: TryLogin, passwords: LoginPasswords): Promise<void> {
  for (const [role, real] of Object.entries(passwords)) {
    if (!(await tryLogin(role, real)))
      throw new MigrateRefusal('PASSWORD_NOT_APPLIED', `${role} does not accept its provisioned password`);
    const dev = DEV_PASSWORDS[role];
    if (dev !== undefined && (await tryLogin(role, dev)))
      throw new MigrateRefusal('DEV_PASSWORD_STILL_VALID', `${role} still accepts its development password`);
  }
}
