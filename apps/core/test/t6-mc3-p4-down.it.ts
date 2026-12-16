import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T6 M-C3 part 4][migration 0024][guardrails: migrations reversible without loss of audit history] on a SCRATCH database: migrate to 0022, snapshot what 0023 touches, migrate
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

describe('[T6-M-C3][0024] the down: guarded, exact, and re-appliable', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n4`;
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
  const own = (): string => (ownDir ??= migrationsBefore('2026121400025'));
  const through0023 = (): string => migrationsBefore('2026121200024');

  /** Everything 0024 adds or grants, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'fn ' || coalesce(to_regprocedure('vault.api_override_document(uuid, char, uuid, text)')::text, 'NULL') || ' ' || coalesce(to_regprocedure('msg.guard_human_message()')::text, 'NULL')",
      "SELECT 'def ' || pg_get_functiondef(p.oid) || coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid IN (to_regprocedure('vault.api_override_document(uuid, char, uuid, text)'), to_regprocedure('msg.guard_human_message()'))",
      "SELECT 'trigger ' || tgname FROM pg_trigger WHERE tgrelid = 'msg.conversation_message'::regclass AND NOT tgisinternal ORDER BY 1",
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

  it('refuses while an overridden document or a staff message exists (the down AND the db.mjs preflight), allows once they are gone, restores 0023 exactly, and re-applies', () => {
    const up0023 = dbmate(through0023(), 'up');
    expect(up0023.status, up0023.out).toBe(0);
    const s0023 = snapshot();
    const up0024 = dbmate(own(), 'up');
    expect(up0024.status, up0024.out).toBe(0);
    const s0024 = snapshot();
    expect(s0024).not.toBe(s0023);
    expect(s0024).toContain('vault.api_override_document');
    expect(s0024).toContain('trg_human_message_guard');

    const preflight = (): { status: number; out: string } => {
      const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'db.mjs'), 'rollback-check'], {
        encoding: 'utf8',
        env: { ...process.env, PG_DATABASE: scratch },
      });
      return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    };
    const doc = '11111111-1111-4111-8111-111111111111';
    const applicant = '22222222-2222-4222-8222-222222222222';
    const thread = '33333333-3333-4333-8333-333333333333';
    // the foreign keys and triggers are bypassed for the SETUP and CLEANUP statements only (replica role), never by the down
    psql(
      `SET session_replication_role = replica;
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, sha256, validation_status, report_json)
         VALUES ('${doc}', '${applicant}', '${doc}', 'TRANSCRIPT', 100, 'application/pdf', repeat('a', 64), 'REJECTED', '{"ops_override":"REJECTED"}'::jsonb);
       INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
         VALUES ('${thread}', '${thread}', '${applicant}', 'OPS_CONSOLE', 'OUTBOUND_HUMAN', 'x', '${applicant}', 'ops:it-down')`,
    );
    const refused = dbmate(own(), 'rollback');
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toMatch(/0024_DOWN_BLOCKED_MANUAL_RESOLUTION_STATE/);
    const check = preflight();
    expect(check.status, check.out).toBe(1);
    expect(check.out).toMatch(/ROLLBACK_PREFLIGHT_0024_MANUAL_RESOLUTION_STATE_EXISTS/);
    expect(check.out).toMatch(/OVERRIDDEN_DOCUMENTS=1/);
    expect(check.out).toMatch(/STAFF_MESSAGES=1/);
    expect(check.out, 'counts only').not.toContain(applicant);
    expect(snapshot(), 'the refused down changed nothing').toBe(s0024);

    // CONTROL: with each of them gone the preflight passes and the down runs; every object is back to its 0023 form
    psql(
      `SET session_replication_role = replica; DELETE FROM msg.conversation_message WHERE id = '${thread}'`,
    );
    expect(preflight().status, 'a document still stands').toBe(1);
    psql(`SET session_replication_role = replica; DELETE FROM vault.document WHERE id = '${doc}'`);
    expect(preflight().status, preflight().out).toBe(0);
    const down = dbmate(own(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0023);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121200024'")).toBe('0');
    const again = dbmate(own(), 'up');
    expect(again.status, again.out).toBe(0);
    expect(snapshot()).toBe(s0024);
  }, 400_000);
});
