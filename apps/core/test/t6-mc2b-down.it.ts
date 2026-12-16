import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T6 M-C2b][architect MC2B-PART2 SCOPE_PART2 item 7, C2 scope G2 "up -> down -> up"][guardrails: migrations reversible without loss of history] on a SCRATCH database:
 * migrate to 0021, snapshot what 0022 touches, migrate 0022 (the newest), then
 *   - the real `down` REFUSES (its DO guard raises, and so does the `db.mjs rollback-check` preflight) while a crawl run, an Option B request or receipt, a
 *     deactivated allow-list host or a bound crawl target exists, each proven with a seeded row and then cleaned;
 *   - with the state gone the down runs and every function body, constraint, ACL and column 0022 touched EQUALS the 0021 snapshot;
 *   - the up runs again and the 0022 snapshot is restored exactly (up -> down -> up).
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

describe('[T6-M-C2b][G2][item 7] the 0022 down: guarded, exact, and re-appliable', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n2`;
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
  /** The migrations strictly before `bound` as a directory dbmate can run: 0022 is the newest migration of THIS scenario, 0023 comes after it. */
  const migrationsBefore = (bound: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mc2b-down-'));
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  /** The migrations up to and including the one this file is about: a LATER migration must never become the one `rollback` reverses here. */
  let ownDir: string | undefined;
  const own = (): string => (ownDir ??= migrationsBefore('2026121200023'));
  const through0021 = (): string => migrationsBefore('2026121000022');
  const through0022 = (): string => migrationsBefore('2026121200023');

  /** Everything 0022 replaces, widens or grants, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'fn ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, 'NULL') || E'\\n' || pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.pronamespace = 'econ'::regnamespace AND p.proname IN ('clear_breaker', 'wiki_spend_gate') ORDER BY 1",
      "SELECT 'con ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conname IN ('wiki_curator_request_kind_check', 'chk_wcr_node', 'human_edit_receipt_action_check', 'system_feature_flag_flag_key_check', 'chk_crawl_target_binding', 'chk_crawl_target_seed_count') ORDER BY 1",
      "SELECT 'cols ' || attrelid::regclass::text || ' ' || string_agg(attname, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid IN ('wiki.official_domain_allowlist'::regclass, 'wiki.crawl_target'::regclass) AND attnum > 0 AND NOT attisdropped GROUP BY attrelid ORDER BY 1",
      "SELECT 'relacl ' || c.oid::regclass::text || ' ' || coalesce(c.relacl::text, 'NULL') FROM pg_class c WHERE c.oid IN ('ops.system_feature_flag'::regclass, 'wiki.crawl_target'::regclass, 'wiki.official_domain_allowlist'::regclass) ORDER BY 1",
      "SELECT 'crawl_run ' || coalesce(to_regclass('wiki.crawl_run')::text, 'NULL') || ' ' || coalesce(to_regprocedure('wiki.guard_crawl_run_update()')::text, 'NULL') || ' ' || coalesce(to_regclass('econ.ix_call_budget_created_at')::text, 'NULL')",
      "SELECT 'flag ' || count(*) FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'",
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

  it('refuses while a run, an Option B request or receipt, a deactivated host or a bound target exists (the down AND the db.mjs preflight), allows once they are gone, restores 0021 exactly, and re-applies', () => {
    const up0021 = dbmate(through0021(), 'up');
    expect(up0021.status, up0021.out).toBe(0);
    const s0021 = snapshot();
    const up0022 = dbmate(through0022(), 'up');
    expect(up0022.status, up0022.out).toBe(0);
    const s0022 = snapshot();
    expect(s0022).not.toBe(s0021);
    expect(s0022).toContain('crawl_run wiki.crawl_run');

    const adminId = '00000000-0000-4000-8000-0000000000a1';
    psql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${adminId}', 'down2.it@example.test', 'Down2 IT', 'SUPER_ADMIN')`,
    );
    const preflight = (): { status: number; out: string } => {
      const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'db.mjs'), 'rollback-check'], {
        encoding: 'utf8',
        env: { ...process.env, PG_DATABASE: scratch },
      });
      return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    };
    const seeds: ReadonlyArray<{ name: string; guard: RegExp; code: RegExp; add: string; remove: string }> = [
      {
        name: 'a crawl run',
        guard: /0022_DOWN_BLOCKED_CRAWL_RUNS/,
        code: /CRAWL_RUNS=1/,
        add: "INSERT INTO wiki.crawl_run (id, run_kind, mode, status, target_key) VALUES ('00000000-0000-4000-8000-0000000000b1', 'CRAWL_TARGET', 'CRAWL_ONLY', 'QUEUED', 'down:it:2027')",
        remove: 'DELETE FROM wiki.crawl_run',
      },
      {
        name: 'an Option B request',
        guard: /0022_DOWN_BLOCKED_OPTION_B_REQUESTS/,
        code: /OPTION_B_REQUESTS=1/,
        add: `INSERT INTO apps.wiki_curator_request (id, kind, source, payload_json, payload_sha256, reason, requested_by_admin_id, step_up_challenge_sha256, step_up_assertion_json, credential_id, asserted_sign_count, dedupe_key)
              VALUES ('00000000-0000-4000-8000-0000000000b2', 'ALLOWLIST_UPSERT', 'BACKOFFICE', '{"kind":"ALLOWLIST_UPSERT"}'::jsonb, repeat('a', 64), 'seeded request', '${adminId}', repeat('c', 64), '{}'::jsonb, decode('0011', 'hex'), 1, 'down-it-request')`,
        remove: 'DELETE FROM apps.wiki_curator_request',
      },
      {
        name: 'an Option B receipt',
        guard: /0022_DOWN_BLOCKED_OPTION_B_RECEIPTS/,
        code: /OPTION_B_RECEIPTS=1/,
        add: `INSERT INTO wiki.human_edit_receipt (id, request_id, admin_user_id, admin_role, action, reason, step_up_challenge_sha256, credential_id, asserted_sign_count, payload_sha256)
              VALUES ('00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000b3', '${adminId}', 'SUPER_ADMIN', 'CRAWL_TARGET_UPSERT', 'seeded receipt', repeat('e', 64), decode('0011', 'hex'), 1, repeat('f', 64))`,
        remove: 'DELETE FROM wiki.human_edit_receipt',
      },
      {
        name: 'a deactivated allow-list host',
        guard: /0022_DOWN_BLOCKED_DEACTIVATED_HOSTS/,
        code: /DEACTIVATED_ALLOWLIST_HOSTS=1/,
        add: "INSERT INTO wiki.official_domain_allowlist (host, country_iso2, org_kind, active) VALUES ('down-it.edu.pl', 'PL', 'UNIVERSITY', false)",
        remove: "DELETE FROM wiki.official_domain_allowlist WHERE host = 'down-it.edu.pl'",
      },
      {
        name: 'a bound crawl target',
        guard: /0022_DOWN_BLOCKED_BOUND_CRAWL_TARGETS/,
        code: /BOUND_CRAWL_TARGETS=1/,
        add: `INSERT INTO wiki.crawl_target (id, target_key, country_iso2, layer_hint, seed_urls_json, season) VALUES ('00000000-0000-4000-8000-0000000000b5', 'down:it:2027', 'PL', 'PROGRAM', '["https://down-it.edu.pl/"]'::jsonb, '2027-FALL')`,
        remove: 'DELETE FROM wiki.crawl_target',
      },
    ];
    for (const seed of seeds) {
      // the append-only triggers (receipts) are bypassed for the SETUP and CLEANUP statements only (replica role), never by the down
      psql(`SET session_replication_role = replica; ${seed.add}`);
      const down = dbmate(own(), 'rollback');
      expect(down.status, `${seed.name}: ${down.out}`).not.toBe(0);
      expect(down.out, seed.name).toMatch(seed.guard);
      const check = preflight();
      expect(check.status, `${seed.name}: ${check.out}`).toBe(1);
      expect(check.out, seed.name).toMatch(/ROLLBACK_PREFLIGHT_0022_CRAWLER_ADMIN_STATE_EXISTS/);
      expect(check.out, seed.name).toMatch(seed.code);
      expect(snapshot(), `${seed.name}: the refused down changed nothing`).toBe(s0022);
      psql(`SET session_replication_role = replica; ${seed.remove}`);
    }
    // CONTROL: with the state gone the preflight passes and the down runs; every object 0022 touched is back to its 0021 form
    expect(preflight().status, preflight().out).toBe(0);
    const down = dbmate(own(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s0021);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121000022'")).toBe('0');
    // up -> down -> up: the migration applies again and lands on the very same objects
    const again = dbmate(through0022(), 'up');
    expect(again.status, again.out).toBe(0);
    expect(snapshot()).toBe(s0022);
  }, 400_000);
});
