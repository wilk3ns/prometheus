import { afterEach, describe, expect, it } from 'vitest';
import { adminSql } from './testing.js';

const tablePrivileges = (role: string, table: string): string =>
  adminSql(
    `SELECT coalesce(string_agg(p, ',' ORDER BY p), '') FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
      WHERE has_table_privilege('${role}', '${table}', p)`,
  );
const columnPrivileges = (role: string, table: string): string =>
  adminSql(
    `SELECT coalesce(string_agg(column_name, ',' ORDER BY column_name), '') FROM information_schema.column_privileges
      WHERE grantee = '${role}' AND table_schema || '.' || table_name = '${table}' AND privilege_type = 'SELECT'`,
  );

afterEach(() => {
  adminSql(
    `REVOKE DELETE ON apps.wiki_curator_request FROM app_core; REVOKE SELECT (email) ON ops.admin_user FROM wiki_writer`,
  );
});

/** [T6-M-A1][TC-21 A-4][TC-20 M-03] the curator inbox is append-only for app_core; the curator reads three columns of ops.admin_user. */
describe('[T6-M-A1] pinned 0017 privileges', () => {
  it('[A-4] app_core holds exactly SELECT, INSERT on apps.wiki_curator_request; CONTROL: a test GRANT DELETE breaks the pin', () => {
    expect(tablePrivileges('app_core', 'apps.wiki_curator_request')).toBe('INSERT,SELECT');
    adminSql('GRANT DELETE ON apps.wiki_curator_request TO app_core');
    expect(tablePrivileges('app_core', 'apps.wiki_curator_request')).toBe('DELETE,INSERT,SELECT');
  });

  it('[M-03] wiki_writer can SELECT exactly {id, role, status} of ops.admin_user; CONTROL: a test GRANT on email shows up', () => {
    expect(columnPrivileges('wiki_writer', 'ops.admin_user')).toBe('id,role,status');
    adminSql('GRANT SELECT (email) ON ops.admin_user TO wiki_writer');
    expect(columnPrivileges('wiki_writer', 'ops.admin_user')).toBe('email,id,role,status');
  });
});
