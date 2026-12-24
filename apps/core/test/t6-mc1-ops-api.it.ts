import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '@prometheus/db';
import { adminCleanupTx, adminSql } from '@prometheus/db/testing';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import type { RateLimitPort, WebAuthnRequestOptions } from '@prometheus/infra-ports';
import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import {
  ADMIN_ROUTES,
  KyselyProvisioningStore,
  PROVISIONING_IP_HMAC,
  PROVISIONING_ROLE,
  defaultCapabilitiesOf,
  mayCall,
  routeKeyOf,
  type AdminRouteDef,
  type AdminRouteId,
} from '../src/modules/admin/index.js';
import {
  ORIGIN,
  openOpsApiIt,
  sessionTokenOf,
  sha256,
  type OpsApiIt,
  type TestAdmin,
} from './support/ops-api-it.js';
import { asMigrator } from './support/step-up-it.js';

/**
 * [T6 M-C1][ENG-T6 section 6 item 1, G8][TC-19 F-15][guardrails: WebAuthn step-up, 5-tier RBAC (docs/08 via ENG-T6 G8), append-only zero-PII admin audit]
 * the ops-api over the REAL database as `ops_api_server`: the Route x 5-Role matrix generated from the canonical table, the action-bound step-up with
 * its negative tests, and the audit log.
 */
describe('[T6-M-C1] ops-api', () => {
  let it$: OpsApiIt;
  const admins = new Map<AdminRole, TestAdmin>();
  const applicant = randomUUID();
  const tag = randomUUID().slice(0, 8);

  beforeAll(async () => {
    it$ = await openOpsApiIt();
    for (const role of ADMIN_ROLES) admins.set(role, await it$.admin(role));
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${applicant}', 'mc1.${tag}@example.test', '${applicant.replaceAll('-', '')}${'c'.repeat(32)}', '${applicant.replaceAll('-', '')}${'d'.repeat(32)}')`,
    );
  });
  afterAll(async () => {
    adminSql(`DELETE FROM msg.conversation_thread WHERE applicant_id = '${applicant}'`);
    adminSql(`DELETE FROM identity.applicant WHERE id = '${applicant}'`);
    await it$?.close();
  });

  const admin = (role: AdminRole): TestAdmin => {
    const a = admins.get(role);
    if (a === undefined) throw new Error(role);
    return a;
  };
  const q = (text: string): string => adminSql(text);
  const auditCount = (adminId: string, action?: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.admin_audit_log WHERE admin_user_id = '${adminId}'${action === undefined ? '' : ` AND action = '${action}'`}`,
      ),
    );
  const takeoverPath = (id = applicant): string => `/api/v1/admin/applicants/${id}/human-takeover`;
  const payload = (active: boolean, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    applicant_id: applicant,
    active,
    reason_code: 'STUDENT_REQUEST',
    reason: 'student asked for a person',
    ...over,
  });
  const flag = (): string =>
    q(
      `SELECT coalesce((SELECT human_takeover_active::text FROM msg.conversation_thread WHERE applicant_id = '${applicant}'), 'none')`,
    );

  /** A step-up for `p`, answered by `auth`: the envelope the mutation route takes. */
  async function envelope(
    token: string,
    auth: SoftAuthenticator,
    p: Record<string, unknown>,
    action = 'HUMAN_TAKEOVER',
  ): Promise<{ payload: Record<string, unknown>; assertion: unknown }> {
    const { status, options } = await it$.stepUpOptions(token, action, p);
    if (options === undefined) throw new Error(`step-up options refused: ${status}`);
    return { payload: p, assertion: auth.assert(options, ORIGIN) };
  }

  /**
   * One probe per table row, keyed by id: how to call the row and which roles the handler itself lets through (`reaches`; the table's `roles`
   * decide the 403 before it). A row without a probe fails `every table route has a probe`: M-C2 cannot add a route without its matrix entry.
   */
  interface Probe {
    call(
      a: TestAdmin,
      token: string,
      path: string,
    ): Promise<{ status: number; body: Record<string, unknown> }>;
    /** Expected status for a role the TABLE allows. */
    ok(role: AdminRole): number;
  }
  const stepUpProbe = (method: AdminRouteDef['method']): Probe => ({
    call: (_a, token, path) => it$.request(method, path, { token, body: {} }),
    ok: () => 400,
  });
  const readProbe = (status: number): Probe => ({
    call: (_a, token, path) => it$.request('GET', path, { token }),
    ok: () => status,
  });
  /** A path with every parameter filled by a value of the right shape (an id, a layer, a capability, a flag key). */
  const fill = (path: string, params: Readonly<Record<string, string>> = {}): string =>
    path.replace(/:([A-Za-z]+)/g, (_m, name: string) => {
      const fixed = params[name];
      if (fixed !== undefined) return fixed;
      if (name === 'applicantId') return applicant;
      if (name === 'layer') return 'UNIVERSITY';
      if (name === 'capability') return 'INBOX_WORK';
      if (name === 'nodeKey') return 'pw-edu-pl';
      if (name === 'breakerId') return 'CB-01';
      return randomUUID();
    });
  /** The cases of the table: a `byParam` row once per mapped key and once for a key that is not mapped (the default action), every other row once. */
  const CASES: ReadonlyArray<{
    def: AdminRouteDef;
    label: string;
    params: Readonly<Record<string, string>>;
  }> = ADMIN_ROUTES.flatMap((def) => {
    const by = (def as AdminRouteDef).stepUp?.byParam;
    if (by === undefined) return [{ def, label: `${def.method} ${def.path}`, params: {} }];
    return [...Object.keys(by.map), 'cold_utm_chat_first'].map((key) => ({
      def,
      label: `${def.method} ${def.path} [${by.param}=${key}]`,
      params: { [by.param]: key },
    }));
  });
  const PROBES: Record<AdminRouteId, Probe> = {
    AUTH_LOGIN_OPTIONS: {
      call: () => it$.request('POST', '/api/v1/admin/auth/login/options'),
      ok: () => 200,
    },
    AUTH_LOGIN_VERIFY: {
      call: () =>
        it$.request('POST', '/api/v1/admin/auth/login/verify', { body: { assertion: { id: 'x' } } }),
      ok: () => 400,
    },
    AUTH_LOGOUT: {
      call: (_a, token) => it$.request('POST', '/api/v1/admin/auth/logout', { token }),
      ok: () => 204,
    },
    ME: { call: (_a, token) => it$.request('GET', '/api/v1/admin/me', { token }), ok: () => 200 },
    STEP_UP_OPTIONS: {
      call: (_a, token) =>
        it$.request('POST', '/api/v1/admin/step-up/options', {
          token,
          body: { action_type: 'HUMAN_TAKEOVER', payload: payload(true) },
        }),
      // the route is open to every role; the ACTION is not (nobody gets a signature for an action they could not run)
      ok: (role) => (defaultCapabilitiesOf(role).has('HUMAN_TAKEOVER') ? 200 : 403),
    },
    APPLICANT_HUMAN_TAKEOVER: {
      call: async (a, token) =>
        it$.request('POST', takeoverPath(), {
          token,
          // a role the table refuses never gets a step-up challenge (the options route says 403): the call carries a body the gate must not even read
          body: defaultCapabilitiesOf(a.role).has('HUMAN_TAKEOVER')
            ? await envelope(token, a.auth, payload(true))
            : {},
        }),
      ok: () => 200,
    },
    REFUND_REQUESTS_LIST: {
      call: (_a, token) => it$.request('GET', '/api/v1/admin/refund-requests', { token }),
      ok: () => 200,
    },
    REFUND_REQUEST_APPROVE: {
      call: async (a, token) => {
        const ghost = randomUUID();
        const p = { request_id: ghost, group_key: `ops:${ghost}`, amount_eur_cents: 100 };
        return it$.request('POST', `/api/v1/admin/refund-requests/${ghost}/approve`, {
          token,
          body: defaultCapabilitiesOf(a.role).has('REFUND_APPROVE')
            ? await envelope(token, a.auth, p, 'REFUND_APPROVE')
            : {},
        });
      },
      // an unknown request: the gate let the call through to the action, which answers 404 (the approval itself has its own IT)
      ok: () => 404,
    },
    EXPORT_RAW: {
      call: (_a, token) => it$.request('GET', '/api/v1/admin/observatory/export-raw', { token }),
      ok: () => 403,
    },
    // M-C2b: a step-up row is probed up to the body (a role the gate lets through reaches the strict envelope check and gets 400; the others 403 before the body is read);
    // the effect of each action has its own IT. A read answers 200 (a status of a ghost request answers 404: the gate let the call through).
    ROLE_PERMISSIONS_GET: readProbe(200),
    ROLE_PERMISSION_PUT: stepUpProbe('PUT'),
    ROLE_PERMISSIONS_RESET: stepUpProbe('POST'),
    FLAG_SET: stepUpProbe('PATCH'),
    BREAKER_CLEAR: stepUpProbe('POST'),
    WIKI_NODE_EDIT: stepUpProbe('POST'),
    WIKI_QUARANTINE_RELEASE: stepUpProbe('POST'),
    WIKI_QUARANTINE_SET: stepUpProbe('POST'),
    WIKI_SCHEMA_DECISION: stepUpProbe('POST'),
    UNIVERSITY_DISPLAY_NAMES_EDIT: stepUpProbe('PATCH'),
    WIKI_REQUEST_STATUS: readProbe(404),
    WIKI_ALLOWLIST_LIST: readProbe(200),
    WIKI_ALLOWLIST_UPSERT: stepUpProbe('POST'),
    WIKI_CRAWL_TARGETS_LIST: readProbe(200),
    WIKI_CRAWL_TARGET_UPSERT: stepUpProbe('POST'),
    WIKI_CRAWL_RUNS_LIST: readProbe(200),
    WIKI_CRAWL_TRIGGER: stepUpProbe('POST'),
    WIKI_SEASONAL_BUILD: stepUpProbe('POST'),
    // M-C3 P2: the economics reads (no PII, no audit row)
    BREAKERS_LIST: readProbe(200),
    TELEMETRY_AI: readProbe(200),
    PAYOUTS_LIST: readProbe(200),
    AUDIT_LOG_LIST: readProbe(200),
    // M-C3 P3: M1 (a claim of a ghost ticket is a 404 for every role the gate lets through; a resolve or a dismissal without its note code is a 400), the economics
    // mutations (a step-up row without its envelope) and the M4/M5 reads. The effect of each has its own IT (t6-mc3-p3-*).
    OVERVIEW: readProbe(200),
    DISCREPANCIES_LIST: readProbe(200),
    DISCREPANCY_CLAIM: {
      call: (_a, token, path) => it$.request('POST', path, { token, body: {} }),
      ok: () => 404,
    },
    DISCREPANCY_RESOLVE: stepUpProbe('POST'),
    DISCREPANCY_DISMISS: stepUpProbe('POST'),
    ORDER_REFUND: stepUpProbe('POST'),
    SIBLING_HOLD_RESOLVE: stepUpProbe('POST'),
    ORDER_PII_REDACT: stepUpProbe('POST'),
    PROMO_MINT: stepUpProbe('POST'),
    OPS_MAIL_RESEND: stepUpProbe('POST'),
    SETTLEMENT_RESOLVE: stepUpProbe('POST'),
    SETTLEMENT_RETRY_NOW: stepUpProbe('POST'),
    // ENG-T7 M-0.2b: the directory reads (the node of a ghost key is 404 for every role the gate lets through)
    APPLICANTS_LIST: readProbe(200),
    PROMOS_LIST: readProbe(200),
    ORDERS_LIST: readProbe(400),
    APPLICANTS_SEARCH: {
      call: (_a, token, path) => it$.request('POST', path, { token, body: { q: 'zzzz-no-such-name' } }),
      ok: () => 200,
    },
    SETTLEMENT_OBLIGATIONS_LIST: readProbe(200),
    FLAGS_LIST: readProbe(200),
    WIKI_NODES_LIST: readProbe(200),
    WIKI_NODE_GET: readProbe(404),
    WIKI_QUARANTINES_LIST: readProbe(200),
    WIKI_SCHEMA_PROPOSALS_LIST: readProbe(200),
    PORTALS_HEALTH: readProbe(200),
    // M-C3 P4: M3. The 360 of the fixture applicant is a 200 (masked) for S, O and SS; the document read without a grant is 403 BREAK_GLASS_REQUIRED for the two roles that may
    // ask; the rest are step-up rows or bodies the strict schema refuses (400). Their effects have their own ITs (t6-mc3-p4-*).
    APPLICANT_360: readProbe(200),
    APPLICANT_ORDERS: readProbe(200),
    APPLICANT_PII_REVEAL: stepUpProbe('POST'),
    DOCUMENT_BREAK_GLASS_OPEN: stepUpProbe('POST'),
    DOCUMENT_BREAK_GLASS_GET: readProbe(403),
    DOCUMENT_OVERRIDE: stepUpProbe('POST'),
    APPLICANT_PROFILE_CORRECTION: stepUpProbe('POST'),
    APPLICANT_MESSAGE: stepUpProbe('POST'),
    APPLICATION_RESOLVE_OPS_REVIEW: stepUpProbe('POST'),
    APPLICATION_UNLOCK_DISPUTE_SWAP: stepUpProbe('POST'),
    APPLICATION_MARK_SUBMITTED: stepUpProbe('POST'),
    CHECKLIST_ITEM_WAIVE: stepUpProbe('POST'),
    // M-C3 P4b: M7 and M8. The aggregates are 200 for every role the table lets in (each at its own disclosure); the stream is 200; a replay or an escalation of an event that does
    // not exist is 404; a loop resolution without its note code is 400 (strict body); the redaction is a step-up row. Their effects have their own ITs (t6-mc3-p4b-*).
    LG_OVERVIEW: readProbe(200),
    LG_STREAM: readProbe(200),
    LG_REPLAY: readProbe(404),
    LG_ESCALATE: {
      call: (_a, token, path) => it$.request('POST', path, { token, body: {} }),
      ok: () => 404,
    },
    LG_RESOLVE_LOOP: stepUpProbe('POST'),
    FEEDBACK_COMMENT_REDACT: stepUpProbe('POST'),
    OBS_OVERVIEW: readProbe(200),
    OBS_WATERFALL: readProbe(200),
    OBS_DUAL_BUYER: readProbe(200),
    OBS_KILLERS: readProbe(200),
    // T7 M-0.2: the experiments and the channel spend (a read is 200, a mutation with an empty body is the strict-schema 400), and the re-resolve. Their effects have their own ITs (t7-m02-*).
    OBS_EXPERIMENTS_LIST: readProbe(200),
    OBS_EXPERIMENT_CREATE: stepUpProbe('POST'),
    OBS_EXPERIMENT_PATCH: stepUpProbe('PATCH'),
    CHANNEL_SPEND_LIST: readProbe(200),
    CHANNEL_SPEND_SET: stepUpProbe('POST'),
    APPLICATION_RE_RESOLVE: stepUpProbe('POST'),
    // T7 M-P (ADR-S-T7-23): the price lists. A validate without a candidate is the strict-query 400; a withdraw of a set that does not exist is the database's STATE refusal (409);
    // a rejection is for a holder of PRICE_SET_APPROVE only (the definer re-checks the live role set: Finance reaches the handler and is 403); approve / cancel are step-up rows (400 without an envelope).
    PRICING_CATALOGS: readProbe(200),
    PRICING_HISTORY: readProbe(200),
    PRICING_VALIDATE: readProbe(400),
    PRICE_SET_PROPOSE: stepUpProbe('POST'),
    PRICE_SET_WITHDRAW: {
      call: (_a, token, path) => it$.request('POST', path, { token, body: {} }),
      ok: () => 409,
    },
    PRICE_SET_REJECT: {
      call: (_a, token, path) => it$.request('POST', path, { token, body: {} }),
      ok: (role) => (role === 'SUPER_ADMIN' ? 409 : 403),
    },
    PRICE_SET_APPROVE: stepUpProbe('POST'),
    PRICE_SET_CANCEL: stepUpProbe('POST'),
    // T8 P10 (ADR-S-T8-10): the price campaigns. A validate or a proposal without a body is the strict-schema 400; a withdraw of a campaign that does not exist is 404; the four decisions are step-up rows.
    CAMPAIGNS_LIST: readProbe(200),
    CAMPAIGN_VALIDATE: stepUpProbe('POST'),
    CAMPAIGN_PROPOSE: stepUpProbe('POST'),
    CAMPAIGN_WITHDRAW: {
      call: (_a, token, path) => it$.request('POST', path, { token, body: {} }),
      ok: () => 404,
    },
    CAMPAIGN_REJECT: stepUpProbe('POST'),
    CAMPAIGN_APPROVE: stepUpProbe('POST'),
    CAMPAIGN_CANCEL: stepUpProbe('POST'),
    CAMPAIGN_END: stepUpProbe('POST'),
  };

  describe('the canonical permission table', () => {
    it('every table route has a probe, and every probe names a table route', () => {
      expect(Object.keys(PROBES).sort()).toEqual(ADMIN_ROUTES.map((r) => r.id).sort());
    });

    it('the registered routes ARE the table (nothing extra, nothing missing) plus /healthz', () => {
      // Hono lists one entry per middleware of a route: the unique (method, path) pairs are the routes
      const registered = [
        ...new Set(
          it$.built.app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`),
        ),
      ].sort();
      expect(registered).toEqual([...ADMIN_ROUTES.map(routeKeyOf), 'GET /healthz'].sort());
      expect(it$.built.routes.map((r) => r.key).sort()).toEqual(ADMIN_ROUTES.map(routeKeyOf).sort());
    });

    describe.each(CASES)('$label', ({ def, params }) => {
      const probe = PROBES[def.id as AdminRouteId];

      if (def.access !== 'PUBLIC') {
        it('no token, a malformed token, a token of the student audience and a token of another key are all 401 UNAUTHENTICATED', async () => {
          const forged = await it$.foreignTokens.issue(admin('SUPER_ADMIN').id, 'jti-forged', 600);
          for (const token of [undefined, 'not-a-token-not-a-token-not-a-token', forged]) {
            const res = await it$.request(def.method, fill(def.path, params), {
              ...(token === undefined ? {} : { token }),
              ...(def.method === 'GET' ? {} : { body: {} }),
            });
            expect(res.status, `${def.id} with ${String(token).slice(0, 12)}`).toBe(401);
            expect(res.body['code']).toBe('UNAUTHENTICATED');
          }
        });
      }

      describe.each(ADMIN_ROLES)('as %s', (role) => {
        const allowed = mayCall(def, { capabilities: defaultCapabilitiesOf(role) }, params);
        it(
          allowed ? `reaches the handler (${probe.ok(role)})` : 'is 403 FORBIDDEN with no effect',
          async () => {
            const a = admin(role);
            const token = def.access !== 'PUBLIC' ? await it$.login(a) : '';
            const auditBefore = auditCount(a.id);
            const flagBefore = flag();
            const res = await probe.call(a, token, fill(def.path, params));
            if (allowed) {
              expect(res.status, JSON.stringify(res.body)).toBe(probe.ok(role));
            } else {
              expect(res.status, JSON.stringify(res.body)).toBe(403);
              // a DENY_ALL row refuses with its own code, every other refusal is FORBIDDEN
              expect(res.body['code']).toBe(def.denyCode ?? 'FORBIDDEN');
              // a refused role changed nothing: no takeover, no audit row (the login row of this very test is the only one)
              expect(flag()).toBe(flagBefore);
              expect(auditCount(a.id)).toBe(auditBefore);
            }
            // restore the shared flag for the next cell
            if (def.id === 'APPLICANT_HUMAN_TAKEOVER' && allowed) {
              const t = await it$.login(a);
              await it$.request('POST', takeoverPath(), {
                token: t,
                body: await envelope(t, a.auth, payload(false)),
              });
            }
          },
        );
      });
    });

    it('every audited mutation of the table that ran above left exactly one audit row per call', () => {
      // 5 roles log in per route; the takeover rows: 3 allowed roles x (on + off)
      const takeovers = Number(
        q(
          `SELECT count(*) FROM ops.admin_audit_log WHERE action IN ('HUMAN_TAKEOVER_STARTED','HUMAN_TAKEOVER_ENDED') AND target_id = '${applicant}'`,
        ),
      );
      expect(takeovers).toBe(6);
    });
  });

  describe('login (usernameless WebAuthn, UV required)', () => {
    it('a login opens an aud=ops session; the audit log says who, with a keyed IP hash and no address', async () => {
      const a = await it$.admin('OPS_MANAGER');
      const token = await it$.login(a);
      const me = await it$.request('GET', '/api/v1/admin/me', { token });
      expect(me.body).toEqual({
        admin_id: a.id,
        role: 'OPS_MANAGER',
        amr: ['webauthn'],
        capabilities: [...defaultCapabilitiesOf('OPS_MANAGER')].sort(),
      });
      const row = q(
        `SELECT admin_role || '|' || action || '|' || ip_hmac FROM ops.admin_audit_log WHERE admin_user_id = '${a.id}' AND action = 'ADMIN_LOGIN'`,
      );
      expect(row).toMatch(/^OPS_MANAGER\|ADMIN_LOGIN\|[0-9a-f]{64}$/);
      expect(row).not.toContain('203.0.113');
      expect(q(`SELECT last_login_at IS NOT NULL FROM ops.admin_user WHERE id = '${a.id}'`)).toBe('t');
    });

    it('the signature counter moves forward through the migrator-owned function, and ONLY through it', async () => {
      const a = await it$.admin('WIKI_EDITOR');
      const credential = a.auth.credentialId.toString('hex');
      const before = Number(
        q(`SELECT sign_count FROM ops.admin_credential_counter WHERE credential_id = '\\x${credential}'`),
      );
      await it$.login(a);
      expect(
        Number(
          q(`SELECT sign_count FROM ops.admin_credential_counter WHERE credential_id = '\\x${credential}'`),
        ),
      ).toBe(before + 1);
      // the ops-api login cannot write a credential or its counter, and cannot call the migrator RPCs
      for (const statement of [
        sql`UPDATE ops.admin_credential_counter SET sign_count = 0`,
        sql`INSERT INTO ops.admin_credential (id, admin_user_id, credential_id, public_key_cose) VALUES (gen_random_uuid(), gen_random_uuid(), '\\x00', '\\x00')`,
        sql`SELECT ops.enroll_admin_credential(gen_random_uuid(), gen_random_uuid(), '\\x00', '\\x00', NULL, NULL, 0)`,
        sql`SELECT ops.revoke_admin_credential('\\x00')`,
      ]) {
        const error = await statement.execute(it$.db).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(pgErrorCode(error)).toBe('42501');
      }
    });

    it('a login challenge is single use; an unknown key, a key without user verification and a revoked key are the same 401', async () => {
      const a = await it$.admin('STUDENT_SUPPORT');
      const options = (await it$.request('POST', '/api/v1/admin/auth/login/options'))
        .body as unknown as WebAuthnRequestOptions;
      const assertion = a.auth.assert(options, ORIGIN);
      expect(
        (await it$.request('POST', '/api/v1/admin/auth/login/verify', { body: { assertion } })).status,
      ).toBe(200);
      const replay = await it$.request('POST', '/api/v1/admin/auth/login/verify', { body: { assertion } });
      expect(replay.status).toBe(401);
      expect(replay.body['code']).toBe('UNAUTHENTICATED');

      const stranger = new SoftAuthenticator();
      const optionsB = (await it$.request('POST', '/api/v1/admin/auth/login/options'))
        .body as unknown as WebAuthnRequestOptions;
      expect(
        (
          await it$.request('POST', '/api/v1/admin/auth/login/verify', {
            body: { assertion: stranger.assert(optionsB, ORIGIN) },
          })
        ).status,
      ).toBe(401);

      const noUv = await it$.admin('STUDENT_SUPPORT');
      noUv.auth.userVerified = false;
      const optionsC = (await it$.request('POST', '/api/v1/admin/auth/login/options'))
        .body as unknown as WebAuthnRequestOptions;
      expect(
        (
          await it$.request('POST', '/api/v1/admin/auth/login/verify', {
            body: { assertion: noUv.auth.assert(optionsC, ORIGIN) },
          })
        ).status,
      ).toBe(401);

      const revoked = await it$.admin('OPS_MANAGER');
      await it$.login(revoked);
      await it$.enrollment.revokeCredential(revoked.auth.credentialIdB64u, 'it revoke');
      const optionsD = (await it$.request('POST', '/api/v1/admin/auth/login/options'))
        .body as unknown as WebAuthnRequestOptions;
      expect(
        (
          await it$.request('POST', '/api/v1/admin/auth/login/verify', {
            body: { assertion: revoked.auth.assert(optionsD, ORIGIN) },
          })
        ).status,
      ).toBe(401);
    });

    it('logout revokes the session at once; suspending the admin and revoking a credential end live sessions too', async () => {
      const a = await it$.admin('OPS_MANAGER');
      const token = await it$.login(a);
      expect((await it$.request('POST', '/api/v1/admin/auth/logout', { token })).status).toBe(204);
      expect((await it$.request('GET', '/api/v1/admin/me', { token })).status).toBe(401);
      expect(auditCount(a.id, 'ADMIN_LOGOUT')).toBe(1);

      const b = await it$.admin('STUDENT_SUPPORT');
      const tokenB = await it$.login(b);
      await it$.enrollment.suspend(b.email, 'it suspend');
      expect((await it$.request('GET', '/api/v1/admin/me', { token: tokenB })).status).toBe(401);
    });

    it('the session is the __Host-ops_session cookie only: attributes, no token in the body, no Bearer transport [ADR-S-T7-08]', async () => {
      const a = await it$.admin('STUDENT_SUPPORT');
      const options = (await it$.request('POST', '/api/v1/admin/auth/login/options'))
        .body as unknown as WebAuthnRequestOptions;
      const verify = await it$.request('POST', '/api/v1/admin/auth/login/verify', {
        body: { assertion: a.auth.assert(options, ORIGIN) },
      });
      expect(verify.status).toBe(200);
      expect(Object.keys(verify.body).sort()).toEqual(['expires_at', 'role']);
      const line = verify.headers.getSetCookie().find((c) => c.startsWith('__Host-ops_session=')) ?? '';
      for (const attribute of [/HttpOnly/i, /Secure/i, /SameSite=Strict/i, /Path=\/(;|$)/i])
        expect(line).toMatch(attribute);
      expect(line).not.toMatch(/Domain=/i);
      const token = sessionTokenOf(verify.headers);
      expect((await it$.request('GET', '/api/v1/admin/me', { token })).status).toBe(200);
      // failing control: the very same token as a Bearer header is nobody
      const bearer = await it$.request('GET', '/api/v1/admin/me', { bearer: token });
      expect(bearer.status).toBe(401);
      // and the un-prefixed name is not read either
      const res = await it$.built.fetch(
        new Request('http://ops.test/api/v1/admin/me', { headers: { cookie: `ops_session=${token}` } }),
      );
      expect(res.status).toBe(401);
      expect(
        (await it$.request('POST', '/api/v1/admin/auth/logout', { token })).headers.getSetCookie()[0],
      ).toMatch(/^__Host-ops_session=;/);
    });

    it('every non-GET needs the exact ops origin: a foreign, a lookalike, a null and a missing Origin are 403 and change nothing [ADR-S-T7-08]', async () => {
      const a = await it$.admin('OPS_MANAGER');
      const token = await it$.login(a);
      for (const origin of [
        'https://evil.example',
        `${ORIGIN}.evil.example`,
        `${ORIGIN}/`,
        ORIGIN.replace('https:', 'http:'),
        'null',
        null,
      ]) {
        const r = await it$.request('POST', '/api/v1/admin/auth/logout', { token, origin });
        expect(r.status, `origin ${String(origin)}`).toBe(403);
        expect(r.body['detail']).toBe('ORIGIN_NOT_ALLOWED');
      }
      const login = await it$.request('POST', '/api/v1/admin/auth/login/options', {
        origin: 'https://evil.example',
      });
      expect(login.status).toBe(403);
      // the session is still alive: a refused origin revoked nothing, and a GET needs no Origin
      expect((await it$.request('GET', '/api/v1/admin/me', { token })).status).toBe(200);
      expect(auditCount(a.id, 'ADMIN_LOGOUT')).toBe(0);
    });

    it('a session idle for 30 minutes is over; 29 minutes later it is alive and the idle clock slides [ADR-S-T7-08]', async () => {
      const a = await it$.admin('FINANCE_ANALYST');
      const token = await it$.login(a);
      const backdate = (seconds: number): void =>
        void q(
          `UPDATE ops.admin_session SET last_seen_at = now() - make_interval(secs => ${seconds}) WHERE admin_user_id = '${a.id}'`,
        );
      backdate(29 * 60);
      expect((await it$.request('GET', '/api/v1/admin/me', { token })).status).toBe(200);
      // the use above slid the clock forward
      expect(
        Number(
          q(
            `SELECT extract(epoch FROM now() - last_seen_at) FROM ops.admin_session WHERE admin_user_id = '${a.id}'`,
          ),
        ),
      ).toBeLessThan(60);
      backdate(30 * 60 + 1);
      const idle = await it$.request('GET', '/api/v1/admin/me', { token });
      expect(idle.status).toBe(401);
      // the 8 h session row itself is untouched: it is the idle rule that ended it
      expect(q(`SELECT revoked_at IS NULL FROM ops.admin_session WHERE admin_user_id = '${a.id}'`)).toBe('t');
    });

    it('login rate limit: the 11th ceremony of one address in a minute is 429', async () => {
      let n = 0;
      const limited: RateLimitPort = {
        hit: () =>
          Promise.resolve(
            ++n > 10 ? { allowed: false, retryAfterSeconds: 30 } : { allowed: true, retryAfterSeconds: 0 },
          ),
        peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
        startCooldown: () => Promise.resolve(true),
        cooldownActive: () => Promise.resolve(false),
        endCooldown: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const other = await openOpsApiIt({ rateLimit: limited });
      try {
        for (let i = 0; i < 10; i += 1)
          expect((await other.request('POST', '/api/v1/admin/auth/login/options')).status).toBe(200);
        const res = await other.request('POST', '/api/v1/admin/auth/login/options');
        expect(res.status).toBe(429);
        expect(res.headers.get('retry-after')).toBe('30');
      } finally {
        await other.close();
      }
    });
  });

  describe('the action-bound step-up (<= 120 s, single use, sha256(canonical_json(payload)))', () => {
    let a: TestAdmin;
    let token: string;
    beforeAll(async () => {
      a = await it$.admin('STUDENT_SUPPORT');
      token = await it$.login(a);
    });
    const put = (body: unknown, who = token, id = applicant) =>
      it$.request('POST', takeoverPath(id), { token: who, body });
    const challengeShaOf = (assertion: { response: { clientDataJSON: string } }): string => {
      const c = (
        JSON.parse(Buffer.from(assertion.response.clientDataJSON, 'base64url').toString()) as {
          challenge: string;
        }
      ).challenge;
      return sha256(Buffer.from(c, 'base64url'));
    };

    it('happy path: the flag flips, ONE audit row carries the challenge hash, the key order of the payload is irrelevant, the challenge is consumed', async () => {
      const p = payload(true);
      const env = await envelope(token, a.auth, p);
      const reordered = {
        payload: Object.fromEntries(Object.entries(p).reverse()),
        assertion: env.assertion,
      };
      const before = auditCount(a.id, 'HUMAN_TAKEOVER_STARTED');
      const res = await put(reordered);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ active: true, changed: true });
      expect(flag()).toBe('true');
      expect(auditCount(a.id, 'HUMAN_TAKEOVER_STARTED')).toBe(before + 1);
      const sha = challengeShaOf(env.assertion as { response: { clientDataJSON: string } });
      expect(
        q(
          `SELECT step_up_challenge_sha256 FROM ops.admin_audit_log WHERE admin_user_id = '${a.id}' AND action = 'HUMAN_TAKEOVER_STARTED' ORDER BY id DESC LIMIT 1`,
        ),
      ).toBe(sha);
      expect(
        q(
          `SELECT consumed_at IS NOT NULL FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`,
        ),
      ).toBe('t');
      expect(
        q(
          `SELECT takeover_admin_id = '${a.id}' FROM msg.conversation_thread WHERE applicant_id = '${applicant}'`,
        ),
      ).toBe('t');
      // idempotent: the state it already has is a change of nothing, still audited
      const again = await put(await envelope(token, a.auth, p));
      expect(again.body).toEqual({ active: true, changed: false });
      const off = await put(await envelope(token, a.auth, payload(false)));
      expect(off.body).toEqual({ active: false, changed: true });
      expect(flag()).toBe('false');
    });

    it('[R5-M1] the first takeover creates the thread of a student who never wrote, a staff message then goes out, and the takeover is handed back; an unknown applicant is 404 and spends nothing', async () => {
      const student = randomUUID();
      adminSql(
        `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
           VALUES ('${student}', 'mc1.${student.slice(0, 8)}@example.test', '${student.replaceAll('-', '')}${'1'.repeat(32)}', '${student.replaceAll('-', '')}${'2'.repeat(32)}')`,
      );
      const threads = (id: string): string =>
        q(
          `SELECT coalesce(string_agg(human_takeover_active::text || '|' || coalesce(takeover_admin_id::text, '-') || '|' || coalesce(takeover_reason_code, '-'), ','), 'none') FROM msg.conversation_thread WHERE applicant_id = '${id}'`,
        );
      try {
        expect(threads(student)).toBe('none');
        const reason = 'asked for a "person": tələbə, студент';
        const on = await put(
          await envelope(token, a.auth, payload(true, { applicant_id: student, reason })),
          token,
          student,
        );
        expect([on.status, on.body], JSON.stringify(on.body)).toEqual([200, { active: true, changed: true }]);
        expect(threads(student)).toBe(`true|${a.id}|STUDENT_REQUEST`);
        const sent = await it$.request('POST', `/api/v1/admin/applicants/${student}/messages`, {
          token,
          body: { client_message_id: randomUUID(), content: 'Hello, a person here.' },
        });
        expect(sent.status, JSON.stringify(sent.body)).toBe(201);
        expect(
          q(
            `SELECT last_message_at IS NOT NULL FROM msg.conversation_thread WHERE applicant_id = '${student}'`,
          ),
        ).toBe('t');
        const off = await put(
          await envelope(token, a.auth, payload(false, { applicant_id: student })),
          token,
          student,
        );
        expect(off.body).toEqual({ active: false, changed: true });
        expect(threads(student)).toBe('false|-|-');
      } finally {
        adminCleanupTx([
          `DELETE FROM msg.conversation_message WHERE applicant_id = '${student}'`,
          `DELETE FROM msg.conversation_thread WHERE applicant_id = '${student}'`,
          `DELETE FROM identity.applicant WHERE id = '${student}'`,
        ]);
      }

      const ghost = randomUUID();
      const env = await envelope(token, a.auth, payload(true, { applicant_id: ghost }));
      expect((await put(env, token, ghost)).status).toBe(404);
      expect(threads(ghost)).toBe('none');
      const sha = challengeShaOf(env.assertion as { response: { clientDataJSON: string } });
      expect(
        q(`SELECT consumed_at IS NULL FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`),
      ).toBe('t');
    });

    it('[replay] the same envelope a second time is STEP_UP_REQUIRED and changes nothing', async () => {
      const env = await envelope(token, a.auth, payload(true));
      expect((await put(env)).status).toBe(200);
      const replay = await put(env);
      expect(replay.status).toBe(403);
      expect(replay.body['code']).toBe('STEP_UP_REQUIRED');
      await put(await envelope(token, a.auth, payload(false)));
    });

    it('[wrong payload hash] a signature over one payload does not authorise another (one byte of the reason changes the hash)', async () => {
      const signed = await envelope(token, a.auth, payload(true));
      const tampered = { ...signed, payload: payload(true, { reason: 'student asked for a person!' }) };
      const res = await put(tampered);
      expect(res.status).toBe(403);
      expect(res.body['code']).toBe('STEP_UP_REQUIRED');
      expect(flag()).toBe('false');
    });

    it('[wrong target] a payload naming another applicant than the path is a 400 and consumes nothing', async () => {
      const other = randomUUID();
      const env = await envelope(token, a.auth, payload(true, { applicant_id: other }));
      const res = await put(env);
      expect(res.status).toBe(400);
      // the same assertion still works for ITS target (nothing was burnt)
      const ok = await it$.request('POST', takeoverPath(other), { token, body: env });
      expect(ok.status).toBe(404);
    });

    it('[expired] a challenge older than 120 s is refused (the database clock decides)', async () => {
      const env = await envelope(token, a.auth, payload(true));
      // the write-once guard of 0021 refuses every UPDATE of a challenge but its consumption, for every role: the fixture ages the row with the replica role (cleanup transaction only)
      adminCleanupTx([
        `UPDATE ops.admin_webauthn_challenge SET expires_at = now() - interval '1 second' WHERE challenge_sha256 = '${challengeShaOf(env.assertion as { response: { clientDataJSON: string } })}'`,
      ]);
      const res = await put(env);
      expect(res.status).toBe(403);
      expect(res.body['code']).toBe('STEP_UP_REQUIRED');
      expect(flag()).toBe('false');
    });

    it('[the table CHECK] a step-up challenge cannot be stored for more than 120 s, a login challenge for more than 300 s', () => {
      for (const [purpose, extra, ttl] of [
        ['STEP_UP', "'HUMAN_TAKEOVER', repeat('a', 64)", 121],
        ['LOGIN', 'NULL, NULL', 301],
      ] as const) {
        const error = (() => {
          try {
            adminSql(
              `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
               VALUES (repeat('${ttl % 10}', 64), ${purpose === 'STEP_UP' ? `'${a.id}'` : 'NULL'}, '${purpose}', ${extra.split(', ')[0]}, ${extra.split(', ').slice(1).join(', ') || 'NULL'}, now() + interval '${ttl} seconds')`,
            );
            return undefined;
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        })();
        expect(error, purpose).toMatch(/chk_challenge/);
      }
    });

    it('[counter rollback] a key whose counter did not advance (a clone) is refused and the stored counter does not move', async () => {
      const clone = await it$.admin('STUDENT_SUPPORT');
      const t = await it$.login(clone);
      const counter = () =>
        Number(
          q(
            `SELECT sign_count FROM ops.admin_credential_counter WHERE credential_id = '\\x${clone.auth.credentialId.toString('hex')}'`,
          ),
        );
      const stored = counter();
      clone.auth.setSignCount(0);
      const env = await envelope(t, clone.auth, payload(true));
      const res = await it$.request('POST', takeoverPath(), { token: t, body: env });
      expect(res.status).toBe(403);
      expect(res.body['code']).toBe('STEP_UP_REQUIRED');
      expect(counter()).toBe(stored);
    });

    it('[revoked credential] a revoked key signs nothing, even with a live session', async () => {
      const r = await it$.admin('STUDENT_SUPPORT');
      const t = await it$.login(r);
      const env = await envelope(t, r.auth, payload(true));
      await it$.enrollment.revokeCredential(r.auth.credentialIdB64u, 'it revoke');
      const res = await it$.request('POST', takeoverPath(), { token: t, body: env });
      // revoking a credential also ends the admin's sessions (the migrator RPC): the call is not even authenticated
      expect([401, 403]).toContain(res.status);
      expect(flag()).toBe('false');
    });

    it("[another admin's challenge] a challenge minted for one admin cannot be spent by another, even with that admin's own valid key", async () => {
      const other = await it$.admin('OPS_MANAGER');
      const otherToken = await it$.login(other);
      const mine = await it$.stepUpOptions(token, 'HUMAN_TAKEOVER', payload(true));
      const assertion = other.auth.assert(mine.options as WebAuthnRequestOptions, ORIGIN);
      const res = await it$.request('POST', takeoverPath(), {
        token: otherToken,
        body: { payload: payload(true), assertion },
      });
      expect(res.status).toBe(403);
      expect(res.body['code']).toBe('STEP_UP_REQUIRED');
    });

    it('[no user verification] a key that proves presence only does not step up', async () => {
      const lazy = await it$.admin('STUDENT_SUPPORT');
      const t = await it$.login(lazy);
      lazy.auth.userVerified = false;
      const res = await it$.request('POST', takeoverPath(), {
        token: t,
        body: await envelope(t, lazy.auth, payload(true)),
      });
      expect(res.status).toBe(403);
    });

    it('[a login assertion is not a step-up] a login-purpose challenge cannot authorise a mutation', async () => {
      const options = (await it$.request('POST', '/api/v1/admin/auth/login/options'))
        .body as unknown as WebAuthnRequestOptions;
      const res = await it$.request('POST', takeoverPath(), {
        token,
        body: { payload: payload(true), assertion: a.auth.assert(options, ORIGIN) },
      });
      expect(res.status).toBe(403);
      expect(res.body['code']).toBe('STEP_UP_REQUIRED');
    });

    it('[a failed action does not burn the step-up] an unknown applicant is a 404, the counter and the challenge are untouched, the same assertion then works for a real one', async () => {
      const ghost = randomUUID();
      const env = await envelope(token, a.auth, payload(true, { applicant_id: ghost }));
      const counter = () =>
        Number(
          q(
            `SELECT sign_count FROM ops.admin_credential_counter WHERE credential_id = '\\x${a.auth.credentialId.toString('hex')}'`,
          ),
        );
      const before = counter();
      const missing = await it$.request('POST', takeoverPath(ghost), { token, body: env });
      expect(missing.status).toBe(404);
      expect(counter()).toBe(before);
      expect(
        q(
          `SELECT consumed_at IS NULL FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${challengeShaOf(env.assertion as { response: { clientDataJSON: string } })}'`,
        ),
      ).toBe('t');
      expect(auditCount(a.id, 'HUMAN_TAKEOVER_STARTED')).toBeGreaterThanOrEqual(0);
    });

    it('a mutation without an envelope is 400, a payload that is not the action input is 400, an unknown action type has no options', async () => {
      expect((await put({})).status).toBe(400);
      // [A-3] the payload is validated against the catalogue BEFORE a challenge is stored: nobody gets a signature for what the action would refuse
      const refusedOptions = await it$.stepUpOptions(
        token,
        'HUMAN_TAKEOVER',
        payload(true, { reason_code: 'NOT_A_CODE' }),
      );
      expect(refusedOptions.status).toBe(422);
      expect((await it$.stepUpOptions(token, 'HUMAN_TAKEOVER', { ...payload(true), extra: 1 })).status).toBe(
        422,
      );
      // and again at the route, for a signature made over a valid payload but a body that is not one
      const good = await envelope(token, a.auth, payload(true));
      const bad = await put({
        payload: payload(true, { reason_code: 'NOT_A_CODE' }),
        assertion: good.assertion,
      });
      expect(bad.status).toBe(400);
      expect((await it$.stepUpOptions(token, 'NO_SUCH_ACTION', {})).status).toBe(422);
      expect((await it$.stepUpOptions(token, 'lower_case', {})).status).toBe(400);
    });
  });

  describe('the audit log is append-only and holds no personal data', () => {
    it('the reason is scrubbed before it is stored; before/after are flat enums; the ops-api login cannot rewrite or truncate the log', async () => {
      const a = await it$.admin('STUDENT_SUPPORT');
      const t = await it$.login(a);
      const reason =
        'student john.doe@example.com paid with 4111 1111 1111 1111 and IBAN AZ21NABZ00000000137010001944';
      const env = await envelope(t, a.auth, payload(true, { reason }));
      expect((await it$.request('POST', takeoverPath(), { token: t, body: env })).status).toBe(200);
      const row = q(
        `SELECT reason || '|' || coalesce(before_json::text, '') || '|' || coalesce(after_json::text, '') FROM ops.admin_audit_log WHERE admin_user_id = '${a.id}' AND action = 'HUMAN_TAKEOVER_STARTED'`,
      );
      expect(row).not.toMatch(/john|example\.com|4111|AZ21|NABZ|\d{9}/);
      expect(row).toContain('[EMAIL]');
      expect(
        JSON.parse(
          q(
            `SELECT after_json FROM ops.admin_audit_log WHERE admin_user_id = '${a.id}' AND action = 'HUMAN_TAKEOVER_STARTED'`,
          ),
        ),
      ).toEqual({
        human_takeover_active: true,
        reason_code: 'STUDENT_REQUEST',
      });
      for (const statement of [
        sql`UPDATE ops.admin_audit_log SET reason = 'edited'`,
        sql`DELETE FROM ops.admin_audit_log`,
        sql`TRUNCATE ops.admin_audit_log`,
      ]) {
        const error = await statement.execute(it$.db).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(pgErrorCode(error), String(statement.toOperationNode().kind)).toBe('42501');
      }
      await it$.request('POST', takeoverPath(), {
        token: t,
        body: await envelope(t, a.auth, payload(false)),
      });
    });
  });

  describe('[M-C2a][reviewer M-3] security events, the mutation throttle, the challenge purge and the provisioning audit', () => {
    it('[M-3] a refused login and a refused step-up each leave ONE zero-PII event with a reason from the closed set; the caller still sees the same 401 / 403', async () => {
      const probe = await openOpsApiIt();
      try {
        const a = await probe.admin('STUDENT_SUPPORT');
        // a login with an assertion nobody asked for: the challenge is unknown
        const stranger = new SoftAuthenticator();
        const options = (await probe.request('POST', '/api/v1/admin/auth/login/options'))
          .body as unknown as WebAuthnRequestOptions;
        const refused = await probe.request('POST', '/api/v1/admin/auth/login/verify', {
          body: { assertion: stranger.assert(options, ORIGIN) },
        });
        expect(refused.status).toBe(401);
        expect(probe.events).toEqual([{ kind: 'LOGIN_REFUSED', reason: 'CREDENTIAL_UNKNOWN' }]);
        // a replayed step-up
        const token = await probe.login(a);
        const sent = await probe.stepUpOptions(token, 'HUMAN_TAKEOVER', payload(true));
        const body = {
          payload: payload(true),
          assertion: a.auth.assert(sent.options as WebAuthnRequestOptions, ORIGIN),
        };
        expect((await probe.request('POST', takeoverPath(), { token, body })).status).toBe(200);
        const replay = await probe.request('POST', takeoverPath(), { token, body });
        expect(replay.status).toBe(403);
        expect(probe.events.at(-1)).toEqual({
          kind: 'STEP_UP_REFUSED',
          reason: 'CHALLENGE_UNKNOWN_OR_SPENT',
          action: 'HUMAN_TAKEOVER',
        });
        // zero PII: a kind, a reason, an action code; no address, credential, token or payload anywhere
        const dump = JSON.stringify(probe.events);
        expect(dump).not.toMatch(/203\.0\.113|bearer|reason_code|student|@|[0-9a-f]{32}/i);
        await probe.request('POST', takeoverPath(), {
          token,
          body: await (async () => {
            const o = await probe.stepUpOptions(token, 'HUMAN_TAKEOVER', payload(false));
            return {
              payload: payload(false),
              assertion: a.auth.assert(o.options as WebAuthnRequestOptions, ORIGIN),
            };
          })(),
        });
      } finally {
        await probe.close();
      }
    });

    it('[M-3] a mutation throttle per admin: past the limit the call is 429 with Retry-After, nothing runs, nothing is audited, and one MUTATION_THROTTLED event is recorded', async () => {
      const limited: RateLimitPort = {
        hit: (key: string) =>
          Promise.resolve(
            key.startsWith('ops:mutation:')
              ? { allowed: false, retryAfterSeconds: 17 }
              : { allowed: true, retryAfterSeconds: 0 },
          ),
        peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
        startCooldown: () => Promise.resolve(true),
        cooldownActive: () => Promise.resolve(false),
        endCooldown: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const probe = await openOpsApiIt({ rateLimit: limited });
      try {
        const a = await probe.admin('STUDENT_SUPPORT');
        const token = await probe.login(a);
        const flagBefore = flag();
        const sent = await probe.stepUpOptions(token, 'HUMAN_TAKEOVER', payload(true));
        const res = await probe.request('POST', takeoverPath(), {
          token,
          body: {
            payload: payload(true),
            assertion: a.auth.assert(sent.options as WebAuthnRequestOptions, ORIGIN),
          },
        });
        expect(res.status).toBe(429);
        expect(res.headers.get('retry-after')).toBe('17');
        expect(flag()).toBe(flagBefore);
        expect(auditCount(a.id, 'HUMAN_TAKEOVER_STARTED')).toBe(0);
        expect(probe.events).toEqual([{ kind: 'MUTATION_THROTTLED' }]);
        // CONTROL: a read is not throttled by the mutation limit
        expect((await probe.request('GET', '/api/v1/admin/me', { token })).status).toBe(200);
      } finally {
        await probe.close();
      }
    });

    it('[A-1] the challenge purge keeps a CONSUMED step-up for 30 days (the curator re-verifies it inside its 24 h inbox window) and drops an unconsumed one an hour after it expired', async () => {
      const a = await it$.admin('OPS_MANAGER');
      const row = (tag: string, consumed: string, expires: string): string => {
        const sha = sha256(Buffer.from(`purge-${tag}-${randomUUID()}`));
        // a pre-consumed row can only be inserted as the migrator since 0021 (the ops-api login cannot mint one)
        asMigrator(
          `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
           VALUES ('${sha}', '${a.id}', 'STEP_UP', 'HUMAN_TAKEOVER', repeat('b', 64), ${expires}, ${consumed})`,
        );
        return sha;
      };
      const stale = (sha: string): string =>
        q(`SELECT count(*) FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`);
      // consumed 2 h ago (expired 2 h ago too): the OLD predicate deleted it; it must survive
      const consumedRecent = row(
        'consumed-2h',
        "now() - interval '2 hours'",
        "now() - interval '2 hours' + interval '1 second'",
      );
      const consumedOld = row(
        'consumed-31d',
        "now() - interval '31 days'",
        "now() - interval '31 days' + interval '1 second'",
      );
      const unconsumedStale = row('unconsumed-2h', 'NULL', "now() - interval '2 hours'");
      const unconsumedFresh = row('unconsumed-5m', 'NULL', "now() - interval '5 minutes'");
      await it$.store.purgeStaleChallenges();
      expect(stale(consumedRecent)).toBe('1');
      expect(stale(unconsumedFresh)).toBe('1');
      expect(stale(unconsumedStale)).toBe('0');
      expect(stale(consumedOld)).toBe('0');
      // the purge no longer rides on an anonymous request: a login/options call deletes nothing
      const expired = row('unconsumed-3h', 'NULL', "now() - interval '3 hours'");
      expect((await it$.request('POST', '/api/v1/admin/auth/login/options')).status).toBe(200);
      expect(stale(expired)).toBe('1');
      adminSql(
        `DELETE FROM ops.admin_webauthn_challenge WHERE challenge_sha256 IN ('${consumedRecent}', '${unconsumedFresh}', '${expired}')`,
      );
    });

    it('[A-6][A-7] every provisioning action writes ONE audit row in its own transaction (role PROVISIONING_CLI, the sentinel ip hash, the target admin, a scrubbed reason); a connection that is not the migrator refuses to write', async () => {
      const email = `prov.${randomUUID().slice(0, 8)}@example.test`;
      const created = await it$.enrollment.create({
        email,
        displayName: 'Prov Probe',
        role: 'OPS_MANAGER',
        reason: 'onboarding john.doe@example.com as ops lead',
      });
      const state = await it$.enrollment.enrollStart(email);
      const auth = new SoftAuthenticator();
      await it$.enrollment.enrollFinish(state, auth.register(state.options, ORIGIN), 'first hardware key');
      await it$.enrollment.suspend(email, 'left the company');
      expect(
        q(
          `SELECT string_agg(action, ',' ORDER BY id) FROM ops.admin_audit_log WHERE admin_user_id = '${created.id}'`,
        ),
      ).toBe('ADMIN_CREATED,CREDENTIAL_ENROLLED,ADMIN_SUSPENDED');
      expect(
        q(
          `SELECT count(*) FROM ops.admin_audit_log WHERE admin_user_id = '${created.id}' AND admin_role = '${PROVISIONING_ROLE}' AND ip_hmac = '${PROVISIONING_IP_HMAC}'`,
        ),
      ).toBe('3');
      expect(
        q(
          `SELECT reason FROM ops.admin_audit_log WHERE admin_user_id = '${created.id}' AND action = 'ADMIN_CREATED'`,
        ),
      ).toBe('onboarding [EMAIL] as ops lead');
      // revoke
      await it$.enrollment.revokeCredential(auth.credentialIdB64u, 'key lost');
      expect(
        q(
          `SELECT count(*) FROM ops.admin_audit_log WHERE admin_user_id = '${created.id}' AND action = 'CREDENTIAL_REVOKED'`,
        ),
      ).toBe('1');
      // [A-7] the same store on a pool that is NOT the migrator (the ops-api login) writes nothing
      const wrong = new KyselyProvisioningStore(it$.db);
      await expect(
        wrong.createAdmin(
          {
            id: randomUUID(),
            email: `nope.${randomUUID().slice(0, 8)}@example.test`,
            displayName: 'N',
            role: 'OPS_MANAGER',
          },
          {
            action: 'ADMIN_CREATED',
            targetType: 'ADMIN_USER',
            targetId: randomUUID(),
            before: null,
            after: null,
            reason: 'must not be written',
            eventUuid: randomUUID(),
          },
        ),
      ).rejects.toThrow(/migrator/);
    });
  });
});
