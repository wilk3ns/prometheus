import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adminSql } from './admin-sql.js';
import { withRawLogin, type RawSession } from './raw-login.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MIGRATION = readFileSync(
  `${REPO}db/migrations/2026120700011_t5_migrator_blueprint_vault_and_commerce.sql`,
  'utf8',
);
const SCHEMAS = "'wiki','econ','identity','intake','matching','commerce','compliance','apps','vault'";

function devRoles(): void {
  execFileSync(process.execPath, [`${REPO}scripts/db.mjs`, 'dev-roles'], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function migratorLocalPassword(): string {
  const file = join(process.env['SECRETS_DIR'] ?? `${REPO}.secrets`, 'migrator_local_db_password');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'dev_migrator_local';
}

const asMigratorLocal = <T>(work: (session: RawSession) => Promise<T>): Promise<T> =>
  withRawLogin({ user: 'migrator_local', password: migratorLocalPassword() }, work);

/** [A6][ENG-T5 section 2.1 / TECH_CONSULT-9 H1,H2] the non-superuser migrator owns every app object. */
describe('[A6] non-superuser migrator', () => {
  it('H2: 0011 is recorded in schema_migrations and RESET ROLE is the LAST statement of its up section', () => {
    expect(adminSql("SELECT count(*) FROM public.schema_migrations WHERE version = '2026120700011'")).toBe(
      '1',
    );
    const up = MIGRATION.slice(MIGRATION.indexOf('-- migrate:up'), MIGRATION.indexOf('-- migrate:down'));
    const statements = up
      .replace(/--.*$/gm, '')
      .split(/;\s*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.at(-1)).toBe('RESET ROLE');
    expect(statements.filter((s) => s === 'RESET ROLE')).toHaveLength(1);
    expect(up).not.toMatch(/pg_catalog\.current_user/i);
  });

  it('migrator is NOLOGIN, NOSUPERUSER, NOBYPASSRLS and owns the 9 schemas, every table and every SECURITY DEFINER function', () => {
    expect(
      adminSql(
        "SELECT rolsuper::text || rolbypassrls::text || rolcanlogin::text FROM pg_roles WHERE rolname = 'migrator'",
      ),
    ).toBe('falsefalsefalse');
    expect(
      adminSql(
        `SELECT count(*) FROM pg_namespace WHERE nspname IN (${SCHEMAS}) AND pg_get_userbyid(nspowner) <> 'migrator'`,
      ),
    ).toBe('0');
    expect(
      adminSql(
        `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN (${SCHEMAS}) AND c.relkind IN ('r','p','v','m')
            AND pg_get_userbyid(c.relowner) <> 'migrator'`,
      ),
    ).toBe('0');
    expect(
      adminSql(
        `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
          WHERE n.nspname IN (${SCHEMAS}) AND p.prosecdef AND (r.rolname <> 'migrator' OR r.rolsuper OR r.rolbypassrls)`,
      ),
    ).toBe('0');
    expect(
      adminSql(
        `SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN (${SCHEMAS}) AND NOT coalesce(array_to_string(p.proconfig, ',') LIKE 'search_path=pg_catalog,%', false)`,
      ),
    ).toBe('0');
  });

  it('no runtime or ops role is a member of migrator (control: a membership grant is detected)', () => {
    const members = `SELECT count(*) FROM pg_roles rt WHERE rt.rolname IN ('app_core','wiki_writer','ops_local','ops_admin','dbos_sys') AND pg_has_role(rt.oid, 'migrator', 'MEMBER')`;
    expect(adminSql(members)).toBe('0');
    adminSql('GRANT migrator TO app_core');
    try {
      expect(adminSql(members)).toBe('1');
    } finally {
      adminSql('REVOKE migrator FROM app_core');
    }
    expect(adminSql(members)).toBe('0');
  });

  it('migrator_local reaches migrator only through an explicit SET ROLE and runs DDL as a non-superuser', async () => {
    devRoles();
    expect(
      adminSql(
        "SELECT m.inherit_option::text || ',' || m.set_option::text FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE r.rolname = 'migrator' AND u.rolname = 'migrator_local'",
      ),
    ).toBe('false,true');
    await asMigratorLocal(async (c) => {
      const before = await c.query('CREATE TABLE apps.migrator_probe (id int)').then(
        () => 'created',
        (error: { code?: string }) => error.code,
      );
      expect(before, 'login role itself has no DDL right on apps').toBe('42501');
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE migrator');
      const who = await c.query<{ current_user: string; is_super: string }>(
        "SELECT current_user, current_setting('is_superuser') AS is_super",
      );
      expect(who.rows[0]).toEqual({ current_user: 'migrator', is_super: 'off' });
      await c.query('CREATE TABLE apps.migrator_probe (id int)');
      const owner = await c.query<{ o: string }>(
        "SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE oid = 'apps.migrator_probe'::regclass",
      );
      expect(owner.rows[0]?.o).toBe('migrator');
      await c.query('ROLLBACK');
    });
  });

  it('H4/H5 privilege contract: app_core cannot write wiki.*/dbos, wiki_writer reaches apps only through SELECT on wiki_verify_request', () => {
    expect(
      adminSql(
        `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'wiki' AND c.relkind = 'r'
            AND (has_table_privilege('app_core', c.oid, 'INSERT') OR has_table_privilege('app_core', c.oid, 'UPDATE') OR has_table_privilege('app_core', c.oid, 'DELETE'))`,
      ),
    ).toBe('0');
    expect(adminSql("SELECT has_schema_privilege('app_core', 'dbos', 'USAGE')")).toBe('f');
    expect(
      adminSql(
        `SELECT string_agg(c.relname || ':' || p.priv, ',' ORDER BY c.relname, p.priv)
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) AS p(priv)
          WHERE n.nspname = 'apps' AND c.relkind = 'r' AND has_table_privilege('wiki_writer', c.oid, p.priv)`,
      ),
    ).toBe('wiki_curator_request:SELECT,wiki_verify_request:SELECT');
    // control: a test-only INSERT grant is visible to the same probe (the probe can fail)
    adminSql('GRANT INSERT ON apps.wiki_verify_request TO wiki_writer');
    try {
      expect(adminSql("SELECT has_table_privilege('wiki_writer','apps.wiki_verify_request','INSERT')")).toBe(
        't',
      );
    } finally {
      adminSql('REVOKE INSERT ON apps.wiki_verify_request FROM wiki_writer');
    }
    // app_core can never INSERT into the erasure queue (only the SECURITY DEFINER trigger can)
    expect(adminSql("SELECT has_table_privilege('app_core','vault.blob_erasure_queue','INSERT')")).toBe('f');
    expect(adminSql("SELECT has_table_privilege('app_core','vault.blob_erasure_queue','DELETE')")).toBe('t');
  });
});
