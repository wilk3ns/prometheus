import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T7 M-0.2][migration 0026][guardrails: migrations reversible without loss of audit history] on a SCRATCH database: migrate through 0026 (its own newest), then the real `down` REFUSES (its DO guard, and the `db.mjs rollback-check` preflight) while a CB-04 paid-flag
 * re-audit request or a founder change of one of its two route capabilities exists, runs once there is none and leaves EXACTLY the 0025 objects and privileges, and the up applies again to the same
 * objects (up -> down -> up).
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

describe('[T7-M-0.2][0026] the down: guarded, exact, and re-appliable', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n6`;
  const dirs: string[] = [];
  const dbmate = (dir: string, ...args: string[]): { status: number; out: string } => {
    const r = spawnSync(
      process.execPath,
      [dbmateBin(), '--url', urlOf(scratch), '--migrations-dir', dir, '--no-dump-schema', '--wait', ...args],
      { encoding: 'utf8' },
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
    const dir = mkdtempSync(join(tmpdir(), 't7m02-down-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  const through0025 = (): string => migrationsBefore('2026121400026');
  // this file's own newest migration is 0026: later ones (0027 grace, 0028 price sets) must not be the ones `rollback` undoes here
  let ownDir: string | undefined;
  const own = (): string => (ownDir ??= migrationsBefore('2026121500027'));

  /** Everything 0026 adds, re-bodies or constrains, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'apps.wiki_curator_request'::regclass AND conname IN ('chk_wcr_source', 'wiki_curator_request_kind_check') ORDER BY 1",
      "SELECT 'column ' || attname || ' ' || coalesce(attacl::text, 'NULL') FROM pg_attribute WHERE attrelid = 'apps.application'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
      "SELECT 'function ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.proname = 'fn_enrich_feedback' AND p.pronamespace = 'fb'::regnamespace ORDER BY 1",
      "SELECT 'capability ' || capability FROM ops.role_permission WHERE capability IN ('EXPERIMENT_WORK', 'CHANNEL_SPEND_WORK') ORDER BY 1",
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

  const request = '66666666-6666-4666-8666-666666666666';
  const stageReaudit = (): void =>
    void psql(
      `INSERT INTO apps.wiki_curator_request (id, kind, source, layer, node_key, season, payload_json, payload_sha256, reason, dedupe_key)
       VALUES ('${request}', 'PAID_FLAG_REAUDIT', 'CB04_BREAKER', 'PROGRAM_SPEC', 'k:down', '2027-FALL',
               '{"kind":"PAID_FLAG_REAUDIT","layer":"PROGRAM_SPEC","node_key":"k:down","season":"2027-FALL"}'::jsonb, repeat('a', 64), 'down it fixture', 'down-it-0026')`,
    );

  it('refuses while a paid-flag re-audit request exists, and while a founder change of a new capability exists (the down AND the db.mjs preflight); changes nothing; counts only', () => {
    const up = dbmate(own(), 'up');
    expect(up.status, up.out).toBe(0);
    const s0026 = snapshot();
    expect(preflight().status, 'nothing stands yet').toBe(0);
    stageReaudit();
    const refused = dbmate(own(), 'rollback');
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toMatch(/0026_DOWN_BLOCKED_PAID_FLAG_REAUDIT_REQUESTS/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0026_T7_M02_STATE_EXISTS/);
    expect(check.out).toMatch(/PAID_FLAG_REAUDIT_REQUESTS=1/);
    expect(check.out, 'counts only').not.toContain(request);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0026);
    psql(
      `ALTER TABLE apps.wiki_curator_request DISABLE TRIGGER ALL; DELETE FROM apps.wiki_curator_request WHERE id = '${request}'; ALTER TABLE apps.wiki_curator_request ENABLE TRIGGER ALL`,
    );
    expect(preflight().status, 'the request is gone: nothing stands').toBe(0);
    // the founder changed a capability the migration seeded: its history is evidence the down must not delete
    const admin = '77777777-7777-4777-8777-777777777777';
    psql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${admin}', 'down.it0026@example.test', 'Down IT', 'SUPER_ADMIN');
       UPDATE ops.role_permission SET roles = '{OPS_MANAGER,SUPER_ADMIN}', version = version + 1, updated_by_admin_id = '${admin}' WHERE capability = 'CHANNEL_SPEND_WORK';
       INSERT INTO ops.role_permission_change (capability, change_kind, before_roles, after_roles, version_after, admin_user_id, step_up_challenge_sha256, reason)
         VALUES ('CHANNEL_SPEND_WORK', 'SET', '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}', '{OPS_MANAGER,SUPER_ADMIN}', 2, '${admin}', repeat('b', 64), 'down it fixture')`,
    );
    const history = dbmate(own(), 'rollback');
    expect(history.status, history.out).not.toBe(0);
    expect(history.out).toMatch(/0026_DOWN_BLOCKED_RBAC_HISTORY/);
    const check2 = preflight();
    expect(check2.status, check2.out).toBe(1);
    expect(check2.out).toMatch(/CAPABILITY_HISTORY=1/);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121400026'")).toBe('1');
  }, 400_000);

  it('CONTROL: with neither on record the preflight passes and the down restores 0025 EXACTLY (constraints, columns, capabilities); the up applies again to the same objects', () => {
    dbmate(MIGRATIONS, 'drop');
    const up0025 = dbmate(through0025(), 'up');
    expect(up0025.status, up0025.out).toBe(0);
    const s0025 = snapshot();
    const up0026 = dbmate(own(), 'up');
    expect(up0026.status, up0026.out).toBe(0);
    const s0026 = snapshot();
    expect(s0026).not.toBe(s0025);
    expect(s0026).toContain('PAID_FLAG_REAUDIT');
    expect(s0026).toContain('resolve_requested_at');
    expect(s0026).toContain('CHANNEL_SPEND_WORK');
    expect(s0026).toContain('fn_enrich_feedback');
    expect(preflight().status, preflight().out).toBe(0);
    const down = dbmate(own(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0025);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121400026'")).toBe('0');
    const again = dbmate(own(), 'up');
    expect(again.status, again.out).toBe(0);
    expect(snapshot()).toBe(s0026);
  }, 400_000);
});
