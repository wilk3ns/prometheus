import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T6 M-C3 part 2][migration 0023][guardrails: migrations reversible without loss of audit history] on a SCRATCH database: migrate to 0022, snapshot what 0023 touches, migrate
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

describe('[T6-M-C3][0023] the down: guarded, exact, and re-appliable', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n3`;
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
    const dir = mkdtempSync(join(tmpdir(), 'mc3-down-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  /** The migrations up to and including the one this file is about: a LATER migration must never become the one `rollback` reverses here. */
  let ownDir: string | undefined;
  const own = (): string => (ownDir ??= migrationsBefore('2026121200024'));
  const through0022 = (): string => migrationsBefore('2026121200023');
  /** 0023 is the newest migration of THIS scenario; 0024 comes after it. */
  const through0023 = (): string => migrationsBefore('2026121200024');

  /** Everything 0023 adds or grants, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'rel ' || coalesce(to_regclass('ops.webauthn_assertion_verdict')::text, 'NULL') || ' ' || coalesce(to_regprocedure('ops.guard_assertion_verdict_insert()')::text, 'NULL')",
      "SELECT 'relacl ' || c.oid::regclass::text || ' ' || coalesce(c.relacl::text, 'NULL') FROM pg_class c WHERE c.oid IN ('ops.admin_webauthn_assertion'::regclass, 'ops.admin_credential'::regclass) ORDER BY 1",
      "SELECT 'colacl ' || attrelid::regclass::text || '.' || attname || ' ' || attacl::text FROM pg_attribute WHERE attrelid = 'ops.admin_credential'::regclass AND attacl IS NOT NULL ORDER BY 1",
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

  it('refuses while a verdict exists (the down AND the db.mjs preflight), allows once it is gone, restores 0022 exactly, and re-applies', () => {
    const up0022 = dbmate(through0022(), 'up');
    expect(up0022.status, up0022.out).toBe(0);
    const s0022 = snapshot();
    const up0023 = dbmate(through0023(), 'up');
    expect(up0023.status, up0023.out).toBe(0);
    const s0023 = snapshot();
    expect(s0023).not.toBe(s0022);
    expect(s0023).toContain('rel ops.webauthn_assertion_verdict');

    const preflight = (): { status: number; out: string } => {
      const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'db.mjs'), 'rollback-check'], {
        encoding: 'utf8',
        env: { ...process.env, PG_DATABASE: scratch },
      });
      return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    };
    // the trigger is bypassed for the SETUP and CLEANUP statements only (replica role), never by the down
    psql(
      `SET session_replication_role = replica; INSERT INTO ops.webauthn_assertion_verdict (challenge_sha256, verdict, reason_code) VALUES (repeat('a', 64), 'PASS', 'SIGNATURE_VALID')`,
    );
    const refused = dbmate(own(), 'rollback');
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toMatch(/0023_DOWN_BLOCKED_ASSERTION_VERDICTS/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0023_ASSERTION_VERDICTS_EXIST/);
    expect(check.out).toMatch(/ASSERTION_VERDICTS=1/);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0023);

    // CONTROL: with the verdict gone the preflight passes and the down runs; every object is back to its 0022 form
    psql('SET session_replication_role = replica; DELETE FROM ops.webauthn_assertion_verdict');
    expect(preflight().status, preflight().out).toBe(0);
    const down = dbmate(own(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0022);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121200023'")).toBe('0');
    const again = dbmate(through0023(), 'up');
    expect(again.status, again.out).toBe(0);
    expect(snapshot()).toBe(s0023);
  }, 400_000);
});
