import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adminSql } from './support/commerce-it.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * [T4-G2][consult-3 Q6] Role provisioning: migrations never set a LOGIN password; `pnpm db:dev-roles` (local profile
 * only) is the single place a dev password is applied.
 */
describe('[T4-G2][Q6] dbos_sys / ops_local provisioning', () => {
  it('0007 creates dbos_sys without a password: the migration text applied to a probe role leaves rolpassword NULL', () => {
    const file = readFileSync(
      `${REPO}db/migrations/2026120600007_t4_ma_timeouts_evidence_phase_ops_helpers.sql`,
      'utf8',
    );
    expect(file).not.toMatch(/PASSWORD\s*'/i);
    const block =
      /DO \$\$\s*BEGIN\s*IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'dbos_sys'\)[\s\S]*?END \$\$;/.exec(
        file,
      );
    expect(block, 'section-4 DO block present').not.toBeNull();
    const probe = (block?.[0] ?? '')
      .replaceAll('dbos_sys', 'dbos_sys_probe')
      .replace(/EXECUTE[\s\S]*?current_database\(\)\);\s*/, '');
    adminSql('DROP ROLE IF EXISTS dbos_sys_probe');
    try {
      adminSql(probe);
      expect(adminSql("SELECT rolpassword IS NULL FROM pg_authid WHERE rolname = 'dbos_sys_probe'")).toBe(
        't',
      );
      expect(adminSql("SELECT rolcanlogin FROM pg_roles WHERE rolname = 'dbos_sys_probe'")).toBe('t');
    } finally {
      adminSql('DROP ROLE IF EXISTS dbos_sys_probe');
    }
  });

  it('db:dev-roles is idempotent, grants ops_local INHERIT FALSE / SET TRUE and refuses a non-local profile', () => {
    const run = (env: Record<string, string>) =>
      execFileSync(process.execPath, [`${REPO}scripts/db.mjs`, 'dev-roles'], {
        env: { ...process.env, ...env },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    run({});
    run({});
    expect(
      adminSql(
        "SELECT m.inherit_option::text || ',' || m.set_option::text FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE r.rolname = 'ops_admin' AND u.rolname = 'ops_local'",
      ),
    ).toBe('false,true');
    expect(adminSql("SELECT rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'dbos_sys'")).toBe('t');
    expect(() => run({ INFRA_PROFILE: 'azure' })).toThrow();
  });

  it('[T6-M-A1c] roles are cluster-wide: eight CONCURRENT db:dev-roles runs all succeed (they queue on an advisory lock instead of `tuple concurrently updated`)', async () => {
    // measured without the lock (same eight runs, three rounds): 5, 4 and 2 of 8 died with `ERROR: tuple concurrently updated`
    const runs = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        promisify(execFile)(process.execPath, [`${REPO}scripts/db.mjs`, 'dev-roles'], {
          env: process.env,
          encoding: 'utf8',
        }),
      ),
    );
    expect(runs.filter((r) => r.status === 'rejected')).toEqual([]);
  }, 120_000);
});
