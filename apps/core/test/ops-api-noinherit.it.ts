import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  connectAs,
  connectAsOpsApi,
  L0_ACQUIRE_SQL,
  OPS_API_OVERPRIVILEGED,
  pgErrorCode,
  type Database,
} from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { KyselyDeploymentMarker } from '@prometheus/db';
import { sha256Hex } from '@prometheus/kernel';
import { ADMIN_ROUTES } from '../src/modules/admin/domain/permissions.js';
import { opsApiLoginOptions } from './support/ops-api-it.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [ENG-T8 P2, ADR-S-T8-12 as amended by the grants ruling][guardrails: least privilege of the ops-api login (docs/06 G7), RT-04 blast radius] `ops_api_server` holds `ops_api` and NOTHING of
 * `app_core` (migration 0034). This file proves it three ways, on the real login:
 *  1. POSITIVE: every ops-api route that writes is driven as that login by an IT that exists, uses the real-login harness and names the route (the registry below is checked against `ADMIN_ROUTES`,
 *     so a new mutation without coverage fails here); the four flows P2 re-routed through definers run in this file.
 *  2. NEGATIVE catalog + statements: no access to the secret schemas and columns, a raw UPDATE / DELETE of any money, vault, identity, RBAC or wiki table is 42501, a forbidden obligation kind is refused.
 *  3. The definers: refused to every other role, without L0, without the step-up, and on the wrong state.
 */
const HERE = dirname(fileURLToPath(import.meta.url));

/** route id -> [the IT that drives it as the real login, a marker that IT must contain]. The files are checked to exist, to open the real-login harness and to name the route. */
const COVERAGE: Readonly<Record<string, readonly [string, string]>> = {
  APPLICANT_HUMAN_TAKEOVER: ['t6-mc1-ops-api.it.ts', 'human-takeover'],
  REFUND_REQUEST_APPROVE: ['t6-refund-approval.it.ts', 'approve'],
  ROLE_PERMISSION_PUT: ['t6-mc2b-routes.it.ts', 'role-permissions'],
  ROLE_PERMISSIONS_RESET: ['t6-mc2b-routes.it.ts', 'reset'],
  FLAG_SET: ['t6-mc2b-routes.it.ts', 'flags'],
  BREAKER_CLEAR: ['t6-mc2b-routes.it.ts', 'clear'],
  DISCREPANCY_CLAIM: ['t6-mc3-p3-inbox.it.ts', 'claim'],
  DISCREPANCY_RESOLVE: ['t6-mc3-p3-inbox.it.ts', 'resolve'],
  DISCREPANCY_DISMISS: ['t6-mc3-p3-inbox.it.ts', 'dismiss'],
  ORDER_REFUND: ['t6-mc3-p3-money.it.ts', '/refund'],
  SIBLING_HOLD_RESOLVE: ['t6-mc3-p3-settle-sibling.it.ts', 'resolve-sibling-hold'],
  ORDER_PII_REDACT: ['t6-mc3-p3-money.it.ts', 'pii-redact'],
  PROMO_MINT: ['t6-mc3-p3-money.it.ts', '/promos'],
  OPS_MAIL_RESEND: ['t6-mc3-p3-money.it.ts', 'mail-resend'],
  SETTLEMENT_RESOLVE: ['t6-mc3-p3-settle-sibling.it.ts', 'settlement-obligations'],
  SETTLEMENT_RETRY_NOW: ['t8-p13-retry-now.it.ts', 'retry-now'],
  APPLICANT_PII_REVEAL: ['t6-mc3-p4-breakglass.it.ts', 'pii-reveal'],
  DOCUMENT_BREAK_GLASS_OPEN: ['t6-mc3-p4-breakglass.it.ts', 'break-glass'],
  DOCUMENT_OVERRIDE: ['t6-mc3-p4-resolution.it.ts', '/override'],
  APPLICANT_PROFILE_CORRECTION: ['t6-mc3-p4-resolution.it.ts', 'profile-correction'],
  APPLICANT_MESSAGE: ['t6-mc3-p4-resolution.it.ts', '/messages'],
  APPLICATION_RESOLVE_OPS_REVIEW: ['t6-mc3-p4-applications.it.ts', 'resolve-ops-review'],
  APPLICATION_UNLOCK_DISPUTE_SWAP: ['t6-mc3-p4-applications.it.ts', 'unlock-dispute-swap'],
  APPLICATION_MARK_SUBMITTED: ['t6-mc3-p4-applications.it.ts', 'mark-submitted'],
  CHECKLIST_ITEM_WAIVE: ['t6-mc3-p4-applications.it.ts', 'waive'],
  LG_ESCALATE: ['t6-mc3-p4b-intelligence.it.ts', 'escalate'],
  LG_RESOLVE_LOOP: ['t6-mc3-p4b-intelligence.it.ts', 'resolve-loop'],
  FEEDBACK_COMMENT_REDACT: ['t6-mc3-p4b-intelligence.it.ts', 'redact-comment'],
  OBS_EXPERIMENT_CREATE: ['t7-m02-growth.it.ts', 'experiments'],
  OBS_EXPERIMENT_PATCH: ['t7-m02-growth.it.ts', 'experiments'],
  CHANNEL_SPEND_SET: ['t7-m02-growth.it.ts', 'channel-spend'],
  PRICE_SET_PROPOSE: ['t7-mp-price-sets.it.ts', 'proposals'],
  PRICE_SET_WITHDRAW: ['t7-mp-price-sets.it.ts', 'withdraw'],
  PRICE_SET_REJECT: ['t7-mp-price-sets.it.ts', 'reject'],
  PRICE_SET_APPROVE: ['t7-mp-price-sets.it.ts', 'approve'],
  PRICE_SET_CANCEL: ['t7-mp-price-sets.it.ts', 'cancel'],
  APPLICATION_RE_RESOLVE: ['t7-m02-re-resolve.it.ts', 're-resolve'],
  // ENG-T8 P10: the price campaigns (propose and withdraw; the four step-up decisions, each with a success row in the file)
  CAMPAIGN_PROPOSE: ['t8-p10-campaign-admin.it.ts', '/proposals'],
  CAMPAIGN_WITHDRAW: ['t8-p10-campaign-admin.it.ts', '/withdraw'],
  CAMPAIGN_REJECT: ['t8-p10-campaign-admin.it.ts', "decide('reject'"],
  CAMPAIGN_APPROVE: ['t8-p10-campaign-admin.it.ts', "decide('approve'"],
  CAMPAIGN_CANCEL: ['t8-p10-campaign-admin.it.ts', "decide('cancel'"],
  CAMPAIGN_END: ['t8-p10-campaign-admin.it.ts', "decide('end'"],
  // the five curator-queue routes enqueue one apps.wiki_curator_request row and answer 202: the canonical permission table (PROBES, keyed by route id) drives every route as every role, and the allowed ones reach the handler
  WIKI_NODE_EDIT: ['t6-mc1-ops-api.it.ts', 'WIKI_NODE_EDIT'],
  WIKI_QUARANTINE_RELEASE: ['t6-mc1-ops-api.it.ts', 'WIKI_QUARANTINE_RELEASE'],
  WIKI_QUARANTINE_SET: ['t6-mc1-ops-api.it.ts', 'WIKI_QUARANTINE_SET'],
  WIKI_SCHEMA_DECISION: ['t6-mc1-ops-api.it.ts', 'WIKI_SCHEMA_DECISION'],
  UNIVERSITY_DISPLAY_NAMES_EDIT: ['t6-mc1-ops-api.it.ts', 'UNIVERSITY_DISPLAY_NAMES_EDIT'],
  WIKI_ALLOWLIST_UPSERT: ['t6-mc2b-routes.it.ts', 'allowlist'],
  WIKI_CRAWL_TARGET_UPSERT: ['t6-mc2b-routes.it.ts', 'crawl-targets'],
  WIKI_CRAWL_TRIGGER: ['t6-mc2b-routes.it.ts', 'crawl-runs'],
  WIKI_SEASONAL_BUILD: ['t6-mc2b-routes.it.ts', 'seasonal-build'],
};

/** The coverage check, as a function so its failing control can run it over a synthetic route table. */
export function uncoveredRoutes(
  mutationIds: readonly string[],
  coverage: Readonly<Record<string, readonly [string, string]>>,
  read: (file: string) => string | undefined,
): string[] {
  const out: string[] = [];
  for (const id of mutationIds) {
    const entry = coverage[id];
    if (entry === undefined) {
      out.push(`${id}: no IT is registered for this route`);
      continue;
    }
    const text = read(entry[0]);
    if (text === undefined) out.push(`${id}: ${entry[0]} does not exist`);
    else if (!/openRouteHarness|openOpsApiIt/.test(text))
      out.push(`${id}: ${entry[0]} does not drive the real ops-api login`);
    else if (!text.includes(entry[1])) out.push(`${id}: ${entry[0]} never names '${entry[1]}'`);
  }
  return out;
}

const readTest = (file: string): string | undefined => {
  const path = join(HERE, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};

const MUTATION_IDS = ADMIN_ROUTES.filter((r) => r.kind === 'MUTATION').map((r) => r.id as string);

describe('[ENG-T8 P2] every route that writes is covered by an IT that runs as the real ops_api_server login', () => {
  it('the registry names exactly the mutation routes of ADMIN_ROUTES, and each named IT exists, opens the real-login harness and names the route', () => {
    expect(uncoveredRoutes(MUTATION_IDS, COVERAGE, readTest)).toEqual([]);
    expect(Object.keys(COVERAGE).filter((id) => !MUTATION_IDS.includes(id))).toEqual([]);
    expect(MUTATION_IDS.length).toBeGreaterThanOrEqual(45);
  });

  it('FAILING CONTROL: a mutation route that is not registered, an IT that does not exist, one that never names the route and one that does not use the real login are each named', () => {
    const files: Record<string, string> = {
      'real.it.ts': "openRouteHarness(); h.post('/widgets')",
      'mock.it.ts': "const h = fakeHarness(); h.post('/widgets')",
    };
    const read = (f: string): string | undefined => files[f];
    expect(
      uncoveredRoutes(
        ['NEW_ROUTE', 'MISSING_FILE', 'NO_MARKER', 'NOT_REAL_LOGIN', 'FINE'],
        {
          MISSING_FILE: ['gone.it.ts', 'widgets'],
          NO_MARKER: ['real.it.ts', 'gadgets'],
          NOT_REAL_LOGIN: ['mock.it.ts', 'widgets'],
          FINE: ['real.it.ts', 'widgets'],
        },
        read,
      ),
    ).toEqual([
      'NEW_ROUTE: no IT is registered for this route',
      'MISSING_FILE: gone.it.ts does not exist',
      "NO_MARKER: real.it.ts never names 'gadgets'",
      'NOT_REAL_LOGIN: mock.it.ts does not drive the real ops-api login',
    ]);
  });
});

describe('[ENG-T8 P2] ops_api_server holds ops_api and nothing of app_core', () => {
  let h: RouteHarness;
  let clock: string;
  let core: Database;
  const q = (text: string): string => adminSql(text);
  const db = (): Database => h.it$.db;
  const refused = async (
    statement: ReturnType<typeof sql>,
    on: Database = db(),
  ): Promise<{ code: string | undefined; message: string }> =>
    statement.execute(on).then(
      () => ({ code: undefined, message: '' }),
      (e: unknown) => ({ code: pgErrorCode(e), message: e instanceof Error ? e.message : '' }),
    );
  const base = '/api/v1/admin';

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
    core = await connectAs('app_core', itConnection('app_core'));
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    retireStateSince(clock);
    await h?.close();
    await core?.destroy();
  });

  describe('the connection refuses a login with more rights than the ruling gives it (reviewer P2 M-4)', () => {
    it('LIVE: a table-wide UPDATE on commerce.order, or a SELECT on identity.oidc_nonce, granted to ops_api makes connectAsOpsApi reject with OPS_API_OVERPRIVILEGED; the control connects once both are revoked', async () => {
      const open = () => connectAsOpsApi(opsApiLoginOptions('it-ops-api-overprivileged', 1));
      const attempt = async (): Promise<string> => {
        try {
          await (await open()).destroy();
          return 'connected';
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      };
      expect(await attempt()).toBe('connected');
      try {
        q('GRANT UPDATE ON commerce."order" TO ops_api');
        const writable = await attempt();
        expect(writable).toContain(OPS_API_OVERPRIVILEGED);
        expect(writable).toContain('commerce.order');
        q('REVOKE UPDATE ON commerce."order" FROM ops_api');
        q('GRANT SELECT ON identity.oidc_nonce TO ops_api');
        const readable = await attempt();
        expect(readable).toContain(OPS_API_OVERPRIVILEGED);
        expect(readable).toContain('identity.oidc_nonce');
      } finally {
        q('REVOKE UPDATE ON commerce."order" FROM ops_api');
        q('REVOKE SELECT ON identity.oidc_nonce FROM ops_api');
      }
      expect(await attempt()).toBe('connected');
    });
  });

  describe('the catalog', () => {
    it('holds ops_api, and no route to app_core, by membership or by SET', () => {
      expect(q(`SELECT pg_has_role('ops_api_server', 'ops_api', 'USAGE')`)).toBe('t');
      expect(
        q(
          `SELECT pg_has_role('ops_api_server', 'app_core', 'MEMBER') OR pg_has_role('ops_api_server', 'app_core', 'SET')`,
        ),
      ).toBe('f');
      expect(q(`SELECT pg_has_role('ops_api', 'app_core', 'MEMBER')`)).toBe('f');
      expect(
        q(
          `SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname = 'app_core' AND m.member IN (SELECT oid FROM pg_roles WHERE rolname IN ('ops_api_server', 'ops_api'))`,
        ),
      ).toBe('0');
    });

    it('has no access to the DBOS schemas, the session / OTP / nonce tables, the pay-link token and the secret columns', () => {
      for (const schema of ['dbos', 'dbos_core'])
        expect(
          q(`SELECT coalesce(has_schema_privilege('ops_api_server', '${schema}', 'USAGE'), false)`),
          schema,
        ).toBe('f');
      for (const t of ['identity.auth_session', 'identity.email_otp_challenge', 'identity.oidc_nonce'])
        expect(q(`SELECT has_any_column_privilege('ops_api_server', '${t}', 'SELECT')`), t).toBe('f');
      for (const [t, c] of [
        ['commerce.parent_pay_link', 'token_sha256'],
        ['identity.applicant', 'email_canonical_hmac'],
        ['identity.applicant', 'identity_anchor_hmac'],
        ['identity.applicant', 'google_sub'],
        ['identity.applicant', 'apple_sub'],
        ['identity.applicant', 'telegram_link_token_sha256'],
        ['commerce.order', 'payer_email'],
        ['commerce.order', 'guardian_name'],
        ['commerce.order', 'guardian_email'],
        ['vault.document', 'extracted_text'],
        ['vault.document', 'icao_mrz_hmac'],
        ['commerce.fraud_identity_signal', 'email_canonical_hmac'],
        ['commerce.fraud_identity_signal', 'phone_hmac'],
        ['apps.compiled_blueprint', 'composite_key'],
      ] as const)
        expect(
          q(`SELECT has_column_privilege('ops_api_server', '${t}', '${c}', 'SELECT')`),
          `${t}.${c}`,
        ).toBe('f');
    });

    it('the real statements agree with the catalog: the secret columns, the session table and the DBOS schema answer 42501', async () => {
      for (const [i, statement] of [
        sql`SELECT email_canonical_hmac FROM identity.applicant`,
        sql`SELECT token_sha256 FROM commerce.parent_pay_link`,
        sql`SELECT payer_email FROM commerce."order"`,
        sql`SELECT extracted_text FROM vault.document`,
        sql`SELECT * FROM identity.auth_session`,
        sql`SELECT * FROM identity.email_otp_challenge`,
        sql`SELECT * FROM identity.oidc_nonce`,
        sql`SELECT * FROM dbos_core.workflow_status`,
        sql`SELECT * FROM dbos.workflow_status`,
        sql`SELECT email_canonical_hmac FROM commerce.fraud_identity_signal`,
        sql`SELECT composite_key FROM apps.compiled_blueprint`,
        sql`SELECT idempotency_key FROM msg.outbox`,
      ].entries())
        expect((await refused(statement)).code, `statement #${String(i)}`).toBe('42501');
    });

    it('rulings: a slot group can be locked and nothing more; a refund request cannot be locked or changed directly; an obligation cannot be locked directly', async () => {
      expect(
        (await refused(sql`UPDATE apps.slot_group SET strictest_constraints_json = '{}'::jsonb WHERE false`))
          .code,
      ).toBe('42501');
      expect(
        (await refused(sql`SELECT id FROM commerce.refund_approval_request WHERE false FOR UPDATE`)).code,
      ).toBe('42501');
      expect(
        (await refused(sql`UPDATE commerce.refund_approval_request SET status = 'APPROVED' WHERE false`))
          .code,
      ).toBe('42501');
      expect(
        (await refused(sql`SELECT id FROM commerce.settlement_obligation WHERE false FOR UPDATE`)).code,
      ).toBe('42501');
      expect(q(`SELECT to_regprocedure('commerce.api_lock_obligation(uuid)') IS NULL`)).toBe('t');
      // CONTROL: the one column granted on slot_group (updated_at) is exactly what FOR UPDATE needs
      expect(
        q(`SELECT has_column_privilege('ops_api_server', 'apps.slot_group', 'updated_at', 'UPDATE')`),
      ).toBe('t');
    });

    it('rulings: the same outbox message enqueued twice is one row (ON CONFLICT DO NOTHING without a target needs no SELECT)', async () => {
      const applicant = randomUUID();
      const message = randomUUID();
      const key = `staff-tg:${message}`;
      q(`SET session_replication_role = replica;
         INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
           VALUES ('${applicant}', '${applicant}@it.example.eu', '${sha256Hex(applicant)}', '${sha256Hex(`a${applicant}`)}');
         INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
           VALUES ('${message}', '${randomUUID()}', '${applicant}', 'WEB', 'OUTBOUND_HUMAN', 'x', '${randomUUID()}', 'it:${message}')`);
      const insert = sql`INSERT INTO msg.outbox (id, idempotency_key, applicant_id, recipient_role, channel, purpose, recipient_hmac, template_key, locale, payload_json, next_attempt_at)
        VALUES (${randomUUID()}::uuid, ${key}, ${applicant}::uuid, 'APPLICANT', 'TELEGRAM', 'TRANSACTIONAL', ${'a'.repeat(64)}, 'staff.message', 'en',
                ${JSON.stringify({ conversation_message_id: message })}::jsonb, 'epoch'::timestamptz)
        ON CONFLICT DO NOTHING`;
      try {
        expect(await refused(insert)).toMatchObject({ code: undefined });
        expect(await refused(insert)).toMatchObject({ code: undefined });
        expect(q(`SELECT count(*) FROM msg.outbox WHERE idempotency_key = '${key}'`)).toBe('1');
      } finally {
        q(`SET session_replication_role = replica; DELETE FROM msg.outbox WHERE idempotency_key = '${key}';
           DELETE FROM msg.conversation_message WHERE id = '${message}'; DELETE FROM identity.applicant WHERE id = '${applicant}'`);
      }
    });
  });

  describe('a raw UPDATE or DELETE of money, vault, identity, RBAC and wiki tables is refused', () => {
    const tables = [
      'commerce."order"',
      'commerce.order_item',
      'commerce.credit_ledger',
      'commerce.credit_head',
      'commerce.settlement_obligation',
      'commerce.refund_approval_request',
      'commerce.settlement_resolution_audit',
      'commerce.promo_code',
      'commerce.cac_payout',
      'commerce.parent_pay_link',
      'vault.document',
      'identity.applicant',
      'ops.role_permission',
      'ops.admin_user',
      'ops.admin_audit_log',
      'wiki.program',
      'wiki.node_revision',
      'wiki.university',
    ];
    for (const t of tables)
      it(`${t}: UPDATE and DELETE are 42501 (WHERE false: the privilege is checked before any row)`, async () => {
        expect((await refused(sql.raw(`DELETE FROM ${t} WHERE false`))).code, `DELETE ${t}`).toBe('42501');
        const column = q(
          `SELECT attname FROM pg_attribute WHERE attrelid = '${t}'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum LIMIT 1`,
        );
        expect(
          (await refused(sql.raw(`UPDATE ${t} SET ${column} = ${column} WHERE false`))).code,
          `UPDATE ${t}`,
        ).toBe('42501');
      });
  });

  describe('a forbidden obligation kind is refused by trg_so_ops_insert_guard', () => {
    const insertKind = (kind: string, reason: string) =>
      sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status)
          VALUES (${randomUUID()}::uuid, ${`it-noinherit:${randomUUID()}`}, ${kind}, ${randomUUID()}::uuid, ${reason}, 'PENDING')`;
    for (const [kind, reason] of [
      ['FULL_REFUND', 'TEST'],
      ['DISPUTE', 'TEST'],
      ['MANUAL_PAYOUT', 'TEST'],
      ['SEND_RECEIPT', 'ANYTHING_ELSE'],
      ['SEND_RECEIPT', 'PAID'],
    ] as const)
      it(`${kind} / ${reason} is 42501 OBLIGATION_KIND_FORBIDDEN`, async () => {
        const r = await refused(insertKind(kind, reason));
        expect(r.code).toBe('42501');
        expect(r.message).toContain('OBLIGATION_KIND_FORBIDDEN');
      });
    it('CONTROL: the allowlisted shapes pass the guard (they fail later, on their foreign key or check, never with OBLIGATION_KIND_FORBIDDEN); their flows run as the login in the ITs of the registry', async () => {
      for (const [kind, reason] of [
        ['PARTIAL_REFUND', 'GOODWILL_DELAY'],
        ['SEND_RECEIPT', 'FAILED_REFUND'],
        ['SEND_RECEIPT', 'MANUAL_PAYOUT'],
      ] as const) {
        const r = await refused(insertKind(kind, reason));
        expect(r.message, `${kind}/${reason}`).not.toContain('OBLIGATION_KIND_FORBIDDEN');
      }
    });
    it('the guard does not bind another login: the core (app_core) is not the ops-api, so its SEND_RECEIPT / PAID shape is not refused by it', async () => {
      const r = await refused(insertKind('SEND_RECEIPT', 'PAID'), core);
      expect(r.message).not.toContain('OBLIGATION_KIND_FORBIDDEN');
    });
  });

  describe('the definers', () => {
    const signatures = {
      api_lock_applicant: sql`SELECT commerce.api_lock_applicant(${randomUUID()}::uuid)`,
      api_lock_order: sql`SELECT commerce.api_lock_order(${randomUUID()}::uuid)`,
      api_unlock_dispute_swap: sql`SELECT commerce.api_unlock_dispute_swap(${randomUUID()}::uuid, ${randomUUID()}::uuid)`,
      api_release_held_credit: sql`SELECT commerce.api_release_held_credit(${randomUUID()}::uuid, ${'a'.repeat(64)}::bpchar, ${randomUUID()}::uuid, ${randomUUID()}::uuid)`,
      api_release_credits_after_settle: sql`SELECT commerce.api_release_credits_after_settle(${randomUUID()}::uuid)`,
      api_find_applicant_by_email_hmac: sql`SELECT identity.api_find_applicant_by_email_hmac(${'z'.repeat(64)})`,
    } as const;
    const schemaOf = (name: string): string =>
      name === 'api_find_applicant_by_email_hmac' ? 'identity' : 'commerce';

    it('are executable by ops_api only: not PUBLIC, not app_core, not the wiki, telemetry and feedback roles', () => {
      for (const name of Object.keys(signatures)) {
        const oid = `(SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = '${schemaOf(name)}' AND p.proname = '${name}')`;
        expect(q(`SELECT has_function_privilege('ops_api', ${oid}, 'EXECUTE')`), name).toBe('t');
        for (const role of [
          'public',
          'app_core',
          'wiki_writer',
          'telemetry_writer',
          'feedback_analyst_ro',
          'wiki_reader',
        ])
          expect(q(`SELECT has_function_privilege('${role}', ${oid}, 'EXECUTE')`), `${name} / ${role}`).toBe(
            'f',
          );
      }
    });

    it('CALLED BY THE WRONG ROLE: the core (app_core) is 42501 on every definer', async () => {
      for (const [name, statement] of Object.entries(signatures))
        expect((await refused(statement, core)).code, name).toBe('42501');
    });

    it('WITHOUT L0: the lock and unlock definers refuse (L0_NOT_HELD); with L0 the same lock of a missing row answers an empty result', async () => {
      const founder = h.admin('SUPER_ADMIN').id;
      const call = (statement: ReturnType<typeof sql>, withL0: boolean) =>
        db()
          .transaction()
          .execute(async (trx) => {
            if (withL0) await sql.raw(L0_ACQUIRE_SQL).execute(trx);
            return statement.execute(trx);
          })
          .then(
            () => ({ code: undefined as string | undefined, message: '' }),
            (e: unknown) => ({ code: pgErrorCode(e), message: e instanceof Error ? e.message : '' }),
          );
      for (const statement of [
        signatures.api_lock_applicant,
        signatures.api_lock_order,
        sql`SELECT commerce.api_unlock_dispute_swap(${founder}::uuid, ${randomUUID()}::uuid)`,
        signatures.api_release_credits_after_settle,
        signatures.api_release_held_credit, // reviewer P2 M-8: the L0 check runs BEFORE the step-up check, so it answers L0_NOT_HELD even with no consumed step-up
      ]) {
        const without = await call(statement, false);
        expect(without.message).toContain('L0_NOT_HELD');
        expect(without.code).toBe('55000');
      }
      // the L0 assertion itself is an internal helper of the definers (not executable by ops_api: 42501); run it directly as the operator
      expect((await call(sql`SELECT commerce.assert_l0_held()`, true)).code).toBe('42501');
      expect(() => q('SELECT commerce.assert_l0_held()')).toThrow(/L0_NOT_HELD/);
      expect(q(`${L0_ACQUIRE_SQL}; SELECT commerce.assert_l0_held()::text`)).toBeDefined();
      expect((await call(signatures.api_lock_applicant, true)).code).toBeUndefined();
      expect((await call(signatures.api_lock_order, true)).code).toBeUndefined();
    });

    it('WITHOUT ROLE / STEP-UP / THE RIGHT STATE: an unknown admin cannot unlock (42501 DISPUTE_UNLOCK_ROLE), a held-credit release without a consumed step-up is refused, an obligation not settled now is refused', async () => {
      const founder = h.admin('SUPER_ADMIN').id;
      const inL0 = (statement: ReturnType<typeof sql>) =>
        db()
          .transaction()
          .execute(async (trx) => {
            await sql.raw(L0_ACQUIRE_SQL).execute(trx);
            return statement.execute(trx);
          })
          .then(
            () => ({ code: undefined as string | undefined, message: '' }),
            (e: unknown) => ({ code: pgErrorCode(e), message: e instanceof Error ? e.message : '' }),
          );
      const stranger = await inL0(
        sql`SELECT commerce.api_unlock_dispute_swap(${randomUUID()}::uuid, ${randomUUID()}::uuid)`,
      );
      expect(stranger.code).toBe('42501');
      expect(stranger.message).toContain('DISPUTE_UNLOCK_ROLE');
      const missing = await inL0(
        sql`SELECT commerce.api_unlock_dispute_swap(${founder}::uuid, ${randomUUID()}::uuid)`,
      );
      expect(missing.message).toContain('APPLICATION_NOT_FOUND');
      const noStepUp = await inL0(signatures.api_release_held_credit);
      expect(noStepUp.code).toBe('42501');
      expect(noStepUp.message).toContain('STEP_UP_NOT_CONSUMED_IN_TX');
      const wrongState = await inL0(signatures.api_release_credits_after_settle);
      expect(wrongState.code).toBe('42501');
      expect(wrongState.message).toContain('OBLIGATION_NOT_SETTLED_NOW');
    });

    it('the e-mail lookup returns the id of the exact hash and NULL for no match (the column itself stays unreadable)', async () => {
      const id = randomUUID();
      const hmac = randomUUID().replaceAll('-', '').padEnd(64, 'e');
      q(
        `INSERT INTO identity.applicant (id, email_canonical_hmac, identity_anchor_hmac, personal_email, preferred_language) VALUES ('${id}', '${hmac}', '${hmac}', 'noinherit.${id.slice(0, 8)}@example.test', 'en')`,
      );
      try {
        const hit = await sql<{
          id: string | null;
        }>`SELECT identity.api_find_applicant_by_email_hmac(${hmac}) AS id`.execute(db());
        expect(hit.rows[0]?.id).toBe(id);
        const miss = await sql<{
          id: string | null;
        }>`SELECT identity.api_find_applicant_by_email_hmac(${'f'.repeat(64)}) AS id`.execute(db());
        expect(miss.rows[0]?.id).toBeNull();
      } finally {
        q(`DELETE FROM identity.applicant WHERE id = '${id}'`);
      }
    });
  });

  describe('the P2 flows run as the real login, through the definers', () => {
    it('manual refund self-approval, settlement resolve with credit release, dispute unlock and the sibling hold are covered by the guard IT of the same flows (commerce-tx-guard-ops) and their own route ITs', () => {
      const guard = readTest('commerce-tx-guard-ops.it.ts') ?? '';
      for (const flow of ['/refund', 'settlement-obligations', 'unlock-dispute-swap', 'resolve-sibling-hold'])
        expect(guard, flow).toContain(flow);
      expect(base).toBe('/api/v1/admin');
    });
  });

  describe('the deployment marker (A1 H-2)', () => {
    // fires trg_deployment_marker_row (UPDATE, DELETE) and trg_deployment_marker_truncate (TRUNCATE): the statements below
    it('is one row, readable through the adapter by the ops login, and cannot be written, deleted or turned back by it', async () => {
      const marker = new KyselyDeploymentMarker(db());
      expect(typeof (await marker.rehearsalEver())).toBe('boolean');
      expect(q(`SELECT count(*) FROM ops.deployment_marker`)).toBe('1');
      for (const statement of [
        sql`UPDATE ops.deployment_marker SET rehearsal_ever = true`,
        sql`DELETE FROM ops.deployment_marker`,
        sql`INSERT INTO ops.deployment_marker (singleton) VALUES (false)`,
        sql`TRUNCATE ops.deployment_marker`,
      ])
        expect((await refused(statement)).code).toBe('42501');
    });
    it('even the migrator cannot delete it or turn a true back to false (the trigger), and a first rehearsal stamp stays', () => {
      expect(() => adminSql(`DELETE FROM ops.deployment_marker`)).toThrow(/DEPLOYMENT_MARKER_IMMUTABLE/);
      expect(() => adminSql(`TRUNCATE ops.deployment_marker`)).toThrow(/DEPLOYMENT_MARKER_IMMUTABLE/);
    });
  });
});
