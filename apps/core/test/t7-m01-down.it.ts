import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T7 M-0.1][migration 0025][guardrails: migrations reversible without loss of audit history] on a SCRATCH database: migrate to 0022, snapshot what 0023 touches, migrate
 * 0023 (the newest), then the real `down` REFUSES (its DO guard, and the `db.mjs rollback-check` preflight) while an auditor verdict exists, runs once there is none and leaves
 * EXACTLY the 0022 objects and privileges, and the up applies again to the same objects (up -> down -> up).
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

describe('[T7-M-0.1][0025] the down: guarded, exact, and re-appliable', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n5`;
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
    const dir = mkdtempSync(join(tmpdir(), 't7-down-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  const through0024 = (): string => migrationsBefore('2026121400025');
  // this file's own newest migration is 0025: a later one (0026, T7 M-0.2) must not be the one `rollback` undoes here
  let ownDir: string | undefined;
  const own = (): string => (ownDir ??= migrationsBefore('2026121400026'));

  /** Everything 0025 adds, re-bodies or grants, in one deterministic text. */
  const snapshot = (): string =>
    [
      `SELECT 'def ' || pg_get_functiondef(p.oid) || coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid IN (
         to_regprocedure('commerce.refund_approve_core(uuid, uuid, char, text, text)'),
         to_regprocedure('commerce.api_self_approve_manual_refund(uuid, uuid, char, text)'),
         to_regprocedure('commerce.manual_refund_self_approve_ceiling(text)'),
         to_regprocedure('commerce.guard_manual_refund_order_cap()'),
         to_regprocedure('commerce.guard_manual_refund_leg_reason()'),
         to_regprocedure('commerce.cac_payout_guard_tier()')) ORDER BY 1`,
      "SELECT 'trigger ' || c.relname || '.' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname IN ('refund_approval_request', 'settlement_obligation', 'cac_payout') AND NOT tgisinternal ORDER BY 1",
      "SELECT 'column ' || attname || ' ' || coalesce(attacl::text, 'NULL') FROM pg_attribute WHERE attrelid = 'commerce.refund_approval_request'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
      "SELECT 'constraint ' || conname FROM pg_constraint WHERE conrelid = 'commerce.refund_approval_request'::regclass ORDER BY 1",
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

  it('refuses while a staff refund request carries its creator (the down AND the db.mjs preflight) and changes nothing; counts only', () => {
    const up = dbmate(own(), 'up');
    expect(up.status, up.out).toBe(0);
    const s0025 = snapshot();
    expect(preflight().status, 'nothing stands yet').toBe(0);
    // a real staff refund request through the product's own constraints (no trigger of a refund table is loosened: the refund tables are append-only by design)
    const admin = '22222222-2222-4222-8222-222222222222';
    const order = '44444444-4444-4444-8444-444444444444';
    const request = '55555555-5555-4555-8555-555555555555';
    psql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${admin}', 'down.it@example.test', 'Down IT', 'SUPER_ADMIN');
       INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
         VALUES ('${order}', 'PRM-2026-DOWNIT0002', 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64), 'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 10000, 10000, 10000, now() + interval '1 hour', 'pi_down_it_0025');
       INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
         VALUES ('${request}', 'ops:${request}', 'OPS_MANUAL', '${order}', 100, '${admin}')`,
    );
    const refused = dbmate(own(), 'rollback');
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toMatch(/0025_DOWN_BLOCKED_REFUND_CREATOR_EVIDENCE/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0025_REFUND_CREATOR_EVIDENCE_EXISTS/);
    expect(check.out).toMatch(/CREATOR_RECORDED=1/);
    expect(check.out, 'counts only').not.toContain(admin);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0025);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121400025'")).toBe('1');
  }, 400_000);

  it('CONTROL: with no creator recorded the preflight passes and the down restores 0024 EXACTLY (objects, bodies, privileges, constraints); the up applies again to the same objects', () => {
    dbmate(MIGRATIONS, 'drop');
    const up0024 = dbmate(through0024(), 'up');
    expect(up0024.status, up0024.out).toBe(0);
    const s0024 = snapshot();
    const up0025 = dbmate(own(), 'up');
    expect(up0025.status, up0025.out).toBe(0);
    const s0025 = snapshot();
    expect(s0025).not.toBe(s0024);
    expect(s0025).toContain('manual_refund_self_approve_ceiling');
    expect(s0025).toContain('created_by_admin_id');
    expect(s0025).toContain('trg_cac_payout_guard_tier');
    expect(preflight().status, preflight().out).toBe(0);
    const down = dbmate(own(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0024);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121400025'")).toBe('0');
    const again = dbmate(own(), 'up');
    expect(again.status, again.out).toBe(0);
    expect(snapshot()).toBe(s0025);
  }, 400_000);
});
