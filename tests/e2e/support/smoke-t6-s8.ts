import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { payloadSha256 } from '@prometheus/kernel';
import {
  ROOT,
  adminQuery,
  check,
  expectStatus,
  log,
  run,
  sleep,
  step,
  waitFor,
  type Reply,
} from './smoke-kit.js';
import { OPS_ADMIN_CLI, OPS_ORIGIN, OpsApiProcess, opsAdminCliEnv, opsApi } from './smoke-ops.js';

type CreationOptions = Parameters<SoftAuthenticator['register']>[0];
type RequestOptions = Parameters<SoftAuthenticator['assert']>[0];

const CURATOR_CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;
const FIXTURE_ORIGIN = process.env['FIXTURE_SITES_ORIGIN'] ?? 'http://localhost:8088';
const FIXTURE_HOST = new URL(FIXTURE_ORIGIN).hostname;
const REASON = 'smoke s8: a founder decision, checked against the docs';
const FIXTURE_ENV = { ALLOW_LOCAL_FIXTURE_HOSTS: 'true' } as const;
const SMOKE_EMAIL_DOMAIN = 'example.test';
/** The golden WUT programme is DEEP_VERIFIED: WF-19 leaves it untouched before any model spend, so a season build over it needs no cassette. */
const BOUND_NODE = 'wut:bsc-cs-networks:2027-FALL';
const SEASON = '2027-FALL';

interface Admin {
  readonly role: AdminRole;
  readonly auth: SoftAuthenticator;
  token: string;
}

/**
 * s8 (M-C2b, architect RBAC-CONFIGURABLE section 4 `8a`-`8e`, option-B memo section 4 G8 and G9): the founder-facing controls over two real processes (the
 * ops-api and the wiki-curator's `serve-requests`) and the real database. Part one is the permission table (`8a`-`8e`); part two is the crawler chain of G9 (an
 * allow-list host, a bound crawl target, a CRAWL_ONLY run with stored snapshots, the `crawler.paused` kill switch, a DB-driven SEASONAL_BUILD) and the
 * tampered-request controls (a changed payload is a REJECTED_STEP_UP and exactly one P1).
 */
export async function stageS8(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ops-s8-'));
  const admins = new Map<AdminRole, Admin>();
  const startedAt = adminQuery('SELECT now()');
  const ops = await OpsApiProcess.start(FIXTURE_ENV);
  const restore: string[] = [];
  // what the host row looked like before s8 (smoke:t1 may have seeded it): `active,allow_subdomains,notes`, empty when absent
  const originalHost = adminQuery(
    `SELECT active || ',' || allow_subdomains || ',' || quote_nullable(notes) FROM wiki.official_domain_allowlist WHERE host = '${FIXTURE_HOST}'`,
  );
  const originalPaused = adminQuery(
    "SELECT enabled FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'",
  );
  // a flag is written only through the step-up or as the migrator (0021): the cleanup is the latter
  restore.push(
    `SET LOCAL ROLE migrator; UPDATE ops.system_feature_flag SET enabled = ${originalPaused === 't'} WHERE flag_key = 'crawler.paused'`,
  );
  const as = (role: AdminRole): Admin => {
    const a = admins.get(role);
    if (a === undefined) throw new Error(role);
    return a;
  };
  const sql = (statement: string): string => adminQuery(statement);
  const migrator = (statement: string): string =>
    adminQuery(`SET LOCAL ROLE migrator; ${statement}`).replace(/^SET\s*/, '');
  const curator = (): string =>
    run(process.execPath, [CURATOR_CLI, 'serve-requests', '--once'], { ...process.env, ...FIXTURE_ENV });

  /** options (the preflight) then the route with the assertion. */
  async function stepUp(
    role: AdminRole,
    method: string,
    path: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown>; stage: 'options' | 'route' }> {
    const admin = as(role);
    const options = await opsApi('POST', '/api/v1/admin/step-up/options', {
      token: admin.token,
      body: { action_type: action, payload },
    });
    if (options.status !== 200) return { status: options.status, body: options.body, stage: 'options' };
    const assertion = admin.auth.assert(options.body as unknown as RequestOptions, OPS_ORIGIN);
    const res: Reply = await opsApi(method, path, { token: admin.token, body: { payload, assertion } });
    return { status: res.status, body: res.body, stage: 'route' };
  }
  const queued = async (
    role: AdminRole,
    path: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<string> => {
    const body = { request_id: randomUUID(), reason: REASON, ...payload };
    const res = await stepUp(role, 'POST', path, action, body);
    check(res.status === 202, `${action} by ${role} is queued (202)`, res);
    return String(body.request_id);
  };
  const outcome = (id: string): string =>
    sql(
      `SELECT outcome || ':' || coalesce(detail_code, '-') FROM wiki.curator_request_outcome WHERE request_id = '${id}'`,
    );
  const tickets = (id: string): number =>
    Number(
      sql(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'wiki-step-up-rejected:${id}'`),
    );
  const cap = (role: AdminRole): Promise<string[]> =>
    opsApi('GET', '/api/v1/admin/me', { token: as(role).token }).then(
      (r) => r.body['capabilities'] as string[],
    );

  try {
    await step(
      's8.0 five admins (one per role): ops:admin create + enroll with soft authenticators, then dev roles',
      () => {
        run(process.execPath, ['scripts/db.mjs', 'dev-roles']);
        const env = opsAdminCliEnv();
        const cli = (...args: string[]): string => run(process.execPath, [OPS_ADMIN_CLI, ...args], env);
        for (const role of ADMIN_ROLES) {
          const email = `smoke.s8.${role.toLowerCase()}.${randomUUID().slice(0, 8)}@${SMOKE_EMAIL_DOMAIN}`;
          const auth = new SoftAuthenticator();
          cli(
            'create',
            '--email',
            email,
            '--name',
            `Smoke ${role}`,
            '--role',
            role,
            '--reason',
            'smoke stage s8 fixture',
          );
          const stateFile = join(dir, `${role}-state.json`);
          cli('enroll-start', '--email', email, '--out', stateFile);
          const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { options: CreationOptions };
          const responseFile = join(dir, `${role}-response.json`);
          writeFileSync(responseFile, JSON.stringify(auth.register(state.options, OPS_ORIGIN)));
          cli(
            'enroll-finish',
            '--state',
            stateFile,
            '--response',
            responseFile,
            '--reason',
            'smoke stage s8 fixture',
          );
          admins.set(role, { role, auth, token: '' });
        }
        check(admins.size === 5, 'all five roles are enrolled');
      },
    );
    await step('s8.1 start the ops-api (fixture exemption on) and log all five roles in', async () => {
      await ops.waitHealthy(30_000);
      // the ops-api allows 10 ceremonies per minute per address and s7 has just used some: wait out a 429 instead of failing on the rate limit
      const throttled = async (call: () => Promise<Reply>): Promise<Reply> => {
        for (let attempt = 0; ; attempt += 1) {
          const reply = await call();
          if (reply.status !== 429 || attempt >= 8) return reply;
          await sleep(10_000);
        }
      };
      for (const admin of admins.values()) {
        const options = expectStatus(
          await throttled(() => opsApi('POST', '/api/v1/admin/auth/login/options')),
          200,
          'login options',
        );
        const assertion = admin.auth.assert(options.body as unknown as RequestOptions, OPS_ORIGIN);
        const verify = expectStatus(
          await throttled(() => opsApi('POST', '/api/v1/admin/auth/login/verify', { body: { assertion } })),
          200,
          'login',
        );
        admin.token = String(verify.body['access_token']);
      }
    });

    // ---- 8a-8e: the permission table -------------------------------------------------------------------------------------------------------------------
    await step(
      's8.2 [8a] SUPER_ADMIN reads the 45-capability table with roles = default_roles; OPS_MANAGER is 403',
      async () => {
        const res = expectStatus(
          await opsApi('GET', '/api/v1/admin/role-permissions', { token: as('SUPER_ADMIN').token }),
          200,
          '8a',
        );
        const caps = res.body['capabilities'] as Array<{ roles: string[]; default_roles: string[] }>;
        check(caps.length === 45, '45 capabilities', caps.length);
        check(
          caps.every(
            (c) => JSON.stringify([...c.roles].sort()) === JSON.stringify([...c.default_roles].sort()),
          ),
          'roles = default_roles on a fresh table',
        );
        expectStatus(
          await opsApi('GET', '/api/v1/admin/role-permissions', { token: as('OPS_MANAGER').token }),
          403,
          '8a O',
        );
      },
    );
    const row = (capability: string): { version: number; roles: string[] } => {
      const [version = '1', roles = ''] = sql(
        `SELECT version || '|' || array_to_string(roles, ',') FROM ops.role_permission WHERE capability = '${capability}'`,
      ).split('|');
      return { version: Number(version), roles: roles.split(',') };
    };
    await step(
      's8.3 [8b] SUPER_ADMIN adds WIKI_EDITOR to OBS_FINANCE_READ: 200, the capability is live on the next request, history and audit join by challenge, one P1 pages',
      async () => {
        const obs = row('OBS_FINANCE_READ');
        const pagesBefore = Number(
          sql(
            "SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'ROLE_PERMISSION_CHANGED' AND priority = 'P1' AND summary_struct->>'capability' = 'OBS_FINANCE_READ'",
          ),
        );
        check(!(await cap('WIKI_EDITOR')).includes('OBS_FINANCE_READ'), 'WIKI_EDITOR starts without it');
        const put = await stepUp(
          'SUPER_ADMIN',
          'PUT',
          '/api/v1/admin/role-permissions/OBS_FINANCE_READ',
          'ROLE_PERMISSION_SET',
          {
            capability: 'OBS_FINANCE_READ',
            roles: [...new Set([...obs.roles, 'WIKI_EDITOR'])].sort(),
            expected_version: obs.version,
            reason: REASON,
          },
        );
        check(put.status === 200, '8b PUT', put);
        check(
          (await cap('WIKI_EDITOR')).includes('OBS_FINANCE_READ'),
          'the grant is live on the next request',
        );
        check(
          sql(
            `SELECT count(*) FROM ops.role_permission_change h JOIN ops.admin_audit_log a ON a.step_up_challenge_sha256 = h.step_up_challenge_sha256 WHERE h.capability = 'OBS_FINANCE_READ' AND h.version_after = ${obs.version + 1}`,
          ) === '1',
          'the history row and the audit row are joined by the challenge',
        );
        check(
          Number(
            sql(
              "SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'ROLE_PERMISSION_CHANGED' AND priority = 'P1' AND summary_struct->>'capability' = 'OBS_FINANCE_READ'",
            ),
          ) ===
            pagesBefore + 1,
          'one P1 ROLE_PERMISSION_CHANGED',
        );
      },
    );
    await step(
      's8.4 [8c] a locked edit (BREAK_GLASS_DOCUMENT + STUDENT_SUPPORT) and an edit without SUPER_ADMIN are 422 at the options: no challenge is stored',
      async () => {
        const challenges = (): string => sql('SELECT count(*) FROM ops.admin_webauthn_challenge');
        const before = challenges();
        const bg = row('BREAK_GLASS_DOCUMENT');
        const locked = await stepUp(
          'SUPER_ADMIN',
          'PUT',
          '/api/v1/admin/role-permissions/BREAK_GLASS_DOCUMENT',
          'ROLE_PERMISSION_SET',
          {
            capability: 'BREAK_GLASS_DOCUMENT',
            roles: ['STUDENT_SUPPORT', ...bg.roles].sort(),
            expected_version: bg.version,
            reason: REASON,
          },
        );
        check(
          locked.stage === 'options' && locked.status === 422,
          'locked edit refused at the options',
          locked,
        );
        const noSuper = await stepUp(
          'SUPER_ADMIN',
          'PUT',
          '/api/v1/admin/role-permissions/OBS_FINANCE_READ',
          'ROLE_PERMISSION_SET',
          {
            capability: 'OBS_FINANCE_READ',
            roles: ['FINANCE_ANALYST'],
            expected_version: row('OBS_FINANCE_READ').version,
            reason: REASON,
          },
        );
        check(noSuper.status === 422, 'an edit removing SUPER_ADMIN is 422', noSuper);
        check(challenges() === before, 'no challenge was stored');
      },
    );
    await step(
      's8.5 [8d] a reset with a stale epoch is 409; with the fresh epoch it is 200 and WIKI_EDITOR loses the capability on its next request',
      async () => {
        const view = expectStatus(
          await opsApi('GET', '/api/v1/admin/role-permissions', { token: as('SUPER_ADMIN').token }),
          200,
          'view',
        );
        const epoch = Number(view.body['epoch']);
        const stale = await stepUp(
          'SUPER_ADMIN',
          'POST',
          '/api/v1/admin/role-permissions/reset',
          'ROLE_PERMISSIONS_RESET',
          { expected_epoch: epoch - 1, reason: REASON },
        );
        check(stale.status === 409, 'a stale epoch is 409', stale);
        const fresh = await stepUp(
          'SUPER_ADMIN',
          'POST',
          '/api/v1/admin/role-permissions/reset',
          'ROLE_PERMISSIONS_RESET',
          { expected_epoch: epoch, reason: REASON },
        );
        check(fresh.status === 200, 'the fresh epoch resets', fresh);
        check(
          !(await cap('WIKI_EDITOR')).includes('OBS_FINANCE_READ'),
          'the grant is gone on the very next request',
        );
      },
    );

    // ---- G9: the crawler chain -------------------------------------------------------------------------------------------------------------------------
    const targetKey = `fixture:g9-${randomUUID().slice(0, 8)}:${SEASON}`;
    const pausedKey = `fixture:g9-paused-${randomUUID().slice(0, 8)}:${SEASON}`;
    const seeds = [`${FIXTURE_ORIGIN}/hub`, `${FIXTURE_ORIGIN}/nonce/${randomUUID()}`];
    const hostPayload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      kind: 'ALLOWLIST_UPSERT',
      host: FIXTURE_HOST,
      country_iso2: 'PL',
      org_kind: 'UNIVERSITY',
      allow_subdomains: false,
      default_fetch_mode: 'HTTP_FIRST',
      active: true,
      ...over,
    });
    const targetPayload = (key: string, bound: boolean): Record<string, unknown> => ({
      kind: 'CRAWL_TARGET_UPSERT',
      target_key: key,
      country_iso2: 'PL',
      layer_hint: 'PROGRAM',
      seed_urls: seeds,
      max_depth: 1,
      max_pages: 5,
      active: true,
      ...(bound ? { bound_layer: 'PROGRAM_SPEC', bound_node_key: BOUND_NODE, season: SEASON } : {}),
    });
    const runOf = (key: string | null, kind: string): string =>
      sql(
        `SELECT status || ':' || coalesce(error_code, '-') || ':' || snapshot_stored_count || ':' || targets_processed FROM wiki.crawl_run WHERE ${key === null ? `run_kind = '${kind}' AND season = '${SEASON}'` : `target_key = '${key}'`} ORDER BY created_at DESC LIMIT 1`,
      );

    await step(
      's8.6 [G9] SUPER_ADMIN upserts the allow-list host (the local fixture); then WIKI_EDITOR upserts a bound crawl target and an unbound one; the curator applies each',
      async () => {
        const a = await queued(
          'SUPER_ADMIN',
          '/api/v1/admin/wiki/allowlist',
          'WIKI_ALLOWLIST_UPSERT',
          hostPayload(),
        );
        curator();
        check(outcome(a) === 'APPLIED:-', 'the allow-list upsert is applied', outcome(a));
        const t = await queued(
          'WIKI_EDITOR',
          '/api/v1/admin/wiki/crawl-targets',
          'WIKI_CRAWL_TARGET_UPSERT',
          targetPayload(targetKey, true),
        );
        const second = await queued(
          'WIKI_EDITOR',
          '/api/v1/admin/wiki/crawl-targets',
          'WIKI_CRAWL_TARGET_UPSERT',
          targetPayload(pausedKey, false),
        );
        curator();
        check(outcome(t) === 'APPLIED:-', 'the bound target is applied', outcome(t));
        check(outcome(second) === 'APPLIED:-', 'the unbound target is applied', outcome(second));
        check(
          sql(
            `SELECT bound_layer || ':' || bound_node_key FROM wiki.crawl_target WHERE target_key = '${targetKey}'`,
          ) === `PROGRAM_SPEC:${BOUND_NODE}`,
          'the target is bound to its node',
        );
        check(
          sql(
            `SELECT count(*) FROM wiki.human_edit_receipt WHERE request_id IN ('${a}', '${t}', '${second}')`,
          ) === '3',
          'each action left a receipt',
        );
      },
    );
    await step(
      's8.7 [G9] OPS_MANAGER triggers CRAWL_ONLY: the run reaches SUCCEEDED with stored snapshots, and GET /admin/wiki/crawl-runs says so',
      async () => {
        const id = await queued('OPS_MANAGER', '/api/v1/admin/wiki/crawl-runs', 'WIKI_CRAWL_TRIGGER', {
          kind: 'CRAWL_RUN_TRIGGER',
          target_key: targetKey,
          mode: 'CRAWL_ONLY',
        });
        curator();
        check(outcome(id) === 'APPLIED:-', 'the trigger is applied', outcome(id));
        const state = runOf(targetKey, 'CRAWL_TARGET');
        check(
          state.startsWith('SUCCEEDED:-:') && Number(state.split(':')[2]) >= 1,
          'SUCCEEDED with stored snapshots',
          state,
        );
        const list = expectStatus(
          await opsApi('GET', '/api/v1/admin/wiki/crawl-runs', { token: as('OPS_MANAGER').token }),
          200,
          'runs',
        );
        const runs = list.body['runs'] as Array<{
          target_key: string | null;
          status: string;
          counts: { snapshot_stored: number };
        }>;
        const mine = runs.find((r) => r.target_key === targetKey);
        check(
          mine?.status === 'SUCCEEDED' && (mine.counts.snapshot_stored ?? 0) >= 1,
          'GET /admin/wiki/crawl-runs shows SUCCEEDED with stored snapshots',
          mine,
        );
      },
    );
    await step(
      's8.8 [G9][G8] OPS_MANAGER pulls crawler.paused: a triggered run ends PAUSED without a fetch; the switch is lifted again',
      async () => {
        const pause = (enabled: boolean) =>
          stepUp('OPS_MANAGER', 'PATCH', '/api/v1/admin/flags/crawler.paused', 'CRAWLER_PAUSE_SET', {
            flag_key: 'crawler.paused',
            enabled,
            reason: REASON,
          });
        check((await pause(true)).status === 200, 'crawler.paused set');
        const id = await queued('OPS_MANAGER', '/api/v1/admin/wiki/crawl-runs', 'WIKI_CRAWL_TRIGGER', {
          kind: 'CRAWL_RUN_TRIGGER',
          target_key: pausedKey,
          mode: 'CRAWL_ONLY',
        });
        curator();
        check(outcome(id) === 'APPLIED:-', 'the trigger itself is accepted', outcome(id));
        check(
          runOf(pausedKey, 'CRAWL_TARGET').startsWith('PAUSED:CRAWLER_PAUSED:0:'),
          'the run is PAUSED / CRAWLER_PAUSED with no snapshot',
          runOf(pausedKey, 'CRAWL_TARGET'),
        );
        check((await pause(false)).status === 200, 'crawler.paused lifted');
      },
    );
    await step(
      's8.9 [G9] OPS_MANAGER triggers a SEASONAL_BUILD from the database alone (no CLI flag): it crawls the bound target and hands WF-19 its spec; the DEEP_VERIFIED node is left untouched',
      async () => {
        const id = await queued('OPS_MANAGER', '/api/v1/admin/wiki/seasonal-build', 'WIKI_SEASONAL_BUILD', {
          kind: 'SEASONAL_BUILD_TRIGGER',
          season: SEASON,
          country_iso2: 'PL',
        });
        curator();
        check(outcome(id) === 'APPLIED:-', 'the build is accepted', outcome(id));
        const state = runOf(null, 'SEASONAL_BUILD');
        check(
          state.startsWith('SUCCEEDED:-:') && Number(state.split(':')[3]) >= 1,
          'the season build SUCCEEDED over the bound target',
          state,
        );
        check(
          sql(
            `SELECT verification_depth FROM wiki.program_season_spec WHERE program_id = 'wut:bsc-cs-networks' AND admission_season = '${SEASON}'`,
          ) === 'DEEP_VERIFIED',
          'the DEEP_VERIFIED node was not touched',
        );
      },
    );

    // ---- tampered requests: one outcome, one P1, zero writes ---------------------------------------------------------------------------------------------
    await step(
      's8.10 [G8][IT 12 live] a payload changed after signing, with and without a recomputed hash, and a re-homed request id are each ONE REJECTED_STEP_UP and ONE P1 and write nothing; the untampered control is applied with no ticket',
      async () => {
        const host = (n: string): string => `s8-${n}-${randomUUID().slice(0, 6)}.edu.pl`;
        const [hA, hB, hC, hD] = [host('a'), host('b'), host('c'), host('d')] as [
          string,
          string,
          string,
          string,
        ];
        const mk = (h: string) =>
          queued(
            'SUPER_ADMIN',
            '/api/v1/admin/wiki/allowlist',
            'WIKI_ALLOWLIST_UPSERT',
            hostPayload({ host: h }),
          );
        const [i, ii, iii, control] = [await mk(hA), await mk(hB), await mk(hC), await mk(hD)] as [
          string,
          string,
          string,
          string,
        ];
        const other = `evil-${randomUUID().slice(0, 6)}.edu.pl`;
        migrator(
          `UPDATE apps.wiki_curator_request SET payload_json = jsonb_set(payload_json, '{host}', '"${other}"') WHERE id = '${i}'`,
        );
        const stored = JSON.parse(
          sql(`SELECT payload_json FROM apps.wiki_curator_request WHERE id = '${ii}'`),
        ) as Record<string, unknown>;
        const swapped = { ...stored, host: other };
        migrator(
          `UPDATE apps.wiki_curator_request SET payload_json = '${JSON.stringify(swapped)}'::jsonb, payload_sha256 = '${payloadSha256(swapped)}' WHERE id = '${ii}'`,
        );
        const rehomed = randomUUID();
        migrator(
          `UPDATE apps.wiki_curator_request SET id = '${rehomed}', dedupe_key = 'backoffice:${rehomed}' WHERE id = '${iii}'`,
        );
        curator();
        check(outcome(i) === 'REJECTED_STEP_UP:PAYLOAD_HASH_MISMATCH', 'variant (i)', outcome(i));
        check(outcome(ii) === 'REJECTED_STEP_UP:CHALLENGE_MISMATCH', 'variant (ii)', outcome(ii));
        check(outcome(rehomed) === 'REJECTED_STEP_UP:REQUEST_ID_MISMATCH', 'variant (iii)', outcome(rehomed));
        check(outcome(control) === 'APPLIED:-', 'the control is applied', outcome(control));
        check(
          sql(
            `SELECT count(*) FROM wiki.official_domain_allowlist WHERE host IN ('${hA}', '${hB}', '${hC}', '${other}')`,
          ) === '0',
          'zero allow-list writes by the tampered requests',
        );
        check(
          sql(`SELECT count(*) FROM wiki.official_domain_allowlist WHERE host = '${hD}'`) === '1',
          'the control wrote its host',
        );
        for (const id of [i, ii, rehomed])
          check(
            sql(`SELECT count(*) FROM wiki.curator_request_outcome WHERE request_id = '${id}'`) === '1',
            'exactly one outcome row',
          );
        // the ops-api's rejection watch (60 s) raises exactly one P1 per rejected request, through the alert throttle's sink
        await waitFor('one P1 per tampered request', 150_000, () =>
          [i, ii, rehomed].every((id) => tickets(id) === 1) ? true : undefined,
        );
        await sleep(1_000);
        check(
          [i, ii, rehomed].every((id) => tickets(id) === 1),
          'still exactly one P1 each',
        );
        check(tickets(control) === 0, 'the control raised no ticket');
        restore.push(`DELETE FROM wiki.official_domain_allowlist WHERE host = '${hD}'`);
      },
    );

    // ---- 8e: the canary ---------------------------------------------------------------------------------------------------------------------------------
    await step(
      's8.11 [8e] every STEP_UP challenge consumed in s8 joins exactly one audit row (a Wiki action also exactly one curator request); the ROLE_PERMISSION_* history carries no PII',
      () => {
        // a step-up joins exactly ONE audit row; a Wiki action's challenge also joins exactly ONE curator request (the request carries the proof the curator re-verifies), every other action's none
        const orphans = sql(`SELECT count(*) FROM ops.admin_webauthn_challenge c
         WHERE c.purpose = 'STEP_UP' AND c.consumed_at >= '${startedAt}'
           AND ((SELECT count(*) FROM ops.admin_audit_log a WHERE a.step_up_challenge_sha256 = c.challenge_sha256) <> 1
             OR (SELECT count(*) FROM apps.wiki_curator_request r WHERE r.step_up_challenge_sha256 = c.challenge_sha256)
                <> CASE WHEN starts_with(c.action_type, 'WIKI_') THEN 1 ELSE 0 END)`);
        check(
          orphans === '0',
          'every consumed challenge joins exactly one audit row (and a Wiki action exactly one request)',
          orphans,
        );
        const roleChanges = sql(
          `SELECT count(*) FROM ops.role_permission_change WHERE changed_at >= '${startedAt}'`,
        );
        check(
          Number(roleChanges) >= 2,
          'the ROLE_PERMISSION_* challenges are inside that count',
          roleChanges,
        );
        const pii = sql(`SELECT count(*) FROM (
          SELECT row_to_json(h)::text AS t FROM ops.role_permission_change h WHERE changed_at >= '${startedAt}'
          UNION ALL SELECT row_to_json(r)::text FROM wiki.crawl_run r WHERE created_at >= '${startedAt}'
          UNION ALL SELECT row_to_json(q)::text FROM apps.wiki_curator_request q WHERE created_at >= '${startedAt}'
          UNION ALL SELECT row_to_json(o)::text FROM wiki.curator_request_outcome o WHERE decided_at >= '${startedAt}'
          UNION ALL SELECT row_to_json(a)::text FROM ops.admin_audit_log a WHERE created_at >= '${startedAt}'
          UNION ALL SELECT row_to_json(d)::text FROM ops.discrepancy_ticket d WHERE created_at >= '${startedAt}') x
         WHERE t LIKE '%@${SMOKE_EMAIL_DOMAIN}%'`);
        check(pii === '0', 'no admin e-mail address in any row this stage wrote', pii);
      },
    );
  } finally {
    try {
      // leave the database as s8 found it: the fixture host as it was, the switch as it was, the targets switched off
      if (originalHost === '')
        sql(`DELETE FROM wiki.official_domain_allowlist WHERE host = '${FIXTURE_HOST}'`);
      else {
        const [active, subdomains, ...notes] = originalHost.split(',');
        sql(
          `UPDATE wiki.official_domain_allowlist SET active = ${active}, allow_subdomains = ${subdomains}, notes = ${notes.join(',')} WHERE host = '${FIXTURE_HOST}'`,
        );
      }
      sql("UPDATE wiki.crawl_target SET active = false WHERE target_key LIKE 'fixture:g9-%'");
      for (const statement of restore) sql(statement);
    } catch (error) {
      log(`s8 cleanup: ${error instanceof Error ? error.message : String(error)}`);
    }
    ops.stop();
    rmSync(dir, { recursive: true, force: true });
    await sleep(300);
  }
}
