import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T7 M-P][migrations 0027 and 0028][guardrails: migrations reversible without loss of audit history] on a SCRATCH database: migrate through 0028 (the newest), then the real `down` of 0028 REFUSES (its DO guard, and the
 * `db.mjs rollback-check` preflight) while a back-office price set or a founder change of a price capability exists, runs once there is none and leaves EXACTLY the 0027 objects and privileges (catalog_price writable again,
 * no price_set, no pin on the orders), the 0027 down likewise restores 0026, and both ups apply again to the same objects (up -> down -> up).
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MIGRATIONS = join(REPO, 'db', 'migrations');
const COMPOSE = join(REPO, 'deploy', 'compose', 'compose.yaml');
const requireFromRoot = createRequire(`${REPO}package.json`);
const dbmateBin = (): string => {
  const manifest = requireFromRoot.resolve('dbmate/package.json');
  const bin =
    (JSON.parse(readFileSync(manifest, 'utf8')) as { bin: Record<string, string> }).bin['dbmate'] ?? '';
  return join(dirname(manifest), bin);
};
const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const urlOf = (database: string): string =>
  `postgres://${encodeURIComponent(env('PG_ADMIN_USER', 'postgres'))}:${encodeURIComponent(env('PG_ADMIN_PASSWORD', 'postgres_dev'))}@${env('PG_HOST', 'localhost')}:${env('PG_PORT', '5432')}/${database}?sslmode=disable`;

describe('[T7-M-P][0027, 0028] the downs: guarded, exact, and re-appliable', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n7`;
  const dirs: string[] = [];
  const dbmate = (dir: string, ...args: string[]): { status: number; out: string } => {
    const r = spawnSync(
      process.execPath,
      [dbmateBin(), '--url', urlOf(scratch), '--migrations-dir', dir, '--no-dump-schema', '--wait', ...args],
      {
        encoding: 'utf8',
      },
    );
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };
  const psql = (statement: string): string =>
    execFileSync(
      'docker',
      [
        ...(process.env['PG_CONTAINER']
          ? ['exec', '-i', process.env['PG_CONTAINER']]
          : ['compose', '-f', COMPOSE, 'exec', '-T', 'postgres']),
        'psql',
        '-U',
        env('PG_ADMIN_USER', 'postgres'),
        '-d',
        scratch,
        '-At',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        statement,
      ],
      { encoding: 'utf8' },
    ).trim();
  const migrationsBefore = (bound: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 't7mp-down-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  const through0026 = (): string => migrationsBefore('2026121500027');
  const through0027 = (): string => migrationsBefore('2026121500028');
  const through0028 = (): string => migrationsBefore('2026121500029');

  /** Everything 0027 and 0028 add, re-bodies or grant, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'column ' || attrelid::regclass || '.' || attname FROM pg_attribute WHERE attrelid IN ('identity.auth_session'::regclass, 'commerce.\"order\"'::regclass) AND attnum > 0 AND NOT attisdropped AND attname IN ('replaced_at', 'grace_used_at', 'price_set_id') ORDER BY 1",
      "SELECT 'table ' || c.oid::regclass || ' ' || coalesce(c.relacl::text, 'NULL') FROM pg_class c WHERE c.relnamespace = 'commerce'::regnamespace AND c.relname IN ('catalog_price', 'price_set') ORDER BY 1",
      "SELECT 'function ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.pronamespace = 'commerce'::regnamespace AND (p.proname LIKE 'price\\_%' OR p.proname IN ('active_price_set', 'order_pin_price_set')) ORDER BY 1",
      "SELECT 'index ' || indexname FROM pg_indexes WHERE indexname IN ('idx_auth_session_family_grace', 'idx_order_price_set', 'uq_price_set_scheduled') ORDER BY 1",
      "SELECT 'capability ' || capability FROM ops.role_permission WHERE capability LIKE 'PRICE\\_%' ORDER BY 1",
      "SELECT 'constraint ' || conname FROM pg_constraint WHERE conname = 'chk_rp_lock_price_decision'",
    ]
      .map(psql)
      .join('\n----\n');

  beforeAll(() => {
    dbmate(MIGRATIONS, 'drop');
  });
  afterAll(() => {
    dbmate(MIGRATIONS, 'drop');
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const preflight = (): { status: number; out: string } => {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'db.mjs'), 'rollback-check'], {
      encoding: 'utf8',
      env: { ...process.env, PG_DATABASE: scratch },
    });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };

  it('refuses while a back-office price set, or a founder change of a price capability, exists (the down AND the db.mjs preflight); changes nothing; counts only', () => {
    const up = dbmate(through0028(), 'up');
    expect(up.status, up.out).toBe(0);
    const s0028 = snapshot();
    expect(preflight().status, 'nothing stands yet').toBe(0);
    const admin = '88888888-8888-4888-8888-888888888888';
    const set = '99999999-9999-4999-8999-999999999999';
    psql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${admin}', 'down.it0028@example.test', 'Down IT', 'SUPER_ADMIN');
       INSERT INTO commerce.price_set (id, catalog, t1_eur_cents, t2_eur_cents, t3_eur_cents, effective_from, status, source, reason_code, proposed_by_admin_id, payload_sha256)
         VALUES ('${set}', 'OPTION_C_VAT_INCLUSIVE', 5100, 7400, 9700, now() + interval '3 days', 'PROPOSED', 'BACKOFFICE', 'CORRECTION', '${admin}', repeat('c', 64))`,
    );
    const refused = dbmate(through0028(), 'rollback');
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toMatch(/0028_DOWN_BLOCKED_PRICE_SET_HISTORY/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0028_PRICE_SET_STATE_EXISTS/);
    expect(check.out).toMatch(/BACKOFFICE_PRICE_SETS=1/);
    expect(check.out, 'counts only').not.toContain(set);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0028);
    psql(
      `ALTER TABLE commerce.price_set DISABLE TRIGGER ALL; DELETE FROM commerce.price_set WHERE id = '${set}'; ALTER TABLE commerce.price_set ENABLE TRIGGER ALL`,
    );
    expect(preflight().status, 'the set is gone: nothing stands').toBe(0);
    psql(
      `UPDATE ops.role_permission SET version = version + 1, updated_by_admin_id = '${admin}' WHERE capability = 'PRICE_CATALOG_WORK';
       INSERT INTO ops.role_permission_change (capability, change_kind, before_roles, after_roles, version_after, admin_user_id, step_up_challenge_sha256, reason)
         VALUES ('PRICE_CATALOG_WORK', 'SET', '{FINANCE_ANALYST,SUPER_ADMIN}', '{SUPER_ADMIN}', 2, '${admin}', repeat('b', 64), 'down it fixture')`,
    );
    const history = dbmate(through0028(), 'rollback');
    expect(history.status, history.out).not.toBe(0);
    expect(history.out).toMatch(/0028_DOWN_BLOCKED_RBAC_HISTORY/);
    expect(preflight().out).toMatch(/CAPABILITY_HISTORY=1/);
  }, 400_000);

  it('CONTROL: with nothing on record each down restores its predecessor EXACTLY, and each up applies again to the same objects', () => {
    dbmate(MIGRATIONS, 'drop');
    expect(dbmate(through0026(), 'up').status).toBe(0);
    const s0026 = snapshot();
    expect(dbmate(through0027(), 'up').status).toBe(0);
    const s0027 = snapshot();
    expect(dbmate(through0028(), 'up').status).toBe(0);
    const s0028 = snapshot();
    expect(s0028).not.toBe(s0027);
    expect(s0028).toContain('commerce.price_set');
    expect(s0028).toContain('price_set_approve');
    expect(s0027).toContain('replaced_at');
    expect(s0026).not.toContain('replaced_at');
    expect(preflight().status, preflight().out).toBe(0);
    const down28 = dbmate(through0028(), 'rollback');
    expect(down28.status, down28.out).toBe(0);
    expect(snapshot()).toBe(s0027);
    const down27 = dbmate(through0027(), 'rollback');
    expect(down27.status, down27.out).toBe(0);
    expect(snapshot()).toBe(s0026);
    expect(dbmate(through0028(), 'up').status).toBe(0);
    expect(snapshot()).toBe(s0028);
  }, 400_000);
});
