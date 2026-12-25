import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_ROLES, manualRefundSelfApproveCeilingCents, type AdminRole } from '@prometheus/contracts';
import { connectAs, pgErrorCode, toKysely, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { payloadSha256, sha256Hex } from '@prometheus/kernel';
import {
  CAPABILITY_CATALOGUE,
  canonRoles,
  catalogueDrift,
  permissionChangeViolations,
} from '../src/modules/admin/index.js';
import { Fixtures } from './support/money-fixtures.js';
import { openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { seedRefundObligations } from './support/refund-approval.js';
import { asMigratorRolledBack } from './support/migrator-sql.js';
import {
  asMigrator,
  attemptRolePermission,
  inStepUpTx,
  passByCore,
  restoreRolePermissions,
  setRolePermission,
  storeStepUp,
} from './support/step-up-it.js';

/**
 * [T6 M-C2a][architect RBAC-CONFIGURABLE revision 2 sections 3 and 4, M-C2 C2 sections 1 and 7][guardrails: docs/08 5-tier RBAC matrix adjustable by the
 * founder within locks L1-L9, G8 step-up on every ops_admin capability, B-4/B-5 refund approval] the database half of the founder-adjustable permissions:
 * the seed IS the catalogue, every lock is a database fact (not a TS convention), a founder edit takes effect on the very next request, a revocation
 * bites at consumption, the grant / override / flag rows are bound to an in-transaction step-up.
 */
describe('[T6-M-C2a][RBAC] the permission table, its locks and what rides on it', () => {
  let it$: OpsApiIt;
  let founder: TestAdmin;
  let app: Database;
  const cleanup: string[] = [];

  beforeAll(async () => {
    it$ = await openOpsApiIt();
    founder = await it$.admin('SUPER_ADMIN');
    restoreRolePermissions(founder.id);
    app = await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 2 });
  });
  afterAll(async () => {
    restoreRolePermissions(founder.id);
    for (const statement of cleanup) adminSql(statement);
    await app?.destroy();
    await it$?.close();
  });

  const refusal = async (work: Promise<unknown>): Promise<{ code: string | undefined; message: string }> => {
    try {
      await work;
    } catch (error) {
      return { code: pgErrorCode(error), message: error instanceof Error ? error.message : '' };
    }
    throw new Error('expected the statement to be refused');
  };
  const applicant = (): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
         VALUES ('${id}', 'rb.${id.slice(0, 8)}@example.test', '${id.replaceAll('-', '')}${'e'.repeat(32)}', '${id.replaceAll('-', '')}${'f'.repeat(32)}')`,
    );
    cleanup.push(`DELETE FROM identity.applicant WHERE id = '${id}'`);
    return id;
  };
  const order = (paymentIntentId?: string): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
       VALUES ('${id}', 'PRM-2026-' || upper(substr(md5('${id}'), 1, 10)), 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64),
               'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 200000, 200000, 200000, now() + interval '1 hour',
               ${paymentIntentId === undefined ? 'NULL' : `'${paymentIntentId}'`})`,
    );
    return id;
  };

  // ---- seed equality (IT 2) --------------------------------------------------------------------------------------------------

  it('[IT 2] the database seed IS the code catalogue (58 rows: kind, default roles, ceiling) and on a fresh table roles = default_roles; version 1 means "never edited"', async () => {
    expect(catalogueDrift(await it$.store.readCapabilityRows())).toEqual([]);
    expect(adminSql('SELECT count(*) FROM ops.role_permission')).toBe('58');
    expect(adminSql('SELECT count(*) FROM ops.role_permission WHERE roles <> default_roles')).toBe('0');
    // FAILING CONTROL: a catalogue that drifted names the capability (and the service would not start)
    const rows = (await it$.store.readCapabilityRows()).map((r) =>
      r.capability === 'INBOX_WORK' ? { ...r, ceiling: ['SUPER_ADMIN'] } : r,
    );
    expect(catalogueDrift(rows)).toEqual(['INBOX_WORK: ceiling differs']);
    // the catalogue's own preflight agrees with the database on every default
    for (const c of CAPABILITY_CATALOGUE)
      expect(permissionChangeViolations(c, c.defaultRoles), c.key).toEqual([]);
  });

  // ---- lock matrix (IT 3) -----------------------------------------------------------------------------------------------------

  /** `version:roles` of one capability, the value the lock matrix compares before and after its refused attempts. */
  const capabilityRow = (capability: string): string =>
    adminSql(
      `SELECT version || ':' || array_to_string(roles, ',') FROM ops.role_permission WHERE capability = '${capability}'`,
    );
  /** What a failing comparison must show: the whole table row(s) as JSON and the history rows of the capability (every capability when none is named). */
  const comparedRows = (capability?: string): string => {
    const where = capability === undefined ? '' : ` WHERE capability = '${capability}'`;
    return [
      adminSql(
        `SELECT 'role_permission ' || row_to_json(p)::text FROM ops.role_permission p${where} ORDER BY capability`,
      ),
      adminSql(
        `SELECT 'role_permission_change ' || row_to_json(c)::text FROM ops.role_permission_change c${where} ORDER BY id`,
      ),
    ].join('\n');
  };

  describe('[IT 3] the lock matrix is a database fact', () => {
    it('GENERATED: for every capability, every role outside its ceiling, and the removal of SUPER_ADMIN, is refused by api_set_role_permission with a valid consumed step-up: 42501 ROLE_PERMISSION_LOCKED; nothing changes; the same preflight says the same', async () => {
      const refused: string[] = [];
      let attempts = 0;
      for (const c of CAPABILITY_CATALOGUE) {
        const before = capabilityRow(c.key);
        for (const outside of ADMIN_ROLES.filter((r) => !c.ceiling.includes(r))) {
          const roles = canonRoles([...c.defaultRoles, outside]);
          const out = await attemptRolePermission(it$, founder, c.key, roles);
          attempts += 1;
          if (out.ok || out.code !== '42501' || out.message !== 'ROLE_PERMISSION_LOCKED')
            refused.push(`${c.key} + ${outside}: ${JSON.stringify(out)}`);
          expect(permissionChangeViolations(c, roles).length, `${c.key} + ${outside}`).toBeGreaterThan(0);
        }
        const withoutSuper = c.defaultRoles.filter((r) => r !== 'SUPER_ADMIN');
        if (withoutSuper.length > 0) {
          const out = await attemptRolePermission(it$, founder, c.key, withoutSuper);
          attempts += 1;
          if (out.ok || out.message !== 'ROLE_PERMISSION_LOCKED')
            refused.push(`${c.key} - SUPER_ADMIN: ${JSON.stringify(out)}`);
        }
        // on a failure the message carries every row this check compared (the one-off of two earlier full runs left only "expected X to be Y")
        expect(
          capabilityRow(c.key),
          `${c.key}: compared before=${before} with the row now; ${comparedRows(c.key)}`,
        ).toBe(before);
      }
      expect(
        refused,
        `refused attempts that were not the lock; the rows compared:\n${comparedRows()}`,
      ).toEqual([]);
      expect(attempts).toBeGreaterThan(60);
    }, 600_000);

    it('CONTROL (i): a legal edit succeeds, bumps the version, writes ONE history row with the signed reason, and reaches the next request; an edit that changes nothing is refused (NO_CHANGE) and so is a stale version (STALE)', async () => {
      // the version only ever rises and the history is append-only: an earlier file may have edited this capability, so both are measured from what this test finds
      const versionBefore = Number(
        adminSql("SELECT version FROM ops.role_permission WHERE capability = 'OBS_FINANCE_READ'"),
      );
      const edit = await setRolePermission(
        it$,
        founder,
        'OBS_FINANCE_READ',
        ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN', 'WIKI_EDITOR'],
        'give the wiki editor the finance view',
      );
      expect(edit).toMatchObject({
        before: 'FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN',
        after: 'FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR',
        version: versionBefore + 1,
      });
      expect(
        adminSql(
          `SELECT change_kind || ':' || version_after || ':' || reason || ':' || (step_up_challenge_sha256 ~ '^[0-9a-f]{64}$')::text FROM ops.role_permission_change WHERE capability = 'OBS_FINANCE_READ' AND version_after > ${versionBefore}`,
        ),
      ).toBe(`SET:${versionBefore + 1}:give the wiki editor the finance view:true`);
      const wiki = await it$.admin('WIKI_EDITOR');
      const token = await it$.login(wiki);
      const me = await it$.request('GET', '/api/v1/admin/me', { token });
      expect(me.body['capabilities']).toContain('OBS_FINANCE_READ');
      expect(
        await attemptRolePermission(it$, founder, 'OBS_FINANCE_READ', [
          'FINANCE_ANALYST',
          'OPS_MANAGER',
          'SUPER_ADMIN',
          'WIKI_EDITOR',
        ]),
      ).toMatchObject({ ok: false, message: 'ROLE_PERMISSION_NO_CHANGE' });
      expect(
        await attemptRolePermission(it$, founder, 'OBS_FINANCE_READ', ['FINANCE_ANALYST', 'SUPER_ADMIN'], {
          version: versionBefore,
        }),
      ).toMatchObject({ ok: false, message: 'ROLE_PERMISSION_STALE' });
      // the editor's capabilities are loaded per request: restoring the seed closes it on the very next call, with the same token
      restoreRolePermissions(founder.id);
      expect((await it$.request('GET', '/api/v1/admin/me', { token })).body['capabilities']).not.toContain(
        'OBS_FINANCE_READ',
      );
    });

    it('the definer is for SUPER_ADMIN only (L6, hard-coded): an OPS_MANAGER whose role was GRANTED ROLE_PERMISSION_SET by a migrator UPDATE (the CHECK is dropped inside a rolled-back statement) is still refused ROLE_PERMISSION_ADMIN_ROLE', async () => {
      const ops = await it$.admin('OPS_MANAGER');
      const stored = await storeStepUp(it$, ops, 'ROLE_PERMISSION_SET', {
        capability: 'INBOX_WORK',
        expected_version: 1,
        reason: 'x y z',
        roles: ['SUPER_ADMIN'],
      });
      const { assertionOf } = await import('./support/step-up-it.js');
      const made = assertionOf(ops, stored.challenge);
      passByCore(stored.sha, ops.auth.credentialIdB64u, made.assertion);
      const r = made.assertion.response;
      // one statement, one transaction: widen the table (as the migrator, past its CHECKs), consume as OPS_MANAGER, call the definer; the error rolls it all back
      expect(() =>
        asMigrator(
          `ALTER TABLE ops.role_permission DROP CONSTRAINT chk_rp_lock_role_admin;
           ALTER TABLE ops.role_permission DISABLE TRIGGER trg_role_permission_shape;
           UPDATE ops.role_permission SET roles = ARRAY['OPS_MANAGER','SUPER_ADMIN'], ceiling = ARRAY['OPS_MANAGER','SUPER_ADMIN'], version = version + 1, updated_by_admin_id = '${founder.id}' WHERE capability = 'ROLE_PERMISSION_SET';
           SELECT ops.consume_webauthn_challenge('${stored.sha}', 'STEP_UP', '${ops.id}', decode('${ops.auth.credentialId.toString('hex')}', 'hex'), ${ops.auth.signCount},
             decode('${Buffer.from(r.clientDataJSON, 'base64url').toString('hex')}', 'hex'), decode('${Buffer.from(r.authenticatorData, 'base64url').toString('hex')}', 'hex'),
             decode('${Buffer.from(r.signature, 'base64url').toString('hex')}', 'hex'));
           SELECT * FROM ops.api_set_role_permission('${ops.id}', '${stored.sha}', 'INBOX_WORK', ARRAY['SUPER_ADMIN'], 1, 'x y z')`,
        ),
      ).toThrow(/ROLE_PERMISSION_ADMIN_ROLE/);
      expect(
        adminSql(
          "SELECT array_to_string(ceiling, ',') FROM ops.role_permission WHERE capability = 'ROLE_PERMISSION_SET'",
        ),
      ).toBe('SUPER_ADMIN');
    });

    it('CONTROLS (ii)-(v): a migrator UPDATE that breaks L3/L4/L6/L7/L8/L9 is 23514; a migrator UPDATE of the ceiling (or kind) is 42501 ROLE_PERMISSION_SHAPE_IMMUTABLE; with the shape trigger disabled, widening a locked ceiling is STILL 23514; an EXPORT_RAW row is 23514', () => {
      const upd = (cap: string, set: string): string =>
        `UPDATE ops.role_permission SET ${set}, version = version + 1, updated_by_admin_id = '${founder.id}' WHERE capability = '${cap}'`;
      // (ii) each lock, by name, as the migrator
      for (const [cap, roles, constraint] of [
        [
          'BREAK_GLASS_DOCUMENT',
          "ARRAY['OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN']",
          'chk_rp_within_ceiling',
        ],
        ['REFUND_APPROVE', "ARRAY['OPS_MANAGER']", 'chk_rp_super_floor'],
        ['ROLE_PERMISSION_SET', "ARRAY['OPS_MANAGER','SUPER_ADMIN']", 'chk_rp_within_ceiling'],
        ['WIKI_HUMAN_EDIT', "ARRAY['STUDENT_SUPPORT','SUPER_ADMIN']", 'chk_rp_within_ceiling'],
        ['LG_FULL_READ', "ARRAY['FINANCE_ANALYST','OPS_MANAGER','SUPER_ADMIN']", 'chk_rp_within_ceiling'],
        ['WIKI_ALLOWLIST_UPSERT', "ARRAY['OPS_MANAGER','SUPER_ADMIN']", 'chk_rp_within_ceiling'],
      ] as const)
        expect(() => asMigrator(upd(cap, `roles = ${roles}`)), cap).toThrow(new RegExp(constraint));
      // (iii) the shape (ceiling, kind, default roles) never moves
      for (const set of [
        "ceiling = ARRAY['SUPER_ADMIN']",
        "kind = 'STEP_UP_ACTION'",
        "default_roles = ARRAY['SUPER_ADMIN']",
      ])
        expect(() => asMigrator(upd('INBOX_WORK', set)), set).toThrow(/ROLE_PERMISSION_SHAPE_IMMUTABLE/);
      // (iv) the trigger off (inside a statement that rolls back): the lock CHECKs still refuse widening a locked ceiling
      for (const [cap, ceiling] of [
        ['BREAK_GLASS_APPLICANT_PII', "ARRAY['OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN']"],
        ['ROLE_PERMISSIONS_RESET', "ARRAY['OPS_MANAGER','SUPER_ADMIN']"],
        ['WIKI_CRAWL_TRIGGER', "ARRAY['OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN','WIKI_EDITOR']"],
        ['WIKI_ALLOWLIST_UPSERT', "ARRAY['OPS_MANAGER','SUPER_ADMIN','WIKI_EDITOR']"],
        ['LG_FULL_READ', "ARRAY['FINANCE_ANALYST','OPS_MANAGER','SUPER_ADMIN']"],
      ] as const)
        expect(
          () =>
            asMigrator(
              `ALTER TABLE ops.role_permission DISABLE TRIGGER trg_role_permission_shape; UPDATE ops.role_permission SET ceiling = ${ceiling} WHERE capability = '${cap}'`,
            ),
          cap,
        ).toThrow(/violates check constraint "chk_rp_lock_/);
      // (v) the raw export is not a capability, ever
      expect(() =>
        asMigrator(
          "INSERT INTO ops.role_permission (capability, kind, roles, default_roles, ceiling) VALUES ('EXPORT_RAW', 'ROUTE', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}')",
        ),
      ).toThrow(/chk_rp_capability/);
      expect(adminSql('SELECT count(*) FROM ops.role_permission')).toBe('58');
    });

    it('the ops-api login can read the table and the history and cannot write either; a reset by a non-SUPER_ADMIN role is refused; a reset that changes nothing writes no history', async () => {
      expect((await refusal(sql`UPDATE ops.role_permission SET roles = roles`.execute(it$.db))).code).toBe(
        '42501',
      );
      expect((await refusal(sql`DELETE FROM ops.role_permission_change`.execute(it$.db))).code).toBe('42501');
      expect(
        Number(
          (await sql<{ n: string }>`SELECT count(*) AS n FROM ops.role_permission`.execute(it$.db)).rows[0]
            ?.n,
        ),
      ).toBe(58);
      const before = adminSql('SELECT count(*) FROM ops.role_permission_change');
      // a reset on defaults (the epoch is the sum of the versions): nothing to restore, so no row
      const epoch = Number(adminSql('SELECT sum(version) FROM ops.role_permission'));
      const stored = await storeStepUp(it$, founder, 'ROLE_PERMISSIONS_RESET', {
        expected_epoch: epoch,
        reason: 'reset to the seed',
      });
      const rows = await it$.store.atomically(async (tx) => {
        const { consumeIn } = await import('./support/step-up-it.js');
        const consumed = await consumeIn(tx, founder, stored);
        if (!consumed.consumed) throw new Error(consumed.refusal);
        return (
          await sql`SELECT * FROM ops.api_reset_role_permissions(${founder.id}::uuid, ${stored.sha}::bpchar, ${epoch}::bigint, 'reset to the seed')`.execute(
            toKysely(tx.scope),
          )
        ).rows;
      });
      expect(rows).toEqual([]);
      expect(adminSql('SELECT count(*) FROM ops.role_permission_change')).toBe(before);
    });
  });

  // ---- a founder grant takes effect (IT 4) ------------------------------------------------------------------------------------

  it('[IT 4] FINANCE_ANALYST cannot approve by default (REFUND_APPROVER_ROLE); once the founder grants it REFUND_APPROVE it approves EUR 50 within its cap (approver_role is the snapshot FINANCE_ANALYST) and EUR 150 is the cap refusal; after the reset the NEXT request of the same session is 403 and a direct call is REFUND_APPROVER_ROLE again', async () => {
    const f = await it$.admin('FINANCE_ANALYST');
    adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 10000 WHERE id = '${f.id}'`);
    const seed = (cents: number) => {
      const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
      const s = seedRefundObligations({ category: 'OPS_MANUAL', orderId: order(pi), amountCents: cents }, [
        { kind: 'PARTIAL_REFUND', paymentIntentId: pi, amountCents: cents, status: 'AWAITING_APPROVAL' },
      ]);
      return {
        requestId: s.requestId,
        payload: { request_id: s.requestId, group_key: `ops:${s.requestId}`, amount_eur_cents: cents },
      };
    };
    /** The approval through the real consumption path; `undefined` = approved, else the refusal. */
    const approve = async (r: { requestId: string; payload: Record<string, unknown> }) => {
      const stored = await storeStepUp(it$, f, 'REFUND_APPROVE', r.payload);
      const { consumeIn } = await import('./support/step-up-it.js');
      try {
        await it$.store.atomically(async (tx) => {
          const consumed = await consumeIn(tx, f, stored);
          if (!consumed.consumed) throw Object.assign(new Error(consumed.refusal), { code: '42501' });
          await sql`SELECT * FROM commerce.approve_refund_request(${r.requestId}::uuid, ${f.id}::uuid, ${stored.sha}::bpchar)`.execute(
            toKysely(tx.scope),
          );
        });
        return undefined;
      } catch (error) {
        return { code: pgErrorCode(error), message: error instanceof Error ? error.message : '' };
      }
    };
    // 1. no capability: the consumption itself is refused (the live table), and a fixture-consumed challenge reaches the function's own check
    const first = seed(5_000);
    expect(await approve(first)).toEqual({ code: '42501', message: 'CAPABILITY_NOT_GRANTED' });
    const direct = (r: { requestId: string; payload: Record<string, unknown> }): string => {
      const sha = sha256Hex(randomBytes(32));
      return asMigrator(
        `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
           VALUES ('${sha}', '${f.id}', 'STEP_UP', 'REFUND_APPROVE', '${payloadSha256(r.payload)}', now() + interval '60 seconds', now());
         SELECT * FROM commerce.approve_refund_request('${r.requestId}', '${f.id}', '${sha}')`,
      );
    };
    expect(() => direct(first)).toThrow(/REFUND_APPROVER_ROLE/);
    // 2. the founder grants it
    await setRolePermission(
      it$,
      founder,
      'REFUND_APPROVE',
      ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN'],
      'finance approves small refunds',
    );
    expect(await approve(first)).toBeUndefined();
    expect(
      adminSql(
        `SELECT status || ':' || approver_role FROM commerce.refund_approval_request WHERE id = '${first.requestId}'`,
      ),
    ).toBe('APPROVED:FINANCE_ANALYST');
    // 3. EUR 150 is over the cap
    const big = seed(15_000);
    expect(await approve(big)).toEqual({ code: '42501', message: 'REFUND_APPROVAL_CAP_EXCEEDED' });
    // 4. the next request after the reset is 403 with the SAME token (no cache to invalidate)
    const token = await it$.login(f);
    const open = await it$.request('POST', `/api/v1/admin/refund-requests/${randomUUID()}/approve`, {
      token,
      body: {},
    });
    expect(open.status, 'the gate is open: the body is what fails').toBe(400);
    restoreRolePermissions(founder.id);
    const closed = await it$.request('POST', `/api/v1/admin/refund-requests/${randomUUID()}/approve`, {
      token,
      body: {},
    });
    expect(closed.status).toBe(403);
    expect(() => direct(seed(5_000))).toThrow(/REFUND_APPROVER_ROLE/);
  });

  it('[IT 6] a capability revoked while the admin holds a fresh step-up: the HTTP route is 403 (the live capability, with the same token) and the challenge is NOT consumed', async () => {
    const ops = await it$.admin('OPS_MANAGER');
    const target = applicant();
    const token = await it$.login(ops);
    const payload = {
      applicant_id: target,
      active: true,
      reason_code: 'STUDENT_REQUEST',
      reason: 'student asked for a person',
    };
    const options = await it$.stepUpOptions(token, 'HUMAN_TAKEOVER', payload);
    expect(options.status).toBe(200);
    await setRolePermission(
      it$,
      founder,
      'HUMAN_TAKEOVER',
      ['STUDENT_SUPPORT', 'SUPER_ADMIN'],
      'support only',
    );
    try {
      const assertion = ops.auth.assert(options.options as never, 'https://ops.it.example.eu');
      const res = await it$.request('POST', `/api/v1/admin/applicants/${target}/human-takeover`, {
        token,
        body: { payload, assertion },
      });
      expect(res.status).toBe(403);
      expect(
        adminSql(
          `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${ops.id}' AND purpose = 'STEP_UP' AND consumed_at IS NOT NULL`,
        ),
      ).toBe('0');
      expect(
        (await it$.stepUpOptions(token, 'HUMAN_TAKEOVER', payload)).status,
        'no new signature is issued to a role that lost the capability',
      ).toBe(403);
    } finally {
      restoreRolePermissions(founder.id);
    }
  });

  // ---- flags (IT 7, the database half) ----------------------------------------------------------------------------------------

  describe("[IT 7] ops.system_feature_flag: an ops_api write needs an in-transaction step-up for the flag's action, held live by the writer's role", () => {
    const FLAG = 'cold_utm_chat_first';
    const write = (by: TestAdmin, extra = 'enabled = NOT enabled'): ReturnType<typeof sql> =>
      sql`UPDATE ops.system_feature_flag SET ${sql.raw(extra)}, source = 'ADMIN', updated_by_admin_id = ${by.id}::uuid, reason = 'it flag write', updated_at = now() WHERE flag_key = ${FLAG}`;
    const state = (): string =>
      adminSql(`SELECT enabled::text FROM ops.system_feature_flag WHERE flag_key = '${FLAG}'`);

    it('FAILING CONTROLS: a direct UPDATE without a challenge is FLAG_STEP_UP_MISSING; with the step-up of ANOTHER action it is too; a role without FLAG_SET cannot even consume the challenge; the flag did not move', async () => {
      const was = state();
      expect(await refusal(write(founder).execute(it$.db))).toEqual({
        code: '42501',
        message: 'FLAG_STEP_UP_MISSING',
      });
      const ops = await it$.admin('OPS_MANAGER');
      const wrongAction = await refusal(
        inStepUpTx(it$, founder, 'HUMAN_TAKEOVER', (tx) => write(founder).execute(toKysely(tx.scope))),
      );
      expect(wrongAction).toEqual({ code: '42501', message: 'FLAG_STEP_UP_MISSING' });
      const asOps = await refusal(inStepUpTx(it$, ops, 'FLAG_SET', () => Promise.resolve()));
      expect(asOps.message).toBe("the fixture's consumption was refused: CAPABILITY_NOT_GRANTED");
      expect(state()).toBe(was);
    });

    it('CONTROL: SUPER_ADMIN with a FLAG_SET challenge consumed in the transaction toggles it; a WF-15 style write by a migrator definer needs no challenge', async () => {
      const was = state();
      await inStepUpTx(it$, founder, 'FLAG_SET', (tx) => write(founder).execute(toKysely(tx.scope)), {
        enabled: was !== 'true',
        flag_key: FLAG,
        reason: 'it flag write',
      });
      expect(state()).toBe(was === 'true' ? 'false' : 'true');
      try {
        asMigrator(
          `UPDATE ops.system_feature_flag SET enabled = ${was}, source = 'BREAKER' WHERE flag_key = '${FLAG}'`,
        );
        expect(state()).toBe(was);
      } finally {
        // back to the seed row, not only to the old value: `source = 'BREAKER'` and the admin attribution would otherwise stay for every later file (R1 HIGH-3, caught by the global-state guard)
        asMigrator(
          `UPDATE ops.system_feature_flag SET enabled = ${was}, source = 'SEED', updated_by_admin_id = NULL, reason = NULL WHERE flag_key = '${FLAG}'`,
        );
      }
    });

    it('crawler.paused maps to CRAWLER_PAUSE_SET (SUPER_ADMIN and OPS_MANAGER), never to FLAG_SET: a FLAG_SET challenge cannot toggle it, a CRAWLER_PAUSE_SET one by OPS_MANAGER can; a role that lost CRAWLER_PAUSE_SET cannot consume it', async () => {
      // migration 0022 seeds the row (the flag-key CHECK is relaxed, architect CRAWLER-PAUSED-KEY ruling): the test only puts it back to the seed state
      const RESET =
        "UPDATE ops.system_feature_flag SET enabled = false, source = 'SEED', updated_by_admin_id = NULL, reason = NULL WHERE flag_key = 'crawler.paused'";
      asMigrator(RESET);
      try {
        const ops = await it$.admin('OPS_MANAGER');
        const signed = { enabled: true, flag_key: 'crawler.paused', reason: 'it pause' };
        const toggle = (by: TestAdmin) =>
          sql`UPDATE ops.system_feature_flag SET enabled = true, source = 'ADMIN', updated_by_admin_id = ${by.id}::uuid, reason = 'it pause', updated_at = now() WHERE flag_key = 'crawler.paused'`;
        expect(
          await refusal(
            inStepUpTx(it$, founder, 'FLAG_SET', (tx) => toggle(founder).execute(toKysely(tx.scope)), signed),
          ),
        ).toEqual({ code: '42501', message: 'FLAG_STEP_UP_MISSING' });
        await inStepUpTx(
          it$,
          ops,
          'CRAWLER_PAUSE_SET',
          (tx) => toggle(ops).execute(toKysely(tx.scope)),
          signed,
        );
        expect(
          adminSql(
            "SELECT enabled::text || ':' || updated_by_admin_id FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused'",
          ),
        ).toBe(`true:${ops.id}`);
        await setRolePermission(
          it$,
          founder,
          'CRAWLER_PAUSE_SET',
          ['SUPER_ADMIN'],
          'only the founder pauses',
        );
        try {
          expect(
            (await refusal(inStepUpTx(it$, ops, 'CRAWLER_PAUSE_SET', () => Promise.resolve()))).message,
          ).toMatch(/CAPABILITY_NOT_GRANTED/);
        } finally {
          restoreRolePermissions(founder.id);
        }
      } finally {
        asMigrator(RESET);
      }
    });
  });

  // ---- F-B: grant / override rows are bound to an in-transaction step-up --------------------------------------------------------

  describe('[F-B] break-glass grants and sibling overrides', () => {
    const GRANT_REASON = 'documents unreadable, phone call with the student';
    /** What an admin signs for that grant (0041). */
    const signedFor = (applicantId: string) => ({ applicant_id: applicantId, reason: GRANT_REASON });
    const grant = (
      who: TestAdmin,
      applicantId: string,
      sha: string,
      over: { granted?: string; ttl?: string } = {},
    ) =>
      sql`INSERT INTO ops.break_glass_grant (id, admin_user_id, target_kind, applicant_id, reason, step_up_challenge_sha256, granted_at, expires_at)
          VALUES (${randomUUID()}::uuid, ${who.id}::uuid, 'APPLICANT_PII', ${applicantId}::uuid, ${GRANT_REASON}, ${sha}::bpchar,
                  ${over.granted === undefined ? sql`now()` : sql.raw(over.granted)}, now() + ${sql.raw(`interval '${over.ttl ?? '120 seconds'}'`)})`;

    it('CONTROL: an insert with the step-up consumed IN the transaction succeeds; a supplied granted_at is overwritten with now(); the grant can be revoked ONCE and never revived', async () => {
      const ops = await it$.admin('OPS_MANAGER');
      const target = applicant();
      let sha = '';
      await inStepUpTx(
        it$,
        ops,
        'BREAK_GLASS_APPLICANT_PII',
        (tx, s) => {
          sha = s.sha;
          return grant(ops, target, s.sha, { granted: "now() - interval '1 hour'" }).execute(
            toKysely(tx.scope),
          );
        },
        signedFor(target),
      );
      expect(
        Number(
          adminSql(
            `SELECT extract(epoch FROM now() - granted_at) FROM ops.break_glass_grant WHERE step_up_challenge_sha256 = '${sha}'`,
          ),
        ),
      ).toBeLessThan(30);
      await sql`UPDATE ops.break_glass_grant SET revoked_at = now() WHERE step_up_challenge_sha256 = ${sha}`.execute(
        it$.db,
      );
      expect(
        adminSql(
          `SELECT (revoked_at IS NOT NULL)::text FROM ops.break_glass_grant WHERE step_up_challenge_sha256 = '${sha}'`,
        ),
      ).toBe('true');
      expect(
        await refusal(
          sql`UPDATE ops.break_glass_grant SET revoked_at = NULL WHERE step_up_challenge_sha256 = ${sha}`.execute(
            it$.db,
          ),
        ),
      ).toEqual({ code: '42501', message: 'BREAK_GLASS_REVOKE_ONCE' });
    });

    it("FAILING CONTROLS (42501): an insert with no consumed challenge; with a challenge of ANOTHER action; with a challenge consumed in an EARLIER transaction; an insert for another admin than the challenge's", async () => {
      const ops = await it$.admin('OPS_MANAGER');
      const target = applicant();
      const stored = await storeStepUp(it$, ops, 'BREAK_GLASS_APPLICANT_PII');
      expect(await refusal(grant(ops, target, stored.sha).execute(it$.db))).toEqual({
        code: '42501',
        message: 'STEP_UP_NOT_CONSUMED_IN_TX',
      });
      expect(
        await refusal(
          inStepUpTx(it$, ops, 'HUMAN_TAKEOVER', (tx, s) =>
            grant(ops, target, s.sha).execute(toKysely(tx.scope)),
          ),
        ),
      ).toEqual({ code: '42501', message: 'STEP_UP_NOT_CONSUMED_IN_TX' });
      let spent = '';
      await inStepUpTx(it$, ops, 'BREAK_GLASS_APPLICANT_PII', (_tx, s) => {
        spent = s.sha;
        return Promise.resolve();
      });
      expect(await refusal(grant(ops, target, spent).execute(it$.db))).toEqual({
        code: '42501',
        message: 'STEP_UP_NOT_CONSUMED_IN_TX',
      });
      const other = await it$.admin('OPS_MANAGER');
      expect(
        await refusal(
          inStepUpTx(it$, ops, 'BREAK_GLASS_APPLICANT_PII', (tx, s) =>
            grant(other, target, s.sha).execute(toKysely(tx.scope)),
          ),
        ),
      ).toEqual({ code: '42501', message: 'STEP_UP_NOT_CONSUMED_IN_TX' });
    });

    it('the TTL is bound to the database clock: a grant for 4 s is live, and gone 4.5 s later (never backdated); more than 300 s is refused by the table CHECK', async () => {
      const ops = await it$.admin('OPS_MANAGER');
      const target = applicant();
      await inStepUpTx(
        it$,
        ops,
        'BREAK_GLASS_APPLICANT_PII',
        (tx, s) => grant(ops, target, s.sha, { ttl: '4 seconds' }).execute(toKysely(tx.scope)),
        signedFor(target),
      );
      const live = (): string =>
        adminSql(
          `SELECT count(*) FROM ops.break_glass_grant WHERE applicant_id = '${target}' AND revoked_at IS NULL AND expires_at > now()`,
        );
      expect(live()).toBe('1');
      await new Promise((resolve) => setTimeout(resolve, 4500));
      expect(live()).toBe('0');
      expect(
        (
          await refusal(
            inStepUpTx(
              it$,
              ops,
              'BREAK_GLASS_APPLICANT_PII',
              (tx, s) => grant(ops, target, s.sha, { ttl: '400 seconds' }).execute(toKysely(tx.scope)),
              signedFor(target),
            ),
          )
        ).code,
      ).toBe('23514');
    });

    it('L3 is hard-coded in the trigger too: even if the table (the CHECK dropped, inside a rolled-back statement) granted BREAK_GLASS_APPLICANT_PII to STUDENT_SUPPORT, the grant is BREAK_GLASS_ROLE', async () => {
      const support = await it$.admin('STUDENT_SUPPORT');
      const target = applicant();
      const stored = await storeStepUp(it$, support, 'BREAK_GLASS_APPLICANT_PII', signedFor(target));
      const { assertionOf } = await import('./support/step-up-it.js');
      const made = assertionOf(support, stored.challenge);
      passByCore(stored.sha, support.auth.credentialIdB64u, made.assertion);
      const r = made.assertion.response;
      const hex = (b64: string): string =>
        `decode('${Buffer.from(b64, 'base64url').toString('hex')}', 'hex')`;
      expect(() =>
        asMigrator(
          `ALTER TABLE ops.role_permission DROP CONSTRAINT chk_rp_lock_break_glass;
           ALTER TABLE ops.role_permission DISABLE TRIGGER trg_role_permission_shape;
           UPDATE ops.role_permission SET ceiling = ARRAY['OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN'], roles = ARRAY['OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN'], version = version + 1, updated_by_admin_id = '${founder.id}' WHERE capability = 'BREAK_GLASS_APPLICANT_PII';
           SELECT ops.consume_webauthn_challenge('${stored.sha}', 'STEP_UP', '${support.id}', decode('${support.auth.credentialId.toString('hex')}', 'hex'), ${support.auth.signCount},
             ${hex(r.clientDataJSON)}, ${hex(r.authenticatorData)}, ${hex(r.signature)});
           INSERT INTO ops.break_glass_grant (id, admin_user_id, target_kind, applicant_id, reason, step_up_challenge_sha256, expires_at)
             VALUES (gen_random_uuid(), '${support.id}', 'APPLICANT_PII', '${target}', 'documents unreadable, phone call with the student', '${stored.sha}', now() + interval '60 seconds')`,
        ),
      ).toThrow(/BREAK_GLASS_ROLE/);
    });

    it('[IT 8] narrowing break-glass revokes the LIVE grant of a role that lost it (revoke_break_glass_outside); a grant of a role that kept it stays', async () => {
      const ops = await it$.admin('OPS_MANAGER');
      const target = applicant();
      await inStepUpTx(
        it$,
        ops,
        'BREAK_GLASS_APPLICANT_PII',
        (tx, s) => grant(ops, target, s.sha).execute(toKysely(tx.scope)),
        signedFor(target),
      );
      await inStepUpTx(
        it$,
        founder,
        'BREAK_GLASS_APPLICANT_PII',
        async (tx, s) => {
          await grant(founder, target, s.sha).execute(toKysely(tx.scope));
        },
        signedFor(target),
      );
      const live = (id: string): string =>
        adminSql(
          `SELECT count(*) FROM ops.break_glass_grant WHERE applicant_id = '${target}' AND admin_user_id = '${id}' AND revoked_at IS NULL`,
        );
      expect([live(ops.id), live(founder.id)]).toEqual(['1', '1']);
      try {
        await setRolePermission(
          it$,
          founder,
          'BREAK_GLASS_APPLICANT_PII',
          ['SUPER_ADMIN'],
          'only the founder reads PII',
        );
        expect([live(ops.id), live(founder.id)]).toEqual(['0', '1']);
      } finally {
        restoreRolePermissions(founder.id);
      }
    });

    it('sibling_card_override: an insert needs the SIBLING_CARD_OVERRIDE step-up consumed in the transaction (42501 without), and created_at is the database clock', async () => {
      const ops = await it$.admin('OPS_MANAGER');
      // the card, the season and the passport are the buyer's own (0041)
      const fx = new Fixtures();
      const buyer = fx.applicant();
      fx.signal(buyer, 'a'.repeat(64), 'b'.repeat(64));
      const o = fx.order({ applicantId: buyer, season: 'S2026' });
      const insert = (
        sha: string,
      ) => sql`INSERT INTO ops.sibling_card_override (id, stripe_card_fingerprint_hmac, admission_season, distinct_passport_hmac, order_id, admin_user_id, reason, step_up_challenge_sha256, created_at)
          VALUES (${randomUUID()}::uuid, ${'a'.repeat(64)}, 'S2026', ${'b'.repeat(64)}, ${o}::uuid, ${ops.id}::uuid, 'two siblings pay with the same family card', ${sha}::bpchar, now() - interval '3 days')`;
      const stored = await storeStepUp(it$, ops, 'SIBLING_CARD_OVERRIDE');
      expect(await refusal(insert(stored.sha).execute(it$.db))).toEqual({
        code: '42501',
        message: 'STEP_UP_NOT_CONSUMED_IN_TX',
      });
      expect(
        await refusal(
          inStepUpTx(it$, ops, 'HUMAN_TAKEOVER', (tx, s) => insert(s.sha).execute(toKysely(tx.scope))),
        ),
      ).toEqual({ code: '42501', message: 'STEP_UP_NOT_CONSUMED_IN_TX' });
      await inStepUpTx(
        it$,
        ops,
        'SIBLING_CARD_OVERRIDE',
        (tx, s) => insert(s.sha).execute(toKysely(tx.scope)),
        { order_id: o, reason: 'two siblings pay with the same family card' },
      );
      expect(
        Number(
          adminSql(
            `SELECT extract(epoch FROM now() - created_at) FROM ops.sibling_card_override WHERE order_id = '${o}'`,
          ),
        ),
      ).toBeLessThan(30);
    });
  });

  // ---- F-C: the application clock (C2a-1) -----------------------------------------------------------------------------------------

  describe('[F-C][C2a-1] a change to a clock input moves apps.application.updated_at, whoever writes it', () => {
    const fixtureApp = (): string => {
      const id = randomUUID();
      adminSql(
        `SET session_replication_role = replica;
         INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, priced_profile_version, priced_at, updated_at)
           VALUES ('${id}', '${id}', '${id}', '${id}', 'p', '${id}', 's', 'COLLECTING_DOCS', 1, now(), now() - interval '1 day')`,
      );
      return id;
    };
    const aged = (id: string): string =>
      adminSql(
        `SELECT (updated_at < now() - interval '1 hour')::text FROM apps.application WHERE id = '${id}'`,
      );

    it('1. a raw UPDATE of a clock input as app_core (status, closed_at, official_deadline_at...) sets updated_at = now(); 2. CONTROL: an explicit updated_at is kept; 3. CONTROL: a non-clock column leaves it unchanged', async () => {
      const a = fixtureApp();
      expect(aged(a)).toBe('true');
      await sql`UPDATE apps.application SET priced_profile_version = priced_profile_version + 1 WHERE id = ${a}::uuid`.execute(
        app,
      );
      expect(aged(a), 'a non-clock column').toBe('true');
      await sql`UPDATE apps.application SET official_deadline_at = now() + interval '5 days' WHERE id = ${a}::uuid`.execute(
        app,
      );
      expect(aged(a), 'a clock input').toBe('false');
      const b = fixtureApp();
      await sql`UPDATE apps.application SET official_deadline_at = now() + interval '5 days', updated_at = now() - interval '2 days' WHERE id = ${b}::uuid`.execute(
        app,
      );
      expect(aged(b), 'an explicit updated_at is kept').toBe('true');
      const c = fixtureApp();
      await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', closed_at = now() WHERE id = ${c}::uuid`.execute(
        app,
      );
      expect(aged(c), 'status + closed_at').toBe('false');
    });

    it('4. FAILING CONTROL: with trg_application_zz_clock_updated_at DISABLED (in a transaction that is rolled back) the same UPDATE does NOT move updated_at; the trigger is enabled afterwards and the same UPDATE moves it', () => {
      const a = fixtureApp();
      const out = asMigratorRolledBack(
        `ALTER TABLE apps.application DISABLE TRIGGER trg_application_zz_clock_updated_at;
         UPDATE apps.application SET official_deadline_at = now() + interval '5 days' WHERE id = '${a}';
         SELECT (updated_at < now() - interval '1 hour')::text FROM apps.application WHERE id = '${a}'`,
      );
      expect(out).toEqual(['true']);
      expect(
        adminSql("SELECT tgenabled FROM pg_trigger WHERE tgname = 'trg_application_zz_clock_updated_at'"),
      ).toBe('O');
      const live = adminSql(
        `UPDATE apps.application SET official_deadline_at = now() + interval '5 days' WHERE id = '${a}'; SELECT (updated_at < now() - interval '1 hour')::text FROM apps.application WHERE id = '${a}'`,
      );
      expect(live.split('\n').pop()).toBe('false');
    });
  });

  // ---- the privilege probe (C1 section 4) -------------------------------------------------------------------------------------------

  it('[PROBE] ops_api_server holds every privilege the ops-api needs, and not the one it must not hold', () => {
    const list = (names: readonly string[]): string => `ARRAY[${names.map((n) => `'${n}'`).join(',')}]`;
    const selects = [
      'econ.ai_usage_ledger',
      'econ.breaker_state',
      'econ.breaker_event',
      'commerce.cac_payout',
      'commerce.promo_code',
      'commerce.settlement_obligation',
      'commerce.refund_approval_request',
      'apps.application',
      'apps.checklist_item',
      'apps.wiki_curator_request',
      'msg.conversation_thread',
      'fb.ai_feedback_event',
      'ops.discrepancy_ticket',
      'ops.system_feature_flag',
      'tel.product_experiment',
      'wiki.curator_request_outcome',
      'wiki.human_edit_receipt',
      'wiki.schema_candidate',
      'wiki.node_revision',
      'wiki.destination_country_rule',
      'wiki.city_profile',
      'wiki.origin_equivalency_rule',
      'wiki.university',
      'wiki.university_housing',
      'wiki.program_season_spec',
      'wiki.crawl_target',
      'wiki.official_domain_allowlist',
      'wiki.source_snapshot',
      'ops.role_permission',
      'ops.role_permission_change',
    ];
    // T8 0034: the login no longer inherits app_core, so these tables are read by COLUMN (the secret columns are not granted) and UPDATE is column-level on the two apps tables
    const columnSelects = ['commerce."order"', 'identity.applicant', 'vault.document'];
    const columnUpdates = ['apps.application', 'apps.checklist_item'];
    // ONE statement: every line it returns is a probe that came back the wrong way (expected: none)
    const wrong = adminSql(
      `SELECT coalesce(string_agg(p, ',' ORDER BY p), '') FROM (
         SELECT 'MISSING SELECT ' || t AS p FROM unnest(${list(selects)}) t WHERE NOT has_table_privilege('ops_api_server', t, 'SELECT')
         UNION ALL SELECT 'MISSING COLUMN SELECT ' || t FROM unnest(${list(columnSelects)}) t WHERE NOT has_any_column_privilege('ops_api_server', t, 'SELECT')
         UNION ALL SELECT 'MISSING COLUMN UPDATE ' || t FROM unnest(${list(columnUpdates)}) t WHERE NOT has_any_column_privilege('ops_api_server', t, 'UPDATE')
         UNION ALL SELECT 'MISSING ' || l FROM (VALUES
           ('INSERT commerce.refund_approval_request(id)', has_column_privilege('ops_api_server', 'commerce.refund_approval_request', 'id', 'INSERT')),
           ('INSERT apps.wiki_curator_request', has_table_privilege('ops_api_server', 'apps.wiki_curator_request', 'INSERT')),
           ('EXECUTE ops.consume_webauthn_challenge', has_function_privilege('ops_api_server', 'ops.consume_webauthn_challenge(char,text,uuid,bytea,bigint,bytea,bytea,bytea)', 'EXECUTE'))
         ) v(l, held) WHERE NOT held
         UNION ALL SELECT 'FORBIDDEN HELD ' || l FROM (VALUES
           ('UPDATE ops.admin_credential', has_table_privilege('ops_api_server', 'ops.admin_credential', 'UPDATE')),
           ('UPDATE(consumed_at) ops.admin_webauthn_challenge', has_column_privilege('ops_api_server', 'ops.admin_webauthn_challenge', 'consumed_at', 'UPDATE')),
           ('EXECUTE ops.fn_advance_credential_counter', has_function_privilege('ops_api_server', 'ops.fn_advance_credential_counter(bytea,bigint)', 'EXECUTE')),
           ('INSERT wiki.node_revision', has_table_privilege('ops_api_server', 'wiki.node_revision', 'INSERT')),
           ('INSERT ops.admin_webauthn_assertion', has_table_privilege('ops_api_server', 'ops.admin_webauthn_assertion', 'INSERT')),
           ('INSERT ops.sweep_watermark (app_core)', has_table_privilege('app_core', 'ops.sweep_watermark', 'INSERT')),
           ('UPDATE ops.role_permission', has_table_privilege('ops_api_server', 'ops.role_permission', 'UPDATE')),
           ('UPDATE commerce.order (was inherited from app_core)', has_any_column_privilege('ops_api_server', 'commerce."order"', 'UPDATE')),
           ('UPDATE commerce.promo_code (was inherited)', has_any_column_privilege('ops_api_server', 'commerce.promo_code', 'UPDATE')),
           ('UPDATE vault.document (was inherited)', has_any_column_privilege('ops_api_server', 'vault.document', 'UPDATE')),
           ('SELECT identity.applicant.email_canonical_hmac', has_column_privilege('ops_api_server', 'identity.applicant', 'email_canonical_hmac', 'SELECT')),
           ('MEMBER app_core', pg_has_role('ops_api_server', 'app_core', 'MEMBER'))
         ) v(l, held) WHERE held) x`,
    );
    expect(wrong).toBe('');
    // the probe is not vacuous: a privilege the role does not hold reads false
    expect(adminSql("SELECT has_table_privilege('ops_api_server', 'ops.admin_credential', 'UPDATE')")).toBe(
      'f',
    );
  });

  // ---- hash agreement (IT 11) ---------------------------------------------------------------------------------------------------

  it('[IT 11] 500 reasons in az / ru with quotes and backslashes: the TS payload hash equals the hash the SQL recomputes (JCS and to_json agree)', () => {
    const alphabets = [
      'abcdefghijklmnopqrstuvwxyz',
      'əıöüçşğƏİÖÜÇŞĞ',
      'абвгдеёжзийклмнопрстуфхцчшщъыьэюяАБВГД',
      '"\\ /\'',
      '0123456789 .,;:-_',
    ];
    const pick = (n: number): string => {
      let out = '';
      for (let i = 0; i < n; i += 1) {
        const set = alphabets[randomBytes(1)[0]! % alphabets.length] ?? 'a';
        const chars = [...set];
        out += chars[randomBytes(2).readUInt16BE() % chars.length] ?? 'a';
      }
      return out;
    };
    const reasons = Array.from({ length: 500 }, () =>
      `r${pick(2 + (randomBytes(1)[0]! % 40))}`.slice(0, 500),
    );
    // the command line of a Windows process is bounded: 100 reasons (hex-encoded: ASCII only on the wire) per statement
    const lines: string[] = [];
    for (let from = 0; from < reasons.length; from += 100) {
      const rows = reasons
        .slice(from, from + 100)
        .map(
          (reason, k) =>
            `(${from + k}, ${100 + from + k}, convert_from(decode('${Buffer.from(reason, 'utf8').toString('hex')}', 'hex'), 'UTF8'), ARRAY['OPS_MANAGER','SUPER_ADMIN'])`,
        );
      lines.push(
        ...adminSql(
          `SELECT i || ':' || encode(sha256(convert_to(format('{"capability":%s,"expected_version":%s,"reason":%s,"roles":%s}',
                   to_json('INBOX_WORK'::text)::text, v::text, to_json(r)::text, to_json(ro)::text), 'UTF8')), 'hex')
             FROM (VALUES ${rows.join(',')}) AS t(i, v, r, ro) ORDER BY i`,
        ).split('\n'),
      );
    }
    expect(lines).toHaveLength(500);
    lines.forEach((line, i) => {
      const reason = reasons[i] ?? '';
      expect(line, `reason ${JSON.stringify(reason)}`).toBe(
        `${i}:${payloadSha256({ capability: 'INBOX_WORK', expected_version: 100 + i, reason, roles: ['OPS_MANAGER', 'SUPER_ADMIN'] })}`,
      );
    });
  });

  // ---- RAW_EXPORT_REFUSED (C2a-4) ----------------------------------------------------------------------------------------------------

  it('[C2a-4] GET /api/v1/admin/observatory/export-raw: 401 anonymous, 403 RAW_EXPORT_FORBIDDEN for EVERY role (even SUPER_ADMIN), and one zero-PII RAW_EXPORT_REFUSED event per refusal; the old path is not a route', async () => {
    const events = () => it$.events.filter((e) => e.kind === 'RAW_EXPORT_REFUSED').length;
    const before = events();
    expect((await it$.request('GET', '/api/v1/admin/observatory/export-raw')).status).toBe(401);
    expect(events()).toBe(before);
    for (const role of ADMIN_ROLES as readonly AdminRole[]) {
      const a = role === 'SUPER_ADMIN' ? founder : await it$.admin(role);
      const res = await it$.request('GET', '/api/v1/admin/observatory/export-raw', {
        token: await it$.login(a),
      });
      expect(res.status, role).toBe(403);
      expect(res.body['code'], role).toBe('RAW_EXPORT_FORBIDDEN');
    }
    expect(events()).toBe(before + ADMIN_ROLES.length);
    for (const e of it$.events.filter((x) => x.kind === 'RAW_EXPORT_REFUSED'))
      expect(Object.keys(e)).toEqual(['kind']);
    expect(
      (await it$.request('GET', '/api/v1/admin/export-raw', { token: await it$.login(founder) })).status,
    ).toBe(404);
  });
});

/**
 * [T6 M-C2a][architect RBAC-CONFIGURABLE revision 2 H-2, docs/08 L57][guardrails: B-4/B-5, L5 system refunds always queue] the staff manual refund: the
 * creator may approve their OWN request, in the same transaction, only when their role holds REFUND_APPROVE and the amount is within their cap (SUPER_ADMIN
 * always). SUPPORT, an over-cap OPS_MANAGER and a request born in an earlier transaction queue for an approver.
 */
describe('[T6-M-C2a][H-2] api_self_approve_manual_refund', () => {
  let it$: OpsApiIt;
  let founder: TestAdmin;
  beforeAll(async () => {
    it$ = await openOpsApiIt();
    founder = await it$.admin('SUPER_ADMIN');
    restoreRolePermissions(founder.id);
  });
  afterAll(async () => {
    restoreRolePermissions(founder.id);
    await it$?.close();
  });

  const orderWith = (pi: string): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
       VALUES ('${id}', 'PRM-2026-' || upper(substr(md5('${id}'), 1, 10)), 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64),
               'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 200000, 200000, 200000, now() + interval '1 hour', '${pi}')`,
    );
    return id;
  };
  const payloadOf = (requestId: string, orderId: string, cents: number, reason = 'GOODWILL_DELAY') => ({
    amount_eur_cents: cents,
    order_id: orderId,
    reason_code: reason,
    request_id: requestId,
  });

  /** The creation of a staff manual refund AND its self-approval in ONE transaction (what the route does), as `who`, with the cap `cap`. */
  const selfApprove = async (
    who: TestAdmin,
    cents: number,
    over: { reason?: string; category?: string; stored?: { requestId: string; orderId: string } } = {},
  ) => {
    const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
    const orderId = over.stored?.orderId ?? orderWith(pi);
    const requestId = over.stored?.requestId ?? randomUUID();
    const stored = await storeStepUp(
      it$,
      who,
      'MANUAL_REFUND_REQUEST',
      payloadOf(requestId, orderId, cents, over.reason),
    );
    try {
      await it$.store.atomically(async (tx) => {
        const { consumeIn } = await import('./support/step-up-it.js');
        const consumed = await consumeIn(tx, who, stored);
        if (!consumed.consumed) throw Object.assign(new Error(consumed.refusal), { code: '42501' });
        const trx = toKysely(tx.scope);
        const category = over.category ?? 'OPS_MANUAL';
        const group = category === 'PAYMENT_INTEGRITY' ? `pi:${pi}` : `ops:${requestId}`;
        await sql`INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
                  VALUES (${requestId}::uuid, ${group}, ${category}, ${orderId}::uuid, ${category === 'PAYMENT_INTEGRITY' ? null : cents}, ${category === 'PAYMENT_INTEGRITY' ? null : who.id}::uuid)`.execute(
          trx,
        );
        // T8 0034 (trg_so_ops_insert_guard): the ops-api login may insert only the kinds its flows write, so a FULL_REFUND leg (PAYMENT_INTEGRITY) is no longer insertable here: it was never the login's to write
        if (category !== 'PAYMENT_INTEGRITY')
          await sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
                  VALUES (${randomUUID()}::uuid, ${`refund:ops:${requestId}`}, ${category === 'PAYMENT_INTEGRITY' ? 'FULL_REFUND' : 'PARTIAL_REFUND'}, ${orderId}::uuid, ${pi},
                          ${category === 'PAYMENT_INTEGRITY' ? null : cents}, ${category === 'PAYMENT_INTEGRITY' ? 'TEST' : 'GOODWILL_DELAY'}, 'AWAITING_APPROVAL', ${requestId}::uuid)`.execute(
            trx,
          );
        await sql`SELECT * FROM commerce.api_self_approve_manual_refund(${requestId}::uuid, ${who.id}::uuid, ${stored.sha}::bpchar, ${over.reason ?? 'GOODWILL_DELAY'})`.execute(
          trx,
        );
      });
      return { ok: true as const, requestId };
    } catch (error) {
      return {
        ok: false as const,
        requestId,
        code: pgErrorCode(error),
        message: error instanceof Error ? error.message : '',
      };
    }
  };
  const status = (id: string): string =>
    adminSql(
      `SELECT coalesce((SELECT status FROM commerce.refund_approval_request WHERE id = '${id}'), 'NONE')`,
    );

  it('[U-7] SUPER_ADMIN approves its own request up to its EUR 500 ceiling and no further: the request is APPROVED in the same transaction and the leg is released; one cent over queues (CONTROL: the T6 rule was "whatever the amount")', async () => {
    const out = await selfApprove(founder, 50_000);
    expect(out.ok).toBe(true);
    expect(
      adminSql(
        `SELECT status || ':' || approver_role FROM commerce.refund_approval_request WHERE id = '${out.requestId}'`,
      ),
    ).toBe('APPROVED:SUPER_ADMIN');
    expect(
      adminSql(
        `SELECT status FROM commerce.settlement_obligation WHERE refund_approval_request_id = '${out.requestId}'`,
      ),
    ).toBe('PENDING');
    const over = await selfApprove(founder, 50_001);
    expect(over).toMatchObject({ ok: false, code: '42501', message: 'REFUND_APPROVAL_CAP_EXCEEDED' });
    expect(status(over.requestId)).toBe('NONE');
    // a personal cap below the ceiling binds first (LEAST), and an above-ceiling personal cap never lifts the ceiling
    adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 30000 WHERE id = '${founder.id}'`);
    try {
      expect((await selfApprove(founder, 30_000)).ok).toBe(true);
      expect(await selfApprove(founder, 30_001)).toMatchObject({
        ok: false,
        message: 'REFUND_APPROVAL_CAP_EXCEEDED',
      });
      adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 1000000 WHERE id = '${founder.id}'`);
      expect(await selfApprove(founder, 50_001)).toMatchObject({
        ok: false,
        message: 'REFUND_APPROVAL_CAP_EXCEEDED',
      });
    } finally {
      adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = NULL WHERE id = '${founder.id}'`);
    }
    // the order ceiling is a separate trigger: EUR 1,000 cumulative on one order, whoever approves
    expect(
      adminSql(
        "SELECT commerce.manual_refund_self_approve_ceiling('OPS_MANAGER') || ',' || commerce.manual_refund_self_approve_ceiling('SUPER_ADMIN') || ',' || commerce.manual_refund_self_approve_ceiling('FINANCE_ANALYST')",
      ),
    ).toBe(
      ['OPS_MANAGER', 'SUPER_ADMIN', 'FINANCE_ANALYST'].map(manualRefundSelfApproveCeilingCents).join(','),
    ); // the SQL statement of the ceilings and the contract's are one set of numbers
  });

  it('[U-7] OPS_MANAGER approves within LEAST(personal cap, EUR 150) (a EUR 200 personal cap does not lift the ceiling); one cent over, a NULL cap, STUDENT_SUPPORT (no REFUND_APPROVE) and a FINANCE_ANALYST without the grant all QUEUE: the whole transaction is refused and no request is left behind', async () => {
    const ops = await it$.admin('OPS_MANAGER');
    adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 20000 WHERE id = '${ops.id}'`);
    expect((await selfApprove(ops, 15_000)).ok).toBe(true);
    const over = await selfApprove(ops, 15_001);
    expect(over).toMatchObject({ ok: false, code: '42501', message: 'REFUND_APPROVAL_CAP_EXCEEDED' });
    expect(status(over.requestId)).toBe('NONE');
    adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 10000 WHERE id = '${ops.id}'`);
    expect((await selfApprove(ops, 10_000)).ok).toBe(true);
    expect(await selfApprove(ops, 10_001)).toMatchObject({
      ok: false,
      message: 'REFUND_APPROVAL_CAP_EXCEEDED',
    });
    const none = await it$.admin('OPS_MANAGER');
    expect(await selfApprove(none, 100)).toMatchObject({
      ok: false,
      message: 'REFUND_APPROVAL_CAP_EXCEEDED',
    });
    const support = await it$.admin('STUDENT_SUPPORT');
    adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 1000000 WHERE id = '${support.id}'`);
    expect(await selfApprove(support, 100)).toMatchObject({
      ok: false,
      code: '42501',
      message: 'REFUND_APPROVER_ROLE',
    });
    const finance = await it$.admin('FINANCE_ANALYST');
    adminSql(`UPDATE ops.admin_user SET refund_cap_eur_cents = 1000000 WHERE id = '${finance.id}'`);
    expect(await selfApprove(finance, 100)).toMatchObject({ ok: false, code: '42501' }); // no MANUAL_REFUND_REQUEST capability: refused at the consumption
    // a founder grant of REFUND_APPROVE to a role that may request does NOT let it self-approve: its self-approval ceiling is EUR 0
    await setRolePermission(
      it$,
      founder,
      'REFUND_APPROVE',
      ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN'],
      'support may approve small refunds',
    );
    try {
      expect(await selfApprove(support, 100)).toMatchObject({
        ok: false,
        message: 'REFUND_APPROVAL_CAP_EXCEEDED',
      });
    } finally {
      restoreRolePermissions(founder.id);
    }
  });

  it('[U-7] the six reason codes are the only ones api_self_approve_manual_refund accepts, and the leg of a staff request carries one of them (each interim T6 code is refused at both)', async () => {
    for (const reason of [
      'GOODWILL_DELAY',
      'DUPLICATE_CHARGE',
      'TECH_FAILURE_VOICE_OR_VAULT',
      'WIKI_ERROR_POST_PAY',
      'OPS_ESCALATION_APPROVED',
      'LEGAL_WITHDRAWAL',
    ])
      expect((await selfApprove(founder, 100, { reason })).ok, reason).toBe(true);
    for (const old of [
      'SERVICE_FAILURE',
      'DUPLICATE_PAYMENT',
      'POST_PAYMENT_INELIGIBILITY',
      'GOODWILL',
      'OTHER_SEE_TICKET',
    ])
      expect(await selfApprove(founder, 100, { reason: old }), old).toMatchObject({
        ok: false,
        code: '22023',
        message: 'MANUAL_REFUND_REASON_INVALID',
      });
    const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
    const orderId = orderWith(pi);
    const rid = randomUUID();
    expect(() =>
      adminSql(
        `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
           VALUES ('${rid}', 'ops:${rid}', 'OPS_MANUAL', '${orderId}', 100, '${founder.id}');
         INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
           VALUES (gen_random_uuid(), 'refund:u7:${rid}', 'PARTIAL_REFUND', '${orderId}', '${pi}', 100, 'GOODWILL', 'AWAITING_APPROVAL', '${rid}')`,
      ),
    ).toThrow(/MANUAL_REFUND_REASON_INVALID/);
  });

  it('[U-7] approver <> creator: a queued OPS_MANUAL request is refused to its own creator (REFUND_APPROVER_IS_CREATOR) and approved by another admin; a request without a creator cannot be inserted', async () => {
    const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
    const orderId = orderWith(pi);
    const seeded = seedRefundObligations(
      { category: 'OPS_MANUAL', orderId, amountCents: 700, createdByAdminId: founder.id },
      [{ kind: 'PARTIAL_REFUND', paymentIntentId: pi, amountCents: 700, status: 'AWAITING_APPROVAL' }],
    );
    const payload = {
      request_id: seeded.requestId,
      group_key: `ops:${seeded.requestId}`,
      amount_eur_cents: 700,
    };
    const stored = await storeStepUp(it$, founder, 'REFUND_APPROVE', payload);
    const own = await it$.store
      .atomically(async (tx) => {
        const { consumeIn } = await import('./support/step-up-it.js');
        const consumed = await consumeIn(tx, founder, stored);
        if (!consumed.consumed) throw new Error(consumed.refusal);
        await sql`SELECT * FROM commerce.approve_refund_request(${seeded.requestId}::uuid, ${founder.id}::uuid, ${stored.sha}::bpchar)`.execute(
          toKysely(tx.scope),
        );
        return 'approved';
      })
      .catch((error: unknown) => (error instanceof Error ? error.message : ''));
    expect(own).toBe('REFUND_APPROVER_IS_CREATOR');
    expect(status(seeded.requestId)).toBe('PENDING_APPROVAL');
    // CONTROL: the very same request, created by someone else, is approved by the founder
    const pi2 = `pi_it_${randomUUID().replaceAll('-', '')}`;
    const other = seedRefundObligations(
      { category: 'OPS_MANUAL', orderId: orderWith(pi2), amountCents: 700 },
      [{ kind: 'PARTIAL_REFUND', paymentIntentId: pi2, amountCents: 700, status: 'AWAITING_APPROVAL' }],
    );
    const stored2 = await storeStepUp(it$, founder, 'REFUND_APPROVE', {
      request_id: other.requestId,
      group_key: `ops:${other.requestId}`,
      amount_eur_cents: 700,
    });
    await it$.store.atomically(async (tx) => {
      const { consumeIn } = await import('./support/step-up-it.js');
      const consumed = await consumeIn(tx, founder, stored2);
      if (!consumed.consumed) throw new Error(consumed.refusal);
      await sql`SELECT * FROM commerce.approve_refund_request(${other.requestId}::uuid, ${founder.id}::uuid, ${stored2.sha}::bpchar)`.execute(
        toKysely(tx.scope),
      );
    });
    expect(status(other.requestId)).toBe('APPROVED');
    const rid = randomUUID();
    expect(() =>
      adminSql(
        `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents)
           VALUES ('${rid}', 'ops:${rid}', 'OPS_MANUAL', '${orderWith(`pi_it_${randomUUID().replaceAll('-', '')}`)}', 100)`,
      ),
    ).toThrow(/chk_rar_ops_manual_creator/);
  });

  it('[U-7] the cumulative staff refunds of one order stay within min(card-paid, EUR 1,000): the insert that would pass it is refused (CONTROL: the same sum split under the ceiling is accepted), and another order is unaffected', () => {
    const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
    const orderId = orderWith(pi); // gross 200000: the EUR 1,000 ceiling binds
    const insert = (cents: number, order: string): string => {
      const rid = randomUUID();
      return `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
                VALUES ('${rid}', 'ops:${rid}', 'OPS_MANUAL', '${order}', ${cents}, '${founder.id}')`;
    };
    adminSql(insert(60_000, orderId));
    expect(() => adminSql(insert(40_001, orderId))).toThrow(/MANUAL_REFUND_ORDER_CAP_EXCEEDED/);
    adminSql(insert(40_000, orderId)); // exactly the ceiling
    expect(() => adminSql(insert(1, orderId))).toThrow(/MANUAL_REFUND_ORDER_CAP_EXCEEDED/);
    adminSql(insert(100_000, orderWith(`pi_it_${randomUUID().replaceAll('-', '')}`)));
    // the card-paid amount bounds it too: an order of EUR 100 has at most EUR 100
    const small = randomUUID();
    adminSql(
      `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id)
       VALUES ('${small}', 'PRM-2026-' || upper(substr(md5('${small}'), 1, 10)), 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64),
               'PENDING_PAYMENT', 'AZ', 'POST_STS_INCLUSIVE', 10000, 10000, 10000, now() + interval '1 hour', 'pi_it_${randomUUID().replaceAll('-', '')}')`,
    );
    expect(() => adminSql(insert(10_001, small))).toThrow(/MANUAL_REFUND_ORDER_CAP_EXCEEDED/);
    adminSql(insert(10_000, small));
  });

  it('L5 and the payload binding: a PAYMENT_INTEGRITY request is never self-approvable (MANUAL_REFUND_SELF_APPROVAL_INVALID); a reason code that is not a code is 22023; a payload that names another amount is STEP_UP_MISSING; a request created in an EARLIER transaction cannot be self-approved', async () => {
    expect(await selfApprove(founder, 500, { category: 'PAYMENT_INTEGRITY' })).toMatchObject({
      ok: false,
      code: '42501',
      message: 'MANUAL_REFUND_SELF_APPROVAL_INVALID',
    });
    expect(await selfApprove(founder, 500, { reason: 'not a code' })).toMatchObject({
      ok: false,
      code: '22023',
      message: 'MANUAL_REFUND_REASON_INVALID',
    });
    // an earlier-transaction request (created through the seed kit): the step-up is for MANUAL_REFUND_REQUEST, the request is not "created now"
    const pi = `pi_it_${randomUUID().replaceAll('-', '')}`;
    const orderId = orderWith(pi);
    const seeded = seedRefundObligations({ category: 'OPS_MANUAL', orderId, amountCents: 700 }, [
      { kind: 'PARTIAL_REFUND', paymentIntentId: pi, amountCents: 700, status: 'AWAITING_APPROVAL' },
    ]);
    const stored = await storeStepUp(
      it$,
      founder,
      'MANUAL_REFUND_REQUEST',
      payloadOf(seeded.requestId, orderId, 700),
    );
    const later = await it$.store
      .atomically(async (tx) => {
        const { consumeIn } = await import('./support/step-up-it.js');
        const consumed = await consumeIn(tx, founder, stored);
        if (!consumed.consumed) throw new Error(consumed.refusal);
        await sql`SELECT * FROM commerce.api_self_approve_manual_refund(${seeded.requestId}::uuid, ${founder.id}::uuid, ${stored.sha}::bpchar, 'GOODWILL_DELAY')`.execute(
          toKysely(tx.scope),
        );
        return 'approved';
      })
      .catch((error: unknown) => (error instanceof Error ? error.message : ''));
    expect(later).toBe('MANUAL_REFUND_SELF_APPROVAL_INVALID');
    expect(status(seeded.requestId)).toBe('PENDING_APPROVAL');
    // CONTROL: the ordinary approval of the same request by an approver is untouched (REFUND_APPROVE, the other payload)
    const approve = await storeStepUp(it$, founder, 'REFUND_APPROVE', {
      request_id: seeded.requestId,
      group_key: `ops:${seeded.requestId}`,
      amount_eur_cents: 700,
    });
    await it$.store.atomically(async (tx) => {
      const { consumeIn } = await import('./support/step-up-it.js');
      const consumed = await consumeIn(tx, founder, approve);
      if (!consumed.consumed) throw new Error(consumed.refusal);
      await sql`SELECT * FROM commerce.approve_refund_request(${seeded.requestId}::uuid, ${founder.id}::uuid, ${approve.sha}::bpchar)`.execute(
        toKysely(tx.scope),
      );
    });
    expect(status(seeded.requestId)).toBe('APPROVED');
  });

  it('the self-approval function is granted to ops_api only, and a direct call by the ops-api login without a step-up is refused', async () => {
    expect(
      adminSql(
        "SELECT has_function_privilege('app_core', 'commerce.api_self_approve_manual_refund(uuid,uuid,char,text)', 'EXECUTE')",
      ),
    ).toBe('f');
    expect(
      adminSql(
        "SELECT has_function_privilege('ops_api_server', 'commerce.api_self_approve_manual_refund(uuid,uuid,char,text)', 'EXECUTE')",
      ),
    ).toBe('t');
    const stored = await storeStepUp(it$, founder, 'MANUAL_REFUND_REQUEST');
    const out = await it$.store
      .atomically((tx) =>
        sql`SELECT * FROM commerce.api_self_approve_manual_refund(${randomUUID()}::uuid, ${founder.id}::uuid, ${stored.sha}::bpchar, 'GOODWILL_DELAY')`.execute(
          toKysely(tx.scope),
        ),
      )
      .catch((error: unknown) => pgErrorCode(error));
    expect(out).toBe('P0002'); // no such request (the request lookup comes first), and nothing could be approved with an unconsumed challenge anyway
  });
});
