import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';

/**
 * [T5-G4][TECH_CONSULT-9 H4 / ADR-S-T5-01] the curator is the SOLE wiki writer. The verification inbox is core-owned and
 * PII-free; the only new privilege of the curator role is SELECT on it, and the core gained no write grant on `wiki.*` or any
 * access to the curator's `dbos` system schema. Each assertion has a control: a test-only GRANT makes it fail.
 */
const wikiWriteGrant = (role: string): boolean =>
  adminSql(
    `SELECT coalesce(bool_or(has_table_privilege('${role}', format('%I.%I', schemaname, tablename), 'INSERT,UPDATE,DELETE,TRUNCATE')), false)
       FROM pg_tables WHERE schemaname = 'wiki'`,
  ) === 't';
const appsPrivileges = (role: string): string =>
  adminSql(
    `SELECT coalesce(string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type), '')
       FROM information_schema.role_table_grants WHERE grantee = '${role}' AND table_schema = 'apps'`,
  );

describe('[T5-G4][H4] single-writer wiki: the inbox is the only bridge', () => {
  it('app_core has no INSERT / UPDATE / DELETE / TRUNCATE on any wiki table and no USAGE on the curator dbos schema', () => {
    expect(wikiWriteGrant('app_core')).toBe(false);
    expect(adminSql(`SELECT has_schema_privilege('app_core', 'dbos', 'USAGE')`)).toBe('f');
    expect(adminSql(`SELECT has_schema_privilege('app_core', 'wiki', 'CREATE')`)).toBe('f');
  });

  it('wiki_writer holds exactly SELECT on apps.wiki_verify_request among the apps tables (and USAGE on the schema, no CREATE)', () => {
    expect(appsPrivileges('wiki_writer')).toBe('wiki_curator_request:SELECT,wiki_verify_request:SELECT');
    expect(adminSql(`SELECT has_schema_privilege('wiki_writer', 'apps', 'USAGE')`)).toBe('t');
    expect(adminSql(`SELECT has_schema_privilege('wiki_writer', 'apps', 'CREATE')`)).toBe('f');
  });

  it('app_core may INSERT / SELECT / DELETE the inbox (and nothing like UPDATE), which carries no applicant or application column', () => {
    const t = `has_table_privilege('app_core', 'apps.wiki_verify_request'`;
    expect(adminSql(`SELECT ${t}, 'INSERT'), ${t}, 'SELECT'), ${t}, 'DELETE'), ${t}, 'UPDATE')`)).toBe(
      't|t|t|f',
    );
    expect(
      adminSql(
        `SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns
          WHERE table_schema = 'apps' AND table_name = 'wiki_verify_request'`,
      ),
    ).toBe('layer,node_key,season,expected_version,requested_at');
  });

  it('control: a test-only GRANT of INSERT to the curator or of UPDATE on the wiki to the core makes the assertions above fail', () => {
    try {
      adminSql('GRANT INSERT ON apps.wiki_verify_request TO wiki_writer');
      expect(appsPrivileges('wiki_writer')).not.toBe(
        'wiki_curator_request:SELECT,wiki_verify_request:SELECT',
      );
    } finally {
      adminSql('REVOKE INSERT ON apps.wiki_verify_request FROM wiki_writer');
    }
    expect(appsPrivileges('wiki_writer')).toBe('wiki_curator_request:SELECT,wiki_verify_request:SELECT');
    try {
      adminSql('GRANT UPDATE ON wiki.city_profile TO app_core');
      expect(wikiWriteGrant('app_core')).toBe(true);
    } finally {
      adminSql('REVOKE UPDATE ON wiki.city_profile FROM app_core');
    }
    expect(wikiWriteGrant('app_core')).toBe(false);
  });
});
