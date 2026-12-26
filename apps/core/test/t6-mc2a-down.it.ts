import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * [T6 M-C2a][architect RBAC-CONFIGURABLE revision 2 section 6 and note N1, M-C2 C2 section 7][guardrails: G2 "T6 down guards tested", migrations
 * reversible without loss of audit history] on a SCRATCH database: migrate to 0020, snapshot what 0021 replaces, migrate 0021, then
 *   - the down REFUSES while founder history, retained WebAuthn assertions or an approval by a role outside the 0018 set exist (the `down` itself raises,
 *     and so does the preflight of `scripts/db.mjs`), each proven with a seeded row and then cleaned;
 *   - after the down, every function body, view, constraint and ACL 0021 touched is EQUAL to the 0020 snapshot (pg_get_functiondef, pg_get_viewdef,
 *     pg_get_constraintdef, relacl, attacl, proacl): the byte-for-byte dump comparison of `pnpm db:verify` says the same for the whole schema.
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

describe('[T6-M-C2a][IT 13][N1] the 0021 down: guarded, and exact', () => {
  const scratch = `${env('PG_DATABASE', 'prometheus_it')}_n1`;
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
  /** The migrations strictly before `bound` (a version prefix), as a directory dbmate can run: 0021 is the newest migration of THIS scenario, 0022 comes after it. */
  const migrationsBefore = (bound: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mc2a-down-'));
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && n < bound))
      copyFileSync(join(MIGRATIONS, f), join(dir, f));
    dirs.push(dir);
    return dir;
  };
  /** The migrations up to and including the one this file is about: a LATER migration must never become the one `rollback` reverses here. */
  let ownDir: string | undefined;
  const own = (): string => (ownDir ??= migrationsBefore('2026121000022'));
  const before0021 = (): string => migrationsBefore('2026121000021');
  const through0021 = (): string => migrationsBefore('2026121000022');

  /** Everything 0021 replaces or re-grants, in one deterministic text. */
  const snapshot = (): string =>
    [
      "SELECT 'fn ' || p.oid::regprocedure::text || E'\\n' || pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.oid IN (to_regprocedure('ops.assert_step_up_in_tx(uuid,char,text)'), to_regprocedure('commerce.approve_refund_request(uuid,uuid,char)'), to_regprocedure('commerce.api_resolve_obligation(uuid,char,uuid,text,text,text,text,text,boolean)')) ORDER BY 1",
      "SELECT 'view ' || c.oid::regclass::text || E'\\n' || pg_get_viewdef(c.oid) FROM pg_class c WHERE c.oid IN ('tel.v_dual_buyer_live_k5'::regclass, 'tel.v_hook_to_revenue_k5'::regclass, 'fb.v_feedback_daily_k5'::regclass) ORDER BY 1",
      "SELECT 'comment ' || c.oid::regclass::text || ' ' || coalesce(obj_description(c.oid, 'pg_class'), 'NULL') FROM pg_class c WHERE c.oid IN ('tel.v_dual_buyer_live_k5'::regclass, 'tel.v_hook_to_revenue_k5'::regclass, 'tel.v_funnel_step_daily_k5'::regclass, 'tel.v_weekly_cohorts_k5'::regclass) ORDER BY 1",
      "SELECT 'con ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'refund_approval_request_approver_role_check'",
      "SELECT 'relacl ' || c.oid::regclass::text || ' ' || coalesce(c.relacl::text, 'NULL') FROM pg_class c WHERE c.oid IN ('ops.admin_webauthn_challenge'::regclass, 'ops.sweep_watermark'::regclass, 'ops.break_glass_grant'::regclass, 'ops.sibling_card_override'::regclass, 'ops.system_feature_flag'::regclass, 'wiki.crawl_target'::regclass, 'wiki.node_revision'::regclass, 'wiki.university'::regclass, 'wiki.source_snapshot'::regclass) ORDER BY 1",
      "SELECT 'attacl ' || a.attrelid::regclass::text || '.' || a.attname || ' ' || a.attacl::text FROM pg_attribute a WHERE a.attrelid IN ('ops.admin_webauthn_challenge'::regclass, 'ops.sweep_watermark'::regclass) AND a.attacl IS NOT NULL ORDER BY 1",
      "SELECT 'proacl ' || p.oid::regprocedure::text || ' ' || coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid IN (to_regprocedure('ops.fn_advance_credential_counter(bytea,bigint)'), to_regprocedure('commerce.approve_refund_request(uuid,uuid,char)'), to_regprocedure('commerce.api_resolve_obligation(uuid,char,uuid,text,text,text,text,text,boolean)')) ORDER BY 1",
      "SELECT 'cols ' || string_agg(attname, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = 'ops.sweep_watermark'::regclass AND attnum > 0 AND NOT attisdropped",
      "SELECT 'objects ' || count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('ops', 'vault') AND c.relname IN ('role_permission', 'role_permission_change', 'admin_webauthn_assertion', 'document_checklist_facts_v', 'document_issue_facts_v')",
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

  it('refuses while history, evidence or a role outside the 0018 set exists (the down itself AND the db.mjs preflight), allows once they are gone, and restores every touched object exactly', () => {
    const up0020 = dbmate(before0021(), 'up');
    expect(up0020.status, up0020.out).toBe(0);
    const s1 = snapshot();
    expect(s1).toContain('objects 0');
    const up0021 = dbmate(through0021(), 'up');
    expect(up0021.status, up0021.out).toBe(0);
    expect(snapshot()).not.toBe(s1);
    expect(psql('SELECT count(*) FROM ops.role_permission')).toBe('45');

    const adminId = '00000000-0000-4000-8000-0000000000e1';
    psql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${adminId}', 'down.it@example.test', 'Down IT', 'SUPER_ADMIN')`,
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
        name: 'founder history',
        guard: /0021_DOWN_BLOCKED_RBAC_HISTORY/,
        code: /ROLE_PERMISSION_CHANGES=1/,
        add: `INSERT INTO ops.role_permission_change (capability, change_kind, before_roles, after_roles, version_after, admin_user_id, step_up_challenge_sha256, reason)
              VALUES ('INBOX_WORK', 'SET', '{SUPER_ADMIN}', '{OPS_MANAGER,SUPER_ADMIN}', 2, '${adminId}', repeat('a', 64), 'seeded history')`,
        remove: 'DELETE FROM ops.role_permission_change',
      },
      {
        name: 'a retained WebAuthn assertion',
        guard: /0021_DOWN_BLOCKED_WEBAUTHN_EVIDENCE/,
        code: /WEBAUTHN_ASSERTIONS=1/,
        add: `INSERT INTO ops.admin_webauthn_assertion (challenge_sha256, purpose, admin_user_id, credential_id, asserted_sign_count, client_data_json, authenticator_data, signature)
              VALUES (repeat('b', 64), 'LOGIN', '${adminId}', decode('00112233445566778899', 'hex'), 1, decode(repeat('61', 40), 'hex'), decode(repeat('62', 40), 'hex'), decode(repeat('63', 16), 'hex'))`,
        remove: 'DELETE FROM ops.admin_webauthn_assertion',
      },
    ];
    const refuses = (name: string, guard: RegExp, code: RegExp): void => {
      const down = dbmate(own(), 'rollback');
      expect(down.status, `${name}: ${down.out}`).not.toBe(0);
      expect(down.out, name).toMatch(guard);
      const check = preflight();
      expect(check.status, `${name}: ${check.out}`).toBe(1);
      expect(check.out, name).toMatch(/ROLLBACK_PREFLIGHT_0021_RBAC_OR_STEP_UP_EVIDENCE_EXISTS/);
      expect(check.out, name).toMatch(code);
      expect(
        psql('SELECT count(*) FROM ops.role_permission'),
        `${name}: the refused down changed nothing`,
      ).toBe('45');
    };
    for (const seed of seeds) {
      // the append-only trigger of an EVIDENCE table is bypassed for the SETUP and CLEANUP statements only (replica role), never by the down
      psql(`SET session_replication_role = replica; ${seed.add}`);
      refuses(seed.name, seed.guard, seed.code);
      psql(`SET session_replication_role = replica; ${seed.remove}`);
    }
    // CONTROL: with the state gone the preflight passes and the down runs; every touched object is back to its 0020 form
    expect(preflight().status, preflight().out).toBe(0);
    const down = dbmate(own(), 'rollback');
    expect(down.status, down.out).toBe(0);
    expect(snapshot()).toBe(s1);
    expect(psql("SELECT count(*) FROM schema_migrations WHERE version = '2026121000021'")).toBe('0');

    // the third guard through the REAL path (no trigger is loosened on a refund table): the founder grants REFUND_APPROVE to STUDENT_SUPPORT, who approves
    const again = dbmate(through0021(), 'up');
    expect(again.status, again.out).toBe(0);
    psql(`INSERT INTO ops.admin_user (id, email, display_name, role, refund_cap_eur_cents) VALUES ('${adminId}', 'down.it@example.test', 'Down IT', 'SUPER_ADMIN', NULL) ON CONFLICT DO NOTHING;
          INSERT INTO ops.admin_user (id, email, display_name, role, refund_cap_eur_cents) VALUES ('00000000-0000-4000-8000-0000000000e2', 'down.ss@example.test', 'Down SS', 'STUDENT_SUPPORT', 100000)`);
    psql(`SET LOCAL ROLE migrator;
          UPDATE ops.role_permission SET roles = ARRAY['OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN'], version = version + 1, updated_by_admin_id = '${adminId}' WHERE capability = 'REFUND_APPROVE';
          INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
            VALUES ('00000000-0000-4000-8000-0000000000d1', 'PRM-2026-DOWNIT0001', 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64), 'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 10000, 10000, 10000, now() + interval '1 hour', 'pi_down_it');
          INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents)
            VALUES ('00000000-0000-4000-8000-0000000000f1', 'ops:00000000-0000-4000-8000-0000000000f1', 'OPS_MANUAL', '00000000-0000-4000-8000-0000000000d1', 100);
          INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
            VALUES ('00000000-0000-4000-8000-0000000000f2', 'refund:down-it', 'PARTIAL_REFUND', '00000000-0000-4000-8000-0000000000d1', 'pi_down_it', 100, 'TEST', 'AWAITING_APPROVAL', '00000000-0000-4000-8000-0000000000f1');
          INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
            VALUES (repeat('d', 64), '00000000-0000-4000-8000-0000000000e2', 'STEP_UP', 'REFUND_APPROVE',
                    encode(sha256(convert_to(format('{"amount_eur_cents":%s,"group_key":%s,"request_id":%s}', 100, to_json('ops:00000000-0000-4000-8000-0000000000f1'::text)::text, to_json('00000000-0000-4000-8000-0000000000f1'::text)::text), 'UTF8')), 'hex'),
                    now() + interval '60 seconds', now());
          SELECT count(*) FROM commerce.approve_refund_request('00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000e2', repeat('d', 64))`);
    expect(
      psql(
        "SELECT approver_role FROM commerce.refund_approval_request WHERE id = '00000000-0000-4000-8000-0000000000f1'",
      ),
    ).toBe('STUDENT_SUPPORT');
    refuses(
      'an approval by STUDENT_SUPPORT',
      /0021_DOWN_BLOCKED_APPROVER_ROLE/,
      /APPROVER_ROLES_OUTSIDE_THE_0018_SET=1/,
    );
  }, 400_000);
});
