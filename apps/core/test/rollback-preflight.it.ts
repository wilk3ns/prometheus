import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * [T6-G2][TC-18 5 / 18a R-C] the 0016 rollback preflight lives in `scripts/db-rollback-preflights.mjs` (never in a migration):
 * `db rollback` refuses to reverse 0016 while an older compiler version of a (composite_key, wiki_versions_hash) pair is still
 * referenced by an application; the raw `dbmate rollback` does not and fails with SQLSTATE 23505 (the control).
 */
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DB = 'prometheus_pf_it';
const COMPOSE = `${ROOT}deploy/compose/compose.yaml`;
const V0016 = '2026120700016';
const V0017 = '2026120800017';
const V0018 = '2026120800018';
const V0019 = '2026120800019';
const V0020 = '2026121000020';
const V0022 = '2026121000022';
const V0023 = '2026121200023';
const V0024 = '2026121200024';
const V0025 = '2026121400025';
const V0026 = '2026121400026';
const V0027 = '2026121500027';
const V0028 = '2026121500028';
const V0029 = '2026121700029';
const V0030 = '2026121700030';
const V0032 = '2026121800032';
const V0033 = '2026121800033';

import { adminUrl } from '../../../scripts/env.mjs';
import { mayRollBack0034 } from '../../../scripts/db-rollback-preflights.mjs';

const env = { ...process.env, PG_DATABASE: DB };
const db = (...args: string[]) =>
  spawnSync(process.execPath, [`${ROOT}scripts/db.mjs`, ...args], { env, encoding: 'utf8' });

function psql(sql: string): string {
  return execFileSync(
    'docker',
    [
      ...(process.env['PG_CONTAINER']
        ? ['exec', '-i', process.env['PG_CONTAINER']]
        : ['compose', '-f', COMPOSE, 'exec', '-T', 'postgres']),
      'psql',
      '-U',
      process.env['PG_ADMIN_USER'] ?? 'postgres',
      '-d',
      DB,
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { encoding: 'utf8' },
  ).trim();
}

/**
 * The 0034 down (and `verify`, which goes through it) re-grants `app_core` to the ops-api login CLUSTER-wide, and the scratch database is dropped afterwards: nothing would take it back
 * (reviewer P2 M-6). Whatever this file did, the cluster ends in the 0034 state: the login holds `ops_api` only, and `ops_api` does not inherit.
 */
afterAll(() => {
  if (!MAY_ROLL_BACK) return;
  psql(
    `DO $r$ BEGIN
       IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_api_server') THEN REVOKE app_core FROM ops_api_server; END IF;
       ALTER ROLE ops_api NOINHERIT;
     END $r$`,
  );
});

function seedDuplicatePair(): void {
  const spec = randomUUID();
  const rule = randomUUID();
  const old = randomUUID();
  const fresh = randomUUID();
  const hash = 'a'.repeat(64);
  psql(`SET session_replication_role = replica;
    INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, payload_json, compiler_version)
      VALUES ('${old}', 'K', '${spec}', '${rule}', '{}', '${hash}', '{}', 5), ('${fresh}', 'K', '${spec}', '${rule}', '{}', '${hash}', '{}', 6);
    INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, compiled_blueprint_id)
      VALUES ('${randomUUID()}', '${randomUUID()}', '${randomUUID()}', '${randomUUID()}', 'p', '${spec}', '2027', '${old}')`);
}

/**
 * The whole file rolls migrations back, 0034 included, which `db.mjs` refuses on the shared dev cluster (`ROLLBACK_0034_ON_SHARED_CLUSTER`): the SAME condition (`mayRollBack0034`,
 * one function used by `db.mjs`) decides here, and the file skips visibly otherwise. Run it on a throwaway container (see src/README.md) or in CI; the safeguard is never overridden.
 */
const MAY_ROLL_BACK = mayRollBack0034(process.env);
if (!MAY_ROLL_BACK) {
  console.warn(
    'rollback-preflight.it.ts SKIPPED: ROLLBACK_0034_ON_SHARED_CLUSTER condition (no PG_CONTAINER naming a throwaway container, not CI). See src/README.md "probe container".',
  );
}

describe.skipIf(!MAY_ROLL_BACK)('[T6-G2][F-23] 0016 rollback preflight', () => {
  it('(a) refuses to roll back 0016 over a referenced older compiler version, and 0016 stays applied; (b) the raw dbmate rollback fails 23505', () => {
    expect(db('reset').status).toBe(0);
    expect(db('rollback').status).toBe(0); // 0047 (an empty database: no restore is open or waits for its confirmation)
    expect(db('rollback').status).toBe(0); // 0046 (the page record and the job claims: a notice, no state to protect)
    expect(db('rollback').status).toBe(0); // 0045 (the ticket page fences: functions, a trigger and two columns that only mark a ticket, no state to protect)
    expect(db('rollback').status).toBe(0); // 0044 (the write fences of the ops-api login: functions, triggers and one grant by column, no state to protect)
    expect(db('rollback').status).toBe(0); // 0043 (the takeover, message and mail fences: functions and grants, no state to protect)
    expect(db('rollback').status).toBe(0); // 0042 (an empty database: its preflight counts no refused step-up)
    expect(db('rollback').status).toBe(0); // 0041 (the step-up verifications: no state to protect)
    expect(db('rollback').status).toBe(0); // 0040 (an empty database: its preflight counts no pending re-acknowledgement, no MINOR_REATTEST and no retry audit row)
    expect(db('rollback').status).toBe(0); // 0039 (an empty database: its preflight counts no halted experiment)
    expect(db('rollback').status).toBe(0); // 0038 (the open-cart index and the transient hold signals: no state to protect)
    expect(db('rollback').status).toBe(0); // 0037 (an empty database: its preflight counts no back-office campaign, no seed decision and no campaign capability history)
    expect(db('rollback').status).toBe(0); // 0036 (the wiki spend gate: a function, no state to protect)
    expect(db('rollback').status).toBe(0); // 0035 (an empty database: its preflight counts no erasure ledger row and no Art. 9 withdrawal)
    expect(db('rollback').status).toBe(0); // 0034 (an empty database, a scratch one: its preflight lets the marker go)
    // M-6: the down restores the T7 role state it removed (the login is a member of app_core again, ops_api inherits again)
    expect(
      psql(
        `SELECT pg_has_role('ops_api_server', 'app_core', 'MEMBER')::text || '/' || (SELECT rolinherit::text FROM pg_roles WHERE rolname = 'ops_api')`,
      ),
    ).toBe('true/true');
    expect(db('rollback').status).toBe(0); // 0033 (an empty database: its preflight counts no order under another campaign)
    expect(db('rollback').status).toBe(0); // 0032 (an empty database: its preflight counts no back-office campaign and no order under another campaign)
    expect(db('rollback').status).toBe(0); // 0031 (the unknown-create retry queue: transient, no state to protect)
    expect(db('rollback').status).toBe(0); // 0030 (an empty database: its preflight counts no Art. 9 consent evidence)
    expect(db('rollback').status).toBe(0); // 0029 (an empty database: its preflight counts no order closed for exhausted attempts)
    expect(db('rollback').status).toBe(0); // 0028 (an empty database: its preflight counts no back-office price set and no price-capability history)
    expect(db('rollback').status).toBe(0); // 0027 (the refresh-grace columns: no state to protect, sessions are ephemeral)
    expect(db('rollback').status).toBe(0); // 0026 (an empty database: its preflight counts no paid-flag re-audit request and no capability history)
    expect(db('rollback').status).toBe(0); // 0025 (an empty database: its preflight counts no recorded refund creator)
    expect(db('rollback').status).toBe(0); // 0024 (an empty database: its preflight counts no overridden document and no staff message)
    expect(db('rollback').status).toBe(0); // 0023 (an empty database: its preflight counts no auditor verdict)
    expect(db('rollback').status).toBe(0); // 0022 (an empty database: its preflight counts no run, no Option B request or receipt, no deactivated host)
    expect(db('rollback').status).toBe(0); // 0021 (an empty database: its preflight counts no history, no assertion and no approval by another role)
    expect(db('rollback').status).toBe(0); // 0020 (no state to protect: the watermark is recomputable, the wrappers hold none)
    expect(db('rollback').status).toBe(0); // 0019 (no state to protect: rate rows and the epoch)
    expect(db('rollback').status).toBe(0); // 0018 (clean database: its preflight passes)
    expect(db('rollback').status).toBe(0); // 0017 (clean database: its preflight passes)
    expect(psql('SELECT max(version) FROM public.schema_migrations')).toBe(V0016);
    seedDuplicatePair();
    const refused = db('rollback');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('ROLLBACK_PREFLIGHT_0016_DUPLICATE_BLUEPRINT_KEY');
    expect(refused.stderr).toMatch(/1 \(composite_key, wiki_versions_hash\) group\(s\)/);
    expect(refused.stderr).not.toContain("'K'"); // counts only: a composite key encodes citizenship and diploma
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0016}'`)).toBe('1');
    // control: the raw dbmate rollback has no preflight and fails on the restored unique key
    expect(rawRollback()).toContain('23505');
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0016}'`)).toBe('1');
  }, 180_000);

  it('(c) a clean database passes the check, and verify (up -> down -> up) still goes through the guarded rollback', () => {
    expect(db('reset').status).toBe(0);
    expect(db('rollback-check', '--version', V0016).status).toBe(0);
    expect(db('rollback-check', '--version', V0017).status).toBe(0);
    expect(db('rollback-check', '--version', V0018).status).toBe(0);
    expect(db('rollback-check', '--version', V0019).status).toBe(0);
    expect(db('rollback-check', '--version', V0020).status).toBe(0);
    expect(db('rollback-check', '--version', V0022).status).toBe(0);
    expect(db('rollback-check', '--version', V0023).status).toBe(0);
    expect(db('rollback-check', '--version', V0024).status).toBe(0);
    expect(db('rollback-check', '--version', V0025).status).toBe(0);
    expect(db('rollback-check', '--version', V0026).status).toBe(0);
    expect(db('rollback-check', '--version', V0027).status).toBe(0);
    expect(db('rollback-check', '--version', V0028).status).toBe(0);
    expect(db('rollback-check', '--version', V0029).status).toBe(0);
    expect(db('rollback-check', '--version', V0030).status).toBe(0);
    expect(db('rollback-check', '--version', V0032).status).toBe(0);
    expect(db('rollback-check', '--version', V0033).status).toBe(0);
    const verify = db('verify');
    expect(verify.stderr + verify.stdout).toContain('db:verify OK');
  }, 600_000);

  it('[T6-G2][TC-20 1.P] (e) the 0017 rollback is refused over an append-only audit row (counts only) and stays applied; the raw dbmate down destroys it (control); an empty database passes', () => {
    expect(db('reset').status).toBe(0);
    expect(db('rollback-check').status).toBe(0);
    expect(db('rollback').status).toBe(0); // 0047 (an empty database: no restore is open or waits for its confirmation)
    expect(db('rollback').status).toBe(0); // 0046 (the page record and the job claims: a notice, no state to protect)
    expect(db('rollback').status).toBe(0); // 0045 (the ticket page fences: functions, a trigger and two columns that only mark a ticket, no state to protect)
    expect(db('rollback').status).toBe(0); // 0044 (the write fences of the ops-api login: functions, triggers and one grant by column, no state to protect)
    expect(db('rollback').status).toBe(0); // 0043 (the takeover, message and mail fences: functions and grants, no state to protect)
    expect(db('rollback').status).toBe(0); // 0042 (an empty database: its preflight counts no refused step-up)
    expect(db('rollback').status).toBe(0); // 0041 (the step-up verifications: no state to protect)
    expect(db('rollback').status).toBe(0); // 0040 (an empty database: its preflight counts no pending re-acknowledgement, no MINOR_REATTEST and no retry audit row)
    expect(db('rollback').status).toBe(0); // 0039 (an empty database: its preflight counts no halted experiment)
    expect(db('rollback').status).toBe(0); // 0038 (the open-cart index and the transient hold signals: no state to protect)
    expect(db('rollback').status).toBe(0); // 0037 (an empty database: its preflight counts no back-office campaign, no seed decision and no campaign capability history)
    expect(db('rollback').status).toBe(0); // 0036 (the wiki spend gate: a function, no state to protect)
    expect(db('rollback').status).toBe(0); // 0035 (an empty database: its preflight counts no erasure ledger row and no Art. 9 withdrawal)
    expect(db('rollback').status).toBe(0); // 0034 (an empty database, a scratch one: its preflight lets the marker go)
    expect(db('rollback').status).toBe(0); // 0033 (an empty database: its preflight counts no order under another campaign)
    expect(db('rollback').status).toBe(0); // 0032 (an empty database: its preflight counts no back-office campaign and no order under another campaign)
    expect(db('rollback').status).toBe(0); // 0031 (the unknown-create retry queue: transient, no state to protect)
    expect(db('rollback').status).toBe(0); // 0030 (an empty database: its preflight counts no Art. 9 consent evidence)
    expect(db('rollback').status).toBe(0); // 0029 (an empty database: its preflight counts no order closed for exhausted attempts)
    expect(db('rollback').status).toBe(0); // 0028 (an empty database: its preflight counts no back-office price set and no price-capability history)
    expect(db('rollback').status).toBe(0); // 0027 (the refresh-grace columns: no state to protect)
    expect(db('rollback').status).toBe(0); // 0026 (an empty database: its preflight counts no paid-flag re-audit request and no capability history)
    expect(db('rollback').status).toBe(0); // 0025 (an empty database: its preflight counts no recorded refund creator)
    expect(db('rollback').status).toBe(0); // 0024 (an empty database: its preflight counts no overridden document and no staff message)
    expect(db('rollback').status).toBe(0); // 0023 (an empty database: its preflight counts no auditor verdict)
    expect(db('rollback').status).toBe(0); // 0022, then 0021 (an empty database)
    expect(db('rollback').status).toBe(0); // 0021
    expect(db('rollback').status).toBe(0); // 0020 (nothing to protect)
    expect(db('rollback').status).toBe(0); // 0019 next (nothing to protect)
    expect(db('rollback').status).toBe(0); // 0018 next (clean database: its preflight passes)
    psql(
      `INSERT INTO ops.admin_audit_log (event_uuid, admin_role, action, target_type, target_id, reason, ip_hmac)
       VALUES ('${randomUUID()}', 'SUPER_ADMIN', 'TEST_ACTION', 'TEST_TARGET', 'canary-target', 'preflight test', '${'a'.repeat(64)}')`,
    );
    const refused = db('rollback');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('ROLLBACK_PREFLIGHT_0017_T6_STATE_EXISTS');
    expect(refused.stderr).toContain('ADMIN_AUDIT_LOG_ROWS=1');
    expect(refused.stderr).not.toContain('canary-target');
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0017}'`)).toBe('1');
    // control: without the preflight the down silently destroys the audit log
    rawRollback();
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0017}'`)).toBe('0');
  }, 600_000);

  it('[T6-M-A3][TC-20 1.P] (f) the 0018 rollback is refused over an approval request (counts only) and stays applied; the raw dbmate down destroys the approval record (control)', () => {
    expect(db('reset').status).toBe(0);
    expect(db('rollback').status).toBe(0); // 0047 (an empty database: no restore is open or waits for its confirmation)
    expect(db('rollback').status).toBe(0); // 0046 (the page record and the job claims: a notice, no state to protect)
    expect(db('rollback').status).toBe(0); // 0045 (the ticket page fences: functions, a trigger and two columns that only mark a ticket, no state to protect)
    expect(db('rollback').status).toBe(0); // 0044 (the write fences of the ops-api login: functions, triggers and one grant by column, no state to protect)
    expect(db('rollback').status).toBe(0); // 0043 (the takeover, message and mail fences: functions and grants, no state to protect)
    expect(db('rollback').status).toBe(0); // 0042 (an empty database: its preflight counts no refused step-up)
    expect(db('rollback').status).toBe(0); // 0041 (the step-up verifications: no state to protect)
    expect(db('rollback').status).toBe(0); // 0040 (an empty database: its preflight counts no pending re-acknowledgement, no MINOR_REATTEST and no retry audit row)
    expect(db('rollback').status).toBe(0); // 0039 (an empty database: its preflight counts no halted experiment)
    expect(db('rollback').status).toBe(0); // 0038 (the open-cart index and the transient hold signals: no state to protect)
    expect(db('rollback').status).toBe(0); // 0037 (an empty database: its preflight counts no back-office campaign, no seed decision and no campaign capability history)
    expect(db('rollback').status).toBe(0); // 0036 (the wiki spend gate: a function, no state to protect)
    expect(db('rollback').status).toBe(0); // 0035 (an empty database: its preflight counts no erasure ledger row and no Art. 9 withdrawal)
    expect(db('rollback').status).toBe(0); // 0034 (an empty database, a scratch one: its preflight lets the marker go)
    expect(db('rollback').status).toBe(0); // 0033 (an empty database: its preflight counts no order under another campaign)
    expect(db('rollback').status).toBe(0); // 0032 (an empty database: its preflight counts no back-office campaign and no order under another campaign)
    expect(db('rollback').status).toBe(0); // 0031 (the unknown-create retry queue: transient, no state to protect)
    expect(db('rollback').status).toBe(0); // 0030 (an empty database: its preflight counts no Art. 9 consent evidence)
    expect(db('rollback').status).toBe(0); // 0029 (an empty database: its preflight counts no order closed for exhausted attempts)
    expect(db('rollback').status).toBe(0); // 0028 (an empty database: its preflight counts no back-office price set and no price-capability history)
    expect(db('rollback').status).toBe(0); // 0027 (the refresh-grace columns: no state to protect)
    expect(db('rollback').status).toBe(0); // 0026 (an empty database: its preflight counts no paid-flag re-audit request and no capability history)
    expect(db('rollback').status).toBe(0); // 0025 (an empty database: its preflight counts no recorded refund creator)
    expect(db('rollback').status).toBe(0); // 0024 (an empty database: its preflight counts no overridden document and no staff message)
    expect(db('rollback').status).toBe(0); // 0023 (an empty database: its preflight counts no auditor verdict)
    expect(db('rollback').status).toBe(0); // 0022 (an empty database)
    expect(db('rollback').status).toBe(0); // 0021 (an empty database)
    expect(db('rollback').status).toBe(0); // 0020 (nothing to protect)
    expect(db('rollback').status).toBe(0); // 0019 (nothing to protect), so that 0018 is the latest
    const order = randomUUID();
    // a scratch database: the request's FK parents are not the subject of this probe, only the count the preflight reads
    psql(`SET session_replication_role = replica;
      INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents)
        VALUES ('${randomUUID()}', 'pi:pi_probe_${order.slice(0, 8)}', 'PAYMENT_INTEGRITY', '${order}', 100)`);
    const refused = db('rollback');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('ROLLBACK_PREFLIGHT_0018_REFUND_APPROVAL_STATE_EXISTS');
    expect(refused.stderr).toContain('REFUND_APPROVAL_REQUESTS=1');
    expect(refused.stderr).not.toContain('pi_probe_');
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0018}'`)).toBe('1');
    rawRollback(); // control: no preflight, the approval record is dropped with its table
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0018}'`)).toBe('0');
  }, 180_000);

  it('(d) migrations 0001-0016 are byte-frozen: one sha256 per file, pinned at master 2bef0bd (a failure names the edited file)', () => {
    const dir = `${ROOT}db/migrations`;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql') && f < '20261208')
      .sort();
    const lf = (text: string): string =>
      text.split(String.fromCharCode(13, 10)).join(String.fromCharCode(10));
    const actual = Object.fromEntries(
      files.map((f) => [
        f,
        createHash('sha256')
          .update(lf(readFileSync(`${dir}/${f}`, 'utf8')))
          .digest('hex'),
      ]),
    );
    expect(actual).toEqual(FROZEN_0001_0016);
  });
});

/** One raw `dbmate rollback`, bypassing the preflight (the control). */
function rawRollback(): string {
  const manifestPath = createRequire(`${ROOT}package.json`).resolve('dbmate/package.json');
  const bin =
    (JSON.parse(readFileSync(manifestPath, 'utf8')) as { bin: Record<string, string> }).bin['dbmate'] ?? '';
  const res = spawnSync(
    process.execPath,
    [
      join(dirname(manifestPath), bin),
      '--url',
      adminUrl(DB),
      '--migrations-dir',
      `${ROOT}db/migrations`,
      '--no-dump-schema',
      'rollback',
    ],
    { encoding: 'utf8' },
  );
  return res.stderr + res.stdout;
}

// sha256 (LF-normalised content) of each shipped migration 0001-0016 at master 2bef0bd: a mismatch means that file was edited
const FROZEN_0001_0016: Readonly<Record<string, string>> = {
  '202611260001_t1_roles_and_crawler.sql': '2c73045f81fd081ed18be32c289a890614e94be804beb6689762f26251dce8f7',
  '202611270002_t2_wiki_v2_econ_and_matching.sql':
    'a0e1b58669592863f3aa4fd92a0a349ae6726c8ae228be91230ef840727b749a',
  '202611270003_t3_identity_intake_and_persisted_matches.sql':
    'aa13e4695e31fea99f37a0444aed58d73a4972ba93adc06b3ee8161fbc250411',
  '2026112900004_t3_hardening.sql': '56d51121362e790f4ddf17b4fb62b473dea4efaa9d22ccb237939a03319ff11c',
  '2026113000005_t4_commerce_compliance_and_timers.sql':
    '94274766c448bd56dfc70ce1ac51147cc3af7b37f9c12b21fa6cddc443656ab2',
  '2026120100006_t4_settlement_driver_and_hardening.sql':
    '0a1c2409e4883a6db4b560b9bbaefc832fb39d66c5c060f6aebdf1c0c8577fee',
  '2026120600007_t4_ma_timeouts_evidence_phase_ops_helpers.sql':
    '3bf00bea0b843f841f6ad86b7badd54b6afd21fbbb3c0c94673985f957c531d2',
  '2026120600008_t4_ma_audit_login_and_payout_terminal_states.sql':
    'edf8c7b83947543ac9bbc5b6de220a4ba5b0c47c6053b6b1681d5d51898b5360',
  '2026120600009_t4_mb_payout_insert_guard_and_intent_sweep.sql':
    '894866388e8b40c3a72b6576d348cc5b6913f8a9bf880fbd5539e9d2e1a5d0fd',
  '2026120600010_t4_mc_closed_at_and_sweep_claims.sql':
    '81294ab6041e26cc9fb17baa52401ec589fc27f137e336ae2a2d2e527d5aee39',
  '2026120700011_t5_migrator_blueprint_vault_and_commerce.sql':
    '39be3ebe6d1bdc1d7dda41c1eaa4bf44ce90e3f9eaa5c0676b464e4d9e988deb',
  '2026120700012_t5_mc_application_priced_version.sql':
    '3e1f98fccbb3d87d1dbf81766d314cb8f37d7282bbc9d6c3758e54ab74167e27',
  '2026120700013_t5_mc_cycle2_vault_columns.sql':
    'dc35323c147a8714ffa34cce7d2c99d62004731e62e8d10a731f7c93bb89dd87',
  '2026120700014_t5_mc_cycle2_checklist_phase.sql':
    '25a3a68fe1ee0e2e62f556a2a6005c576e0253f44aadc05fd1fb7f1acdc149a5',
  '2026120700015_t5_mc_cycle3_document_effects.sql':
    '6d3b18dee3e6aad87d914d32c8fe51dacb56f15d5ccccd9f4f33b6592bfb0eaa',
  '2026120700016_t5_blueprint_compiler_version.sql':
    '6611eed2fb1df6e15aabfaabe96fd24f849700bb477cc60b6fdd785426f2909f',
};
