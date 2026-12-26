import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import { payloadSha256 } from '@prometheus/kernel';
import { ORIGIN, openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { breakerSnapshot } from './support/global-state.js';
import { asMigrator, restoreRolePermissions } from './support/step-up-it.js';

/**
 * [T6 M-C2b][architect RBAC-CONFIGURABLE sections 4-5 (ITs 5, 7, 9), CRAWLER-PAUSED-KEY ruling, option-B memo sections 3 and 4, reviewer C2-L-1][guardrails: G8 step-up,
 * `PATCH crawler.paused` S/O and every other flag S only, a refused edit stores no challenge, the allow-list is SUPER_ADMIN only, the signed payload is stored verbatim]
 * the founder-facing controls over the REAL database as `ops_api_server`, every refusal with the control that proves the fixture is otherwise accepted.
 */
describe('[T6-M-C2b] flags, permission table and crawler controls over HTTP', () => {
  let it$: OpsApiIt;
  const admins = new Map<AdminRole, TestAdmin>();
  const tokens = new Map<AdminRole, string>();
  const q = (text: string): string => adminSql(text);
  const admin = (role: AdminRole): TestAdmin => {
    const a = admins.get(role);
    if (a === undefined) throw new Error(role);
    return a;
  };
  const tokenOf = (role: AdminRole): string => tokens.get(role) ?? '';
  const challengeCount = (): number => Number(q('SELECT count(*) FROM ops.admin_webauthn_challenge'));
  const auditCount = (action: string): number =>
    Number(q(`SELECT count(*) FROM ops.admin_audit_log WHERE action = '${action}'`));
  const RESET_FLAGS =
    "UPDATE ops.system_feature_flag SET enabled = false, source = 'SEED', updated_by_admin_id = NULL, reason = NULL WHERE flag_key IN ('crawler.paused', 'cold_utm_chat_first')";
  const requestIds: string[] = [];
  const hosts: string[] = [];
  const targets: string[] = [];
  const reason = 'founder decision, checked against the docs';
  let restoreBreakers = (): void => undefined;

  beforeAll(async () => {
    // the clear-breaker tests trip CB-02, CB-03, CB-04 and CB-05: the rows go back exactly as they were (R1 HIGH-3; the guard in support/it-global-state-guard.ts fails a file that does not)
    restoreBreakers = breakerSnapshot();
    it$ = await openOpsApiIt();
    for (const role of ADMIN_ROLES) {
      const a = await it$.admin(role);
      admins.set(role, a);
      tokens.set(role, await it$.login(a));
    }
    restoreRolePermissions(admin('SUPER_ADMIN').id);
    asMigrator(RESET_FLAGS);
  });
  afterAll(async () => {
    restoreRolePermissions(admin('SUPER_ADMIN').id);
    asMigrator(RESET_FLAGS);
    restoreBreakers();
    for (const id of requestIds) asMigrator(`DELETE FROM apps.wiki_curator_request WHERE id = '${id}'`);
    for (const h of hosts) asMigrator(`DELETE FROM wiki.official_domain_allowlist WHERE host = '${h}'`);
    for (const t of targets) asMigrator(`DELETE FROM wiki.crawl_target WHERE target_key = '${t}'`);
    await it$?.close();
  });

  /** options (the step-up preflight) then the route with the assertion; returns the route's answer, or the options' refusal. */
  async function stepUp(
    role: AdminRole,
    method: 'POST' | 'PUT' | 'PATCH',
    path: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown>; stage: 'options' | 'route' }> {
    const token = tokenOf(role);
    const options = await it$.request('POST', '/api/v1/admin/step-up/options', {
      token,
      body: { action_type: action, payload },
    });
    if (options.status !== 200) return { status: options.status, body: options.body, stage: 'options' };
    const assertion = admin(role).auth.assert(options.body as never, ORIGIN);
    const res = await it$.request(method, path, { token, body: { payload, assertion } });
    return { status: res.status, body: res.body, stage: 'route' };
  }

  describe('PATCH /flags/:flagKey (C2-L-1, IT 7)', () => {
    const flagState = (key: string): string =>
      q(
        `SELECT enabled || ',' || source || ',' || coalesce(updated_by_admin_id::text, '-') FROM ops.system_feature_flag WHERE flag_key = '${key}'`,
      );

    it('OPS_MANAGER toggles crawler.paused under CRAWLER_PAUSE_SET: 200, the row and the audit row say who, and nothing else moved', async () => {
      const before = flagState('cold_utm_chat_first');
      const audits = auditCount('CRAWLER_PAUSE_SET');
      const res = await stepUp(
        'OPS_MANAGER',
        'PATCH',
        '/api/v1/admin/flags/crawler.paused',
        'CRAWLER_PAUSE_SET',
        {
          flag_key: 'crawler.paused',
          enabled: true,
          reason,
        },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ flag_key: 'crawler.paused', enabled: true, changed: true });
      expect(flagState('crawler.paused')).toBe(`true,ADMIN,${admin('OPS_MANAGER').id}`);
      expect(flagState('cold_utm_chat_first')).toBe(before);
      expect(auditCount('CRAWLER_PAUSE_SET')).toBe(audits + 1);
      expect(
        q(
          "SELECT target_type || ' ' || target_id FROM ops.admin_audit_log WHERE action = 'CRAWLER_PAUSE_SET' ORDER BY id DESC LIMIT 1",
        ),
      ).toBe('FEATURE_FLAG FLAG:crawler.paused');
    });

    it('OPS_MANAGER on any other flag is 403 before the body is read; SUPER_ADMIN toggles it under FLAG_SET', async () => {
      const refused = await it$.request('PATCH', '/api/v1/admin/flags/cold_utm_chat_first', {
        token: tokenOf('OPS_MANAGER'),
        body: {},
      });
      expect(refused.status).toBe(403);
      const ok = await stepUp('SUPER_ADMIN', 'PATCH', '/api/v1/admin/flags/cold_utm_chat_first', 'FLAG_SET', {
        flag_key: 'cold_utm_chat_first',
        enabled: true,
        reason,
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(flagState('cold_utm_chat_first')).toBe(`true,ADMIN,${admin('SUPER_ADMIN').id}`);
    });

    it('a FLAG_SET signature cannot move crawler.paused: the options are refused (422), and a FLAG_SET challenge presented at the crawler.paused path is a 403 that changes nothing', async () => {
      asMigrator(RESET_FLAGS);
      const direct = await stepUp('SUPER_ADMIN', 'PATCH', '/api/v1/admin/flags/crawler.paused', 'FLAG_SET', {
        flag_key: 'crawler.paused',
        enabled: true,
        reason,
      });
      expect([direct.stage, direct.status]).toEqual(['options', 422]);
      // a REAL FLAG_SET challenge (for another flag), its assertion presented with a crawler.paused body at the crawler.paused path
      const token = tokenOf('SUPER_ADMIN');
      const own = { flag_key: 'cold_utm_chat_first', enabled: true, reason };
      const options = await it$.request('POST', '/api/v1/admin/step-up/options', {
        token,
        body: { action_type: 'FLAG_SET', payload: own },
      });
      expect(options.status).toBe(200);
      const assertion = admin('SUPER_ADMIN').auth.assert(options.body as never, ORIGIN);
      const audits = auditCount('CRAWLER_PAUSE_SET');
      const swapped = await it$.request('PATCH', '/api/v1/admin/flags/crawler.paused', {
        token,
        body: { payload: { flag_key: 'crawler.paused', enabled: true, reason }, assertion },
      });
      expect(swapped.status).toBe(403);
      expect(swapped.body['code']).toBe('STEP_UP_REQUIRED');
      expect(flagState('crawler.paused')).toBe('false,SEED,-');
      expect(auditCount('CRAWLER_PAUSE_SET')).toBe(audits);
      // CONTROL: the very same assertion, at the path of the flag it was signed for, is accepted
      const ok = await it$.request('PATCH', '/api/v1/admin/flags/cold_utm_chat_first', {
        token,
        body: { payload: own, assertion },
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    });

    it('the handler writes EXACTLY the flag of the signed payload: a payload for flag A at the path of flag B is a 400 and neither moves (C2-L-1)', async () => {
      asMigrator(RESET_FLAGS);
      const token = tokenOf('SUPER_ADMIN');
      const payload = { flag_key: 'cold_utm_chat_first', enabled: true, reason };
      const options = await it$.request('POST', '/api/v1/admin/step-up/options', {
        token,
        body: { action_type: 'FLAG_SET', payload },
      });
      const assertion = admin('SUPER_ADMIN').auth.assert(options.body as never, ORIGIN);
      const before = [flagState('cold_utm_chat_first'), flagState('scale_pause')];
      const res = await it$.request('PATCH', '/api/v1/admin/flags/scale_pause', {
        token,
        body: { payload, assertion },
      });
      expect(res.status).toBe(400);
      expect([flagState('cold_utm_chat_first'), flagState('scale_pause')]).toEqual(before);
    });

    it('an unknown flag is 404 and a malformed key is 400 (the router hands the dotted segment to the handler intact)', async () => {
      const missing = await stepUp('SUPER_ADMIN', 'PATCH', '/api/v1/admin/flags/does_not_exist', 'FLAG_SET', {
        flag_key: 'does_not_exist',
        enabled: true,
        reason,
      });
      expect(missing.status).toBe(404);
      const bad = { flag_key: 'crawler..paused', enabled: true, reason };
      // the options refuse the payload (422) and store nothing; at the ROUTE the strict schema refuses it too (400), whatever assertion comes with it
      const malformed = await stepUp(
        'SUPER_ADMIN',
        'PATCH',
        '/api/v1/admin/flags/crawler..paused',
        'FLAG_SET',
        bad,
      );
      expect([malformed.stage, malformed.status]).toEqual(['options', 422]);
      const good = { flag_key: 'cold_utm_chat_first', enabled: true, reason };
      const options = await it$.request('POST', '/api/v1/admin/step-up/options', {
        token: tokenOf('SUPER_ADMIN'),
        body: { action_type: 'FLAG_SET', payload: good },
      });
      const assertion = admin('SUPER_ADMIN').auth.assert(options.body as never, ORIGIN);
      const atRoute = await it$.request('PATCH', '/api/v1/admin/flags/crawler..paused', {
        token: tokenOf('SUPER_ADMIN'),
        body: { payload: bad, assertion },
      });
      expect(atRoute.status).toBe(400);
    });
  });

  describe('POST /breakers/:breakerId/clear (R4, C2-M-1)', () => {
    const breakerState = (id: string): string =>
      q(`SELECT state FROM econ.breaker_state WHERE breaker_id = '${id}'`);
    const trip = (id: string): void => {
      q(`UPDATE econ.breaker_state SET state = 'RED', tripped_at = now() WHERE breaker_id = '${id}'`);
    };
    const clearPath = (id: string): string => `/api/v1/admin/breakers/${id}/clear`;
    const payloadOf = (id: string): Record<string, unknown> => ({ breaker_id: id, reason });

    it('SUPER_ADMIN clears a RED breaker with a step-up: 200, GREEN, an ADMIN breaker event and a BREAKER_CLEAR audit row; a replay is audited as BREAKER_CLEAR_REPLAY and moves nothing', async () => {
      trip('CB-02');
      const events = Number(
        q("SELECT count(*) FROM econ.breaker_event WHERE breaker_id = 'CB-02' AND actor = 'ADMIN'"),
      );
      const ok = await stepUp('SUPER_ADMIN', 'POST', clearPath('CB-02'), 'BREAKER_CLEAR', payloadOf('CB-02'));
      expect([ok.status, ok.body['cleared']], JSON.stringify(ok.body)).toEqual([200, true]);
      expect(breakerState('CB-02')).toBe('GREEN');
      expect(
        Number(q("SELECT count(*) FROM econ.breaker_event WHERE breaker_id = 'CB-02' AND actor = 'ADMIN'")),
      ).toBe(events + 1);
      expect(
        q(
          "SELECT action || ' ' || target_id || ' ' || (before_json->>'breaker_status') || '>' || (after_json->>'breaker_status') FROM ops.admin_audit_log WHERE action = 'BREAKER_CLEAR' ORDER BY id DESC LIMIT 1",
        ),
      ).toBe('BREAKER_CLEAR BREAKER:CB-02 RED>GREEN');
      const replay = await stepUp(
        'SUPER_ADMIN',
        'POST',
        clearPath('CB-02'),
        'BREAKER_CLEAR',
        payloadOf('CB-02'),
      );
      expect([replay.status, replay.body['cleared']]).toEqual([200, false]);
      expect(auditCount('BREAKER_CLEAR_REPLAY')).toBe(1);
    });

    it('CONTROL: a role without the capability is 403 and the breaker stays RED; a payload for CB-03 at the path of CB-04 is refused and neither moves', async () => {
      trip('CB-03');
      trip('CB-04');
      const res = await it$.request('POST', clearPath('CB-03'), { token: tokenOf('OPS_MANAGER'), body: {} });
      expect(res.status).toBe(403);
      const crossed = await stepUp(
        'SUPER_ADMIN',
        'POST',
        clearPath('CB-04'),
        'BREAKER_CLEAR',
        payloadOf('CB-03'),
      );
      expect(crossed.status).not.toBe(200);
      expect([breakerState('CB-03'), breakerState('CB-04')]).toEqual(['RED', 'RED']);
    });

    it('the definer refuses a direct call without a challenge consumed in its own transaction, with a wrong challenge, and with a challenge consumed by an earlier clear', () => {
      trip('CB-05');
      const adminId = admin('SUPER_ADMIN').id;
      const direct = (challenge: string): string =>
        q(
          `SET ROLE ops_api; SELECT econ.clear_breaker('CB-05', 'a reason that was signed', '${adminId}', '${challenge}')`,
        );
      expect(() => direct('a'.repeat(64))).toThrow(/STEP_UP_NOT_CONSUMED_IN_TX/);
      const spent = q(
        "SELECT step_up_challenge_sha256 FROM ops.admin_audit_log WHERE action = 'BREAKER_CLEAR' ORDER BY id DESC LIMIT 1",
      );
      expect(spent).toMatch(/^[0-9a-f]{64}$/);
      expect(() => direct(spent)).toThrow(/STEP_UP_NOT_CONSUMED_IN_TX/);
      expect(breakerState('CB-05')).toBe('RED');
    });
  });

  describe('the permission table routes (IT 5, 9)', () => {
    const row = (cap: string): { version: number; roles: string[] } => {
      const [version = '1', roles = ''] = q(
        `SELECT version || '|' || array_to_string(roles, ',') FROM ops.role_permission WHERE capability = '${cap}'`,
      ).split('|');
      return { version: Number(version), roles: roles.split(',') };
    };

    it('GET /role-permissions: SUPER_ADMIN reads all 58 capabilities with locks, ceilings and the routes that name them; OPS_MANAGER is 403', async () => {
      const res = await it$.request('GET', '/api/v1/admin/role-permissions', {
        token: tokenOf('SUPER_ADMIN'),
      });
      expect(res.status).toBe(200);
      const caps = res.body['capabilities'] as Array<Record<string, unknown>>;
      expect(caps).toHaveLength(58);
      expect(caps.find((c) => c['capability'] === 'WIKI_ALLOWLIST_UPSERT')).toMatchObject({
        roles: ['SUPER_ADMIN'],
        ceiling: ['SUPER_ADMIN'],
        locks: ['L7', 'L9'],
        routes: ['WIKI_ALLOWLIST_UPSERT'],
      });
      expect(typeof res.body['epoch']).toBe('number');
      expect(
        (await it$.request('GET', '/api/v1/admin/role-permissions', { token: tokenOf('OPS_MANAGER') }))
          .status,
      ).toBe(403);
    });

    it('a locked edit is refused at the options (422), stores no challenge, consumes nothing and writes no audit row', async () => {
      const before = challengeCount();
      const audits = auditCount('ROLE_PERMISSION_SET');
      const breakGlass = row('BREAK_GLASS_DOCUMENT');
      const locked = await stepUp(
        'SUPER_ADMIN',
        'PUT',
        '/api/v1/admin/role-permissions/BREAK_GLASS_DOCUMENT',
        'ROLE_PERMISSION_SET',
        {
          capability: 'BREAK_GLASS_DOCUMENT',
          roles: ['STUDENT_SUPPORT', ...breakGlass.roles].sort(),
          expected_version: breakGlass.version,
          reason,
        },
      );
      expect([locked.stage, locked.status, locked.body['code']]).toEqual([
        'options',
        422,
        'ROLE_PERMISSION_LOCKED',
      ]);
      const allowlist = row('WIKI_ALLOWLIST_UPSERT');
      const lockedAllowlist = await stepUp(
        'SUPER_ADMIN',
        'PUT',
        '/api/v1/admin/role-permissions/WIKI_ALLOWLIST_UPSERT',
        'ROLE_PERMISSION_SET',
        {
          capability: 'WIKI_ALLOWLIST_UPSERT',
          roles: ['OPS_MANAGER', 'SUPER_ADMIN'],
          expected_version: allowlist.version,
          reason,
        },
      );
      expect([lockedAllowlist.status, lockedAllowlist.body['code']]).toEqual([422, 'ROLE_PERMISSION_LOCKED']);
      // the schema refuses a role set without SUPER_ADMIN (L4) before the preflight
      const noSuper = await stepUp(
        'SUPER_ADMIN',
        'PUT',
        '/api/v1/admin/role-permissions/OBS_FINANCE_READ',
        'ROLE_PERMISSION_SET',
        {
          capability: 'OBS_FINANCE_READ',
          roles: ['FINANCE_ANALYST'],
          expected_version: row('OBS_FINANCE_READ').version,
          reason,
        },
      );
      expect(noSuper.status).toBe(422);
      expect(challengeCount()).toBe(before);
      expect(auditCount('ROLE_PERMISSION_SET')).toBe(audits);
    });

    it('a founder grant takes effect on the next request and is audited; a stale version is 409; a reset with a stale epoch is 409 and a fresh one restores the seed; a no-op reset is still audited', async () => {
      const obs = row('OBS_FINANCE_READ');
      const writer = tokenOf('WIKI_EDITOR');
      const pages = (): number =>
        Number(
          q(
            "SELECT count(*) FROM ops.discrepancy_ticket WHERE category = 'ROLE_PERMISSION_CHANGED' AND priority = 'P1' AND summary_struct->>'capability' = 'OBS_FINANCE_READ'",
          ),
        );
      const pagesBefore = pages();
      expect(
        (await it$.request('GET', '/api/v1/admin/me', { token: writer })).body['capabilities'],
      ).not.toContain('OBS_FINANCE_READ');
      const put = await stepUp(
        'SUPER_ADMIN',
        'PUT',
        '/api/v1/admin/role-permissions/OBS_FINANCE_READ',
        'ROLE_PERMISSION_SET',
        {
          capability: 'OBS_FINANCE_READ',
          roles: [...new Set([...obs.roles, 'WIKI_EDITOR'])].sort(),
          expected_version: obs.version,
          reason,
        },
      );
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(put.body['version']).toBe(obs.version + 1);
      // [RBAC-CONFIGURABLE section 6] the change is paged as a P1 with the added role, in the transaction of the change
      expect(pages()).toBe(pagesBefore + 1);
      expect(
        q(
          "SELECT summary_struct->'added'::text FROM ops.discrepancy_ticket WHERE category = 'ROLE_PERMISSION_CHANGED' AND summary_struct->>'capability' = 'OBS_FINANCE_READ' ORDER BY created_at DESC LIMIT 1",
        ),
      ).toBe('["WIKI_EDITOR"]');
      expect(
        (await it$.request('GET', '/api/v1/admin/me', { token: writer })).body['capabilities'],
      ).toContain('OBS_FINANCE_READ');
      expect(
        q(
          "SELECT target_id || ' ' || coalesce(after_json->>'permission_version', '') FROM ops.admin_audit_log WHERE action = 'ROLE_PERMISSION_SET' ORDER BY id DESC LIMIT 1",
        ),
      ).toBe(`ROLE_PERMISSION:OBS_FINANCE_READ ${obs.version + 1}`);
      const stale = await stepUp(
        'SUPER_ADMIN',
        'PUT',
        '/api/v1/admin/role-permissions/OBS_FINANCE_READ',
        'ROLE_PERMISSION_SET',
        {
          capability: 'OBS_FINANCE_READ',
          roles: obs.roles,
          expected_version: obs.version,
          reason,
        },
      );
      expect([stale.status, stale.body['code']]).toEqual([409, 'ROLE_PERMISSION_STALE']);
      expect(pages()).toBe(pagesBefore + 1); // CONTROL: a refused change pages nothing
      const view = await it$.request('GET', '/api/v1/admin/role-permissions', {
        token: tokenOf('SUPER_ADMIN'),
      });
      const epoch = Number(view.body['epoch']);
      const staleReset = await stepUp(
        'SUPER_ADMIN',
        'POST',
        '/api/v1/admin/role-permissions/reset',
        'ROLE_PERMISSIONS_RESET',
        {
          expected_epoch: epoch - 1,
          reason,
        },
      );
      expect(staleReset.status).toBe(409);
      const reset = await stepUp(
        'SUPER_ADMIN',
        'POST',
        '/api/v1/admin/role-permissions/reset',
        'ROLE_PERMISSIONS_RESET',
        {
          expected_epoch: epoch,
          reason,
        },
      );
      expect(reset.status, JSON.stringify(reset.body)).toBe(200);
      expect((reset.body['changed'] as unknown[]).length).toBe(1);
      expect(
        (await it$.request('GET', '/api/v1/admin/me', { token: writer })).body['capabilities'],
      ).not.toContain('OBS_FINANCE_READ');
      const audits = auditCount('ROLE_PERMISSIONS_RESET');
      const fresh = await it$.request('GET', '/api/v1/admin/role-permissions', {
        token: tokenOf('SUPER_ADMIN'),
      });
      const noop = await stepUp(
        'SUPER_ADMIN',
        'POST',
        '/api/v1/admin/role-permissions/reset',
        'ROLE_PERMISSIONS_RESET',
        {
          expected_epoch: Number(fresh.body['epoch']),
          reason,
        },
      );
      expect(noop.status).toBe(200);
      expect(auditCount('ROLE_PERMISSIONS_RESET')).toBe(audits + 1);
    });
  });

  describe('[RBAC IT 9] a reset racing a PUT', () => {
    it('a PUT whose version went stale is 409 and a reset whose epoch was read BEFORE a concurrent PUT is 409 and changes nothing; CONTROL: with the fresh epoch the reset applies', async () => {
      const row = (): { version: number; roles: string[] } => {
        const [version = '1', roles = ''] = q(
          "SELECT version || '|' || array_to_string(roles, ',') FROM ops.role_permission WHERE capability = 'OBS_FINANCE_READ'",
        ).split('|');
        return { version: Number(version), roles: roles.split(',') };
      };
      const epochOf = async (): Promise<number> =>
        Number(
          (await it$.request('GET', '/api/v1/admin/role-permissions', { token: tokenOf('SUPER_ADMIN') }))
            .body['epoch'],
        );
      const reset = (epoch: number) =>
        stepUp('SUPER_ADMIN', 'POST', '/api/v1/admin/role-permissions/reset', 'ROLE_PERMISSIONS_RESET', {
          expected_epoch: epoch,
          reason,
        });
      const start = row();
      const epochRead = await epochOf(); // the reset was prepared against this view
      const grant = (version: number) =>
        stepUp(
          'SUPER_ADMIN',
          'PUT',
          '/api/v1/admin/role-permissions/OBS_FINANCE_READ',
          'ROLE_PERMISSION_SET',
          {
            capability: 'OBS_FINANCE_READ',
            roles: [...new Set([...start.roles, 'WIKI_EDITOR'])].sort(),
            expected_version: version,
            reason,
          },
        );
      expect((await grant(start.version)).status).toBe(200); // the concurrent PUT lands first
      expect((await grant(start.version)).status).toBe(409); // a second PUT on the version it read
      const raced = await reset(epochRead);
      expect(raced.status).toBe(409);
      expect(row().roles).toContain('WIKI_EDITOR'); // the stale reset changed nothing
      const applied = await reset(await epochOf());
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
      expect(row().roles).not.toContain('WIKI_EDITOR');
    });
  });

  describe('crawler, seed and allow-list controls (option B)', () => {
    const host = `it-mc2b-${randomUUID().slice(0, 8)}.pw.edu.pl`;
    const base = (kind: string): Record<string, unknown> => {
      const id = randomUUID();
      requestIds.push(id);
      return { request_id: id, kind, reason };
    };
    const upsert = (h: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
      ...base('ALLOWLIST_UPSERT'),
      host: h,
      country_iso2: 'PL',
      org_kind: 'UNIVERSITY',
      allow_subdomains: true,
      default_fetch_mode: 'HTTP_FIRST',
      active: true,
      ...over,
    });

    it('SUPER_ADMIN queues an allow-list upsert: 202, the row carries the signed payload VERBATIM and the proof; the four other roles are 403', async () => {
      const payload = upsert(host);
      const res = await stepUp(
        'SUPER_ADMIN',
        'POST',
        '/api/v1/admin/wiki/allowlist',
        'WIKI_ALLOWLIST_UPSERT',
        payload,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(res.body).toEqual({ request_id: payload['request_id'], status: 'QUEUED' });
      const id = String(payload['request_id']);
      const stored = JSON.parse(
        q(
          `SELECT json_build_object('payload', payload_json, 'sha', payload_sha256, 'by', requested_by_admin_id, 'src', source, 'kind', kind, 'layer', layer, 'chal', step_up_challenge_sha256, 'has_assertion', step_up_assertion_json IS NOT NULL, 'dedupe', dedupe_key) FROM apps.wiki_curator_request WHERE id = '${id}'`,
        ),
      ) as Record<string, unknown>;
      expect(stored['payload']).toEqual(payload);
      expect(stored['sha']).toBe(payloadSha256(payload));
      expect(
        q(
          `SELECT payload_sha256 FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${String(stored['chal'])}'`,
        ),
      ).toBe(payloadSha256(payload));
      expect(stored).toMatchObject({
        by: admin('SUPER_ADMIN').id,
        src: 'BACKOFFICE',
        kind: 'ALLOWLIST_UPSERT',
        layer: null,
        has_assertion: true,
        dedupe: `backoffice:${id}`,
      });
      expect(
        Number(
          q(
            `SELECT count(*) FROM ops.admin_audit_log WHERE step_up_challenge_sha256 = '${String(stored['chal'])}'`,
          ),
        ),
      ).toBe(1);
      for (const role of ['OPS_MANAGER', 'WIKI_EDITOR', 'STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const)
        expect(
          (await it$.request('POST', '/api/v1/admin/wiki/allowlist', { token: tokenOf(role), body: {} }))
            .status,
          role,
        ).toBe(403);
      const status = await it$.request('GET', `/api/v1/admin/wiki/requests/${id}`, {
        token: tokenOf('WIKI_EDITOR'),
      });
      expect(status.body).toEqual({ request_id: id, status: 'QUEUED', detail_code: null });
    });

    it.each([
      ['a shared CDN host', 'tenant.github.io', 'HOST_SHARED_HOSTING'],
      ['a shared cloud host', 'x.azurewebsites.net', 'HOST_SHARED_HOSTING'],
      ['an IP literal', '203.0.113.9', 'HOST_IP_LITERAL'],
      ['localhost', 'localhost', 'HOST_SINGLE_LABEL'],
      ['a bare public suffix', 'edu.pl', 'HOST_PUBLIC_SUFFIX'],
      ['our own domain', 'ops.it.example.eu', 'HOST_OWN_DOMAIN'],
      ['an internal name', 'db.internal', 'HOST_RESERVED_NAME'],
    ])('%s is a 422 at the options: nothing is stored, nothing is consumed', async (_name, bad, code) => {
      const before = challengeCount();
      const res = await stepUp(
        'SUPER_ADMIN',
        'POST',
        '/api/v1/admin/wiki/allowlist',
        'WIKI_ALLOWLIST_UPSERT',
        upsert(bad),
      );
      expect([res.stage, res.status, res.body['detail']]).toEqual(['options', 422, code]);
      expect(challengeCount()).toBe(before);
    });

    it('a crawl target needs https seeds on ACTIVE allow-listed hosts and JS_CATALOG hosts cap depth at 2 and pages at 25 (422, nothing consumed); the controls are accepted', async () => {
      asMigrator(
        `INSERT INTO wiki.official_domain_allowlist (host, country_iso2, org_kind, allow_subdomains, default_fetch_mode, active)
           VALUES ('it-mc2b-live.pw.edu.pl', 'PL', 'UNIVERSITY', false, 'HTTP_FIRST', true),
                  ('it-mc2b-js.pw.edu.pl', 'PL', 'UNIVERSITY', false, 'JS_CATALOG', true),
                  ('it-mc2b-off.pw.edu.pl', 'PL', 'UNIVERSITY', false, 'HTTP_FIRST', false)`,
      );
      hosts.push('it-mc2b-live.pw.edu.pl', 'it-mc2b-js.pw.edu.pl', 'it-mc2b-off.pw.edu.pl');
      const key = `it:mc2b:${randomUUID().slice(0, 8)}`;
      targets.push(key);
      const target = (over: Record<string, unknown> = {}) => ({
        ...base('CRAWL_TARGET_UPSERT'),
        target_key: key,
        country_iso2: 'PL',
        layer_hint: 'UNIVERSITY',
        seed_urls: ['https://it-mc2b-live.pw.edu.pl/admissions'],
        max_depth: 2,
        max_pages: 25,
        active: true,
        ...over,
      });
      const refusals: ReadonlyArray<[string, Record<string, unknown>, string]> = [
        [
          'a host that is not on the list',
          { seed_urls: ['https://elsewhere.example.org/'] },
          'SEED_HOST_NOT_ALLOWLISTED',
        ],
        [
          'a host that was switched off',
          { seed_urls: ['https://it-mc2b-off.pw.edu.pl/'] },
          'SEED_HOST_NOT_ALLOWLISTED',
        ],
        ['plain http', { seed_urls: ['http://it-mc2b-live.pw.edu.pl/'] }, 'SEED_URL_SCHEME'],
        ['a non-default port', { seed_urls: ['https://it-mc2b-live.pw.edu.pl:8443/'] }, 'SEED_URL_PORT'],
        ['userinfo', { seed_urls: ['https://user:pw@it-mc2b-live.pw.edu.pl/'] }, 'SEED_URL_USERINFO'],
        ['a fragment', { seed_urls: ['https://it-mc2b-live.pw.edu.pl/a#b'] }, 'SEED_URL_FRAGMENT'],
        [
          'a JS_CATALOG host with depth 3',
          { seed_urls: ['https://it-mc2b-js.pw.edu.pl/'], max_depth: 3 },
          'JS_CATALOG_CEILING',
        ],
        [
          'a JS_CATALOG host with 26 pages',
          { seed_urls: ['https://it-mc2b-js.pw.edu.pl/'], max_pages: 26 },
          'JS_CATALOG_CEILING',
        ],
      ];
      for (const [name, over, code] of refusals) {
        const before = challengeCount();
        const res = await stepUp(
          'WIKI_EDITOR',
          'POST',
          '/api/v1/admin/wiki/crawl-targets',
          'WIKI_CRAWL_TARGET_UPSERT',
          target(over),
        );
        expect([name, res.stage, res.status, res.body['detail']]).toEqual([name, 'options', 422, code]);
        expect(challengeCount()).toBe(before);
      }
      const ok = await stepUp(
        'WIKI_EDITOR',
        'POST',
        '/api/v1/admin/wiki/crawl-targets',
        'WIKI_CRAWL_TARGET_UPSERT',
        target(),
      );
      expect(ok.status, JSON.stringify(ok.body)).toBe(202);
      const js = await stepUp(
        'WIKI_EDITOR',
        'POST',
        '/api/v1/admin/wiki/crawl-targets',
        'WIKI_CRAWL_TARGET_UPSERT',
        target({
          seed_urls: ['https://it-mc2b-js.pw.edu.pl/'],
          max_depth: 2,
          max_pages: 25,
          target_key: `${key}:js`,
        }),
      );
      expect(js.status, JSON.stringify(js.body)).toBe(202);
    });

    it('a crawl trigger for an unknown target is 404; WIKI_EDITOR may not trigger a crawl or a seasonal build (403); SUPER_ADMIN may', async () => {
      const unknown = await stepUp(
        'OPS_MANAGER',
        'POST',
        '/api/v1/admin/wiki/crawl-runs',
        'WIKI_CRAWL_TRIGGER',
        {
          ...base('CRAWL_RUN_TRIGGER'),
          target_key: 'it:mc2b:nobody',
          mode: 'CRAWL_ONLY',
        },
      );
      expect(unknown.status).toBe(404);
      for (const path of ['crawl-runs', 'seasonal-build'])
        expect(
          (
            await it$.request('POST', `/api/v1/admin/wiki/${path}`, {
              token: tokenOf('WIKI_EDITOR'),
              body: {},
            })
          ).status,
        ).toBe(403);
      const season = await stepUp(
        'SUPER_ADMIN',
        'POST',
        '/api/v1/admin/wiki/seasonal-build',
        'WIKI_SEASONAL_BUILD',
        {
          ...base('SEASONAL_BUILD_TRIGGER'),
          season: '2099-FALL',
          country_iso2: 'PL',
        },
      );
      expect(season.status, JSON.stringify(season.body)).toBe(202);
    });

    it('the same request id again with a fresh signature answers its stored status; another payload under that id is 409 and changes nothing', async () => {
      const id = randomUUID();
      requestIds.push(id);
      const p = { request_id: id, kind: 'SEASONAL_BUILD_TRIGGER', season: '2099-SPRING', reason };
      const path = '/api/v1/admin/wiki/seasonal-build';
      expect((await stepUp('OPS_MANAGER', 'POST', path, 'WIKI_SEASONAL_BUILD', p)).status).toBe(202);
      const again = await stepUp('OPS_MANAGER', 'POST', path, 'WIKI_SEASONAL_BUILD', p);
      expect([again.status, again.body['status']]).toEqual([202, 'QUEUED']);
      expect(auditCount('WIKI_SEASONAL_BUILD_REPLAY')).toBeGreaterThanOrEqual(1);
      const clash = await stepUp('OPS_MANAGER', 'POST', path, 'WIKI_SEASONAL_BUILD', {
        ...p,
        season: '2099-FALL',
      });
      expect([clash.status, clash.body['code']]).toEqual([409, 'DUPLICATE_REQUEST']);
      expect(q(`SELECT payload_json->>'season' FROM apps.wiki_curator_request WHERE id = '${id}'`)).toBe(
        '2099-SPRING',
      );
    });

    it('the three reads answer for the Wiki roles and refuse the others', async () => {
      for (const path of ['allowlist', 'crawl-targets', 'crawl-runs']) {
        for (const role of ['SUPER_ADMIN', 'OPS_MANAGER', 'WIKI_EDITOR'] as const)
          expect(
            (await it$.request('GET', `/api/v1/admin/wiki/${path}`, { token: tokenOf(role) })).status,
            `${role} ${path}`,
          ).toBe(200);
        for (const role of ['STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const)
          expect(
            (await it$.request('GET', `/api/v1/admin/wiki/${path}`, { token: tokenOf(role) })).status,
            `${role} ${path}`,
          ).toBe(403);
      }
      const list = await it$.request('GET', '/api/v1/admin/wiki/allowlist', {
        token: tokenOf('SUPER_ADMIN'),
      });
      expect(
        (list.body['hosts'] as Array<Record<string, unknown>>).some(
          (h) => h['host'] === 'it-mc2b-live.pw.edu.pl' && h['active'] === true,
        ),
      ).toBe(true);
    });
  });
});
