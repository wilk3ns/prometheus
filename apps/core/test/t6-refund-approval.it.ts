import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdminRole, WebAuthnAssertion } from '@prometheus/contracts';
import { assertOpsAdminSealedIn, connectAsOps, pgErrorCode, runTx, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { captureEvents } from './support/voice-it.js';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { approvePendingRefunds, seedRefundObligations } from './support/refund-approval.js';
import { ENSURE_TESTKIT_CREATOR_SQL, TESTKIT_CREATOR, releaseOneSql } from './support/refund-release.js';
import { asMigrator, restoreRolePermissions, setRolePermission } from './support/step-up-it.js';
import { ORIGIN, openOpsApiIt, type OpsApiIt, type TestAdmin } from './support/ops-api-it.js';
import { ObligationWriter, RefundApprovalStore, canApprove } from '../src/modules/commerce/index.js';
import { KyselyReservationHealStore } from '../src/modules/commerce/infra/settlement/kysely-reservation-heal-store.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * [T6-M-A3][FO-T6-1][TC-20 2][TC-21 B-1..B-11] The refund-approval gate on a real database: every cash or card refund is a request whose
 * obligations wait AWAITING_APPROVAL; only the SECURITY DEFINER approval function releases them, and it is reached through the ops-api's
 * step-up runner on the `ops_api_server` login (architect M-C1 C1 section 3: no ops_admin on the approver's login, no CLI door).
 */
const ids = createUuidV7Generator(systemClock);
const OPS_LOCAL_PASSWORD = (): string => {
  const file = join(process.env['SECRETS_DIR'] ?? `${REPO}.secrets`, 'ops_local_db_password');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'dev_ops_local';
};

interface Failure {
  readonly code: string | undefined;
  readonly message: string;
}
async function failure(work: Promise<unknown>): Promise<Failure> {
  try {
    await work;
  } catch (e) {
    return { code: pgErrorCode(e), message: e instanceof Error ? e.message : '' };
  }
  throw new Error('expected the statement to fail');
}

describe('[T6-M-A3][FO-T6-1] refund approval gate', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let ops: OpsApiIt;
  let superAdmin: TestAdmin;
  /** The dev ops login (member of ops_admin, SET only): the controls that need `SET LOCAL ROLE ops_admin`. */
  let opsLocal: Database;

  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      CAMPAIGNS_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    ops = await openOpsApiIt();
    superAdmin = await ops.admin('SUPER_ADMIN');
    const conn = itConnection('app_core');
    opsLocal = await connectAsOps({
      host: conn.host,
      port: conn.port,
      database: conn.database,
      user: 'ops_local',
      password: OPS_LOCAL_PASSWORD(),
      applicationName: 'it-ops-local',
    });
  });
  afterAll(async () => {
    await opsLocal?.destroy();
    await ops?.close();
    await h?.close();
  });
  const db = () => h.runtime.db;

  /** An admin with a real hardware-key stand-in, a role and a refund cap (NULL = none). */
  const adminWith = async (
    role: AdminRole,
    cap: number | null,
    auth?: SoftAuthenticator,
  ): Promise<TestAdmin> => {
    const a = await ops.admin(role, auth);
    adminSql(
      `UPDATE ops.admin_user SET refund_cap_eur_cents = ${cap === null ? 'NULL' : String(cap)} WHERE id = '${a.id}'`,
    );
    return a;
  };

  type Answer =
    | { readonly kind: 'APPROVED'; readonly newlyApproved: string[]; readonly status: number }
    | { readonly kind: 'REFUSED'; readonly code: string; readonly status: number }
    | {
        readonly kind: 'STEP_UP_INVALID' | 'NOT_FOUND' | 'UNAUTHENTICATED' | 'FAILED';
        readonly status: number;
      };

  /**
   * The approval, through the ops-api over HTTP: login, the step-up options for the exact payload, the assertion, the POST. `amountOverride` signs a
   * payload that names another amount than the request's own (the hash the SQL function recomputes then differs).
   */
  const approveVia = async (
    requestId: string,
    as: TestAdmin = superAdmin,
    amountOverride?: number | null,
  ): Promise<Answer> => {
    const req = await db()
      .selectFrom('commerce.refund_approval_request')
      .select(['group_key', 'amount_eur_cents'])
      .where('id', '=', requestId)
      .executeTakeFirst();
    const before = await legs(requestId);
    const amount =
      amountOverride !== undefined
        ? amountOverride
        : req?.amount_eur_cents === null || req?.amount_eur_cents === undefined
          ? null
          : Number(req.amount_eur_cents);
    const payload = {
      request_id: requestId,
      group_key: req?.group_key ?? `ops:${requestId}`,
      amount_eur_cents: amount,
    };
    const token = await ops.login(as);
    const sent = await ops.stepUpOptions(token, 'REFUND_APPROVE', payload);
    if (sent.options === undefined) return { kind: 'FAILED', status: sent.status };
    const assertion: WebAuthnAssertion = as.auth.assert(sent.options, ORIGIN);
    const res = await ops.request('POST', `/api/v1/admin/refund-requests/${requestId}/approve`, {
      token,
      body: { payload, assertion },
    });
    if (res.status === 200) {
      const after = await legs(requestId);
      const was = new Map(before.map((l) => [l.id, l.status]));
      return {
        kind: 'APPROVED',
        status: 200,
        newlyApproved: after
          .filter((l) => was.get(l.id) === 'AWAITING_APPROVAL' && l.status !== 'AWAITING_APPROVAL')
          .map((l) => l.id),
      };
    }
    if (res.status === 404) return { kind: 'NOT_FOUND', status: 404 };
    if (res.status === 401) return { kind: 'UNAUTHENTICATED', status: 401 };
    if (res.body['code'] === 'STEP_UP_REQUIRED') return { kind: 'STEP_UP_INVALID', status: res.status };
    if (res.body['code'] === 'FORBIDDEN')
      return {
        kind: 'REFUSED',
        code: (typeof res.body['detail'] === 'string' ? res.body['detail'] : '').replace(/^FORBIDDEN: /, ''),
        status: 403,
      };
    return { kind: 'FAILED', status: res.status };
  };

  /** A PAID two-item order (fresh buyer); returns what the seeds need. */
  const paid = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };
  const pi = (): string => `pi_it_${randomUUID().replaceAll('-', '')}`;
  const request = (id: string) =>
    db()
      .selectFrom('commerce.refund_approval_request')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const legs = (requestId: string) =>
    db()
      .selectFrom('commerce.settlement_obligation')
      .select(['id', 'status', 'released_at', 'kind'])
      .where('refund_approval_request_id', '=', requestId)
      .orderBy('id')
      .execute();
  const driveTimers = async (obligationIds: readonly string[]): Promise<number> =>
    (
      await db()
        .selectFrom('apps.due_timer')
        .select('id')
        .where('kind', '=', 'COMMERCE_DRIVE')
        .where('target_id', 'in', [...obligationIds, randomUUID()])
        .execute()
    ).length;
  const tickets = (key: string) =>
    db()
      .selectFrom('ops.discrepancy_ticket')
      .select(['priority', 'category', 'status', 'auto_resolvable', 'summary_struct'])
      .where('dedupe_key', '=', key)
      .execute();
  /** The approval a fixture needs: the ops-api approval by the SUPER_ADMIN of this suite. */
  const release = (requestId: string): Promise<Answer> => approveVia(requestId);

  // ---- R1: the buyer's CARD_REFUND, end to end, on the real approver login ---------------------------------------------------

  it('[FO-T6-1][R1][M-6][B-1][B-5 ii] CARD_REFUND opens ONE request, legs AWAIT, no drive timer and no Stripe call before approval; the ops-api approval (step-up through the runner, on ops_api_server) releases, arms and settles it; the ticket closes', async () => {
    const { s, orderId } = await paid('ra-r1');
    const app = await db()
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    const mark = c.fake().refunds.length;
    const r = await call(
      h,
      'POST',
      `/api/v1/orders/${orderId}/items/${app.order_item_id}/scenario-a-choice`,
      {
        token: s.accessToken,
        idem: true,
        body: { choice: 'CARD_REFUND' },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ item_status: 'REFUND_PENDING', card_refund_state: 'AWAITING_APPROVAL' });
    const req = await db()
      .selectFrom('commerce.refund_approval_request')
      .selectAll()
      .where('order_item_id', '=', app.order_item_id)
      .executeTakeFirstOrThrow();
    expect(req).toMatchObject({
      category: 'SCENARIO_A_BUYER',
      status: 'PENDING_APPROVAL',
      group_key: `item:${app.order_item_id}`,
      amount_eur_cents: '9500',
    });
    const before = await legs(req.id);
    expect(before.map((l) => l.status)).toEqual(['AWAITING_APPROVAL']);
    expect(await driveTimers(before.map((l) => l.id))).toBe(0); // M-6
    const [t] = await tickets(`refund-approval:${req.id}`);
    expect(t).toMatchObject({
      priority: 'P1',
      category: 'REFUND_APPROVAL_PENDING',
      status: 'OPEN',
      auto_resolvable: true,
    });
    await c.makeDue();
    await c.settle();
    expect(c.fake().refunds.slice(mark)).toEqual([]); // the failing control: nothing moves without approval

    const out = await release(req.id);
    expect(out).toMatchObject({ kind: 'APPROVED' });
    const after = await request(req.id);
    expect(after).toMatchObject({
      status: 'APPROVED',
      approved_by_admin_id: superAdmin.id,
      approver_role: 'SUPER_ADMIN',
    });
    expect(await driveTimers(before.map((l) => l.id))).toBe(1);
    await c.settle();
    expect(
      c
        .fake()
        .refunds.slice(mark)
        .map((x) => x.amount),
    ).toEqual([9500n]);
    expect((await legs(req.id)).map((l) => l.status)).toEqual(['SUCCEEDED']);
    expect((await tickets(`refund-approval:${req.id}`))[0]?.status).toBe('RESOLVED');
    // idempotent: a second approval changes nothing and releases nothing
    expect(await release(req.id)).toMatchObject({ kind: 'APPROVED', newlyApproved: [] });
  }, 60_000);

  // ---- t9: a lineage dispute, THEN the approval -------------------------------------------------------------------------------

  it('[TC-20 2.10 t9] a lineage dispute and then an approval: the leg goes MANUAL_PAYOUT_REQUIRED BLOCKED_BY_DISPUTE and the Stripe fake sees 0 refund calls; CONTROL: the same item without a dispute refunds', async () => {
    const run = async (tag: string, disputed: boolean) => {
      const { s, orderId, intentId } = await paid(tag);
      const app = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .where('program_id', '=', cat.t3.program_id)
        .executeTakeFirstOrThrow();
      expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
      const choice = await call(
        h,
        'POST',
        `/api/v1/orders/${orderId}/items/${app.order_item_id}/scenario-a-choice`,
        { token: s.accessToken, idem: true, body: { choice: 'CARD_REFUND' } },
      );
      expect(choice.status, JSON.stringify(choice.body)).toBe(200);
      if (disputed) {
        const id = randomUUID();
        await sql`INSERT INTO commerce.settlement_obligation
            (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status, dispute_status)
          VALUES (${id}::uuid, ${`dispute:${id}`}, 'DISPUTE', ${orderId}::uuid, ${intentId}, 'T6_T9', 'SUCCEEDED', 'needs_response')`.execute(
          db(),
        );
      }
      const req = await db()
        .selectFrom('commerce.refund_approval_request')
        .select('id')
        .where('order_item_id', '=', app.order_item_id)
        .executeTakeFirstOrThrow();
      const mark = c.fake().refunds.length;
      expect(await release(req.id)).toMatchObject({ kind: 'APPROVED' });
      await c.settle();
      return { req, calls: c.fake().refunds.length - mark };
    };
    const blocked = await run('ra-t9-dispute', true);
    expect(blocked.calls).toBe(0);
    const leg = (await legs(blocked.req.id))[0];
    expect(leg?.status).toBe('MANUAL_PAYOUT_REQUIRED');
    const reason = await db()
      .selectFrom('commerce.settlement_obligation')
      .select('reason_code')
      .where('id', '=', leg?.id ?? randomUUID())
      .executeTakeFirstOrThrow();
    expect(reason.reason_code).toBe('BLOCKED_BY_DISPUTE');
    const control = await run('ra-t9-clear', false);
    expect(control.calls).toBe(1);
    expect((await legs(control.req.id))[0]?.status).toBe('SUCCEEDED');
  }, 90_000);

  // ---- L-5: one shape of the drive timer ----------------------------------------------------------------------------------

  it('[MA3A-C1 L-5] the drive timer the testkit arms (approvePendingRefunds) has the SAME shape as the one the real approval arms; CONTROL: a hand-written other shape is detected', async () => {
    const shapeOf = async (obligationId: string) => {
      const t = await db()
        .selectFrom('apps.due_timer')
        .select(['kind', 'dedupe_key', 'target_id', 'payload_json'])
        .where('target_id', '=', obligationId)
        .where('kind', '=', 'COMMERCE_DRIVE')
        .executeTakeFirstOrThrow();
      return { kind: t.kind, dedupe: t.dedupe_key.replace(obligationId, '<id>'), payload: t.payload_json };
    };
    const a = await paid('ra-l5-real');
    const real = seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId: a.orderId }, [
      { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
    ]);
    expect(await release(real.requestId)).toMatchObject({ kind: 'APPROVED' });
    const b = await paid('ra-l5-kit');
    const kit = seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId: b.orderId }, [
      { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
    ]);
    expect(approvePendingRefunds()).toContain(kit.obligationIds[0]);
    const [realShape, kitShape] = [
      await shapeOf(real.obligationIds[0] as string),
      await shapeOf(kit.obligationIds[0] as string),
    ];
    expect(kitShape).toEqual(realShape);
    expect(realShape).toEqual({ kind: 'COMMERCE_DRIVE', dedupe: 'drive:<id>', payload: {} });
    expect({ ...realShape, dedupe: 'drv:<id>' }).not.toEqual(kitShape);
  }, 90_000);

  // ---- the database gate, as app_core ---------------------------------------------------------------------------------------

  describe('the obligation trigger [B-1][B-6][B-9][B-10]', () => {
    const insertLeg = (over: {
      readonly id?: string;
      readonly dedupe: string;
      readonly orderId: string;
      readonly kind?: string;
      readonly status?: string;
      readonly requestId?: string | null;
      readonly pi?: string;
      readonly amount?: number | null;
      readonly reason?: string;
    }) =>
      sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
          VALUES (${over.id ?? randomUUID()}::uuid, ${over.dedupe}, ${over.kind ?? 'FULL_REFUND'}, ${over.orderId}::uuid, ${over.pi ?? null},
                  ${over.amount ?? null}, ${over.reason ?? 'GOODWILL_DELAY'}, ${over.status ?? 'AWAITING_APPROVAL'}, ${over.requestId ?? null}::uuid)
          ON CONFLICT (dedupe_key) DO NOTHING`.execute(db());
    const openReq = async (
      orderId: string,
      groupPi: string,
      category = 'PAYMENT_INTEGRITY',
      amount: number | null = 100,
    ) => {
      const id = randomUUID();
      await sql`INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents)
                VALUES (${id}::uuid, ${`pi:${groupPi}`}, ${category}, ${orderId}::uuid, ${amount})`.execute(
        db(),
      );
      return id;
    };

    it('[B-10] app_core: PENDING refund -> 42501; no request id -> 42501 REFUND_REQUIRES_PENDING_APPROVAL; SEND_RECEIPT with a request -> 23514 chk_so_refund_needs_approval; CONTROL: AWAITING + pending request is accepted', async () => {
      const { orderId, intentId } = await paid('ra-trg');
      const p = pi();
      const rid = await openReq(orderId, p);
      expect(
        (
          await failure(
            insertLeg({
              dedupe: `x:${randomUUID()}`,
              orderId,
              kind: 'PARTIAL_REFUND',
              status: 'PENDING',
              pi: p,
              amount: 5,
              requestId: rid,
            }),
          )
        ).code,
      ).toBe('42501');
      expect(await failure(insertLeg({ dedupe: `x:${randomUUID()}`, orderId, pi: p }))).toMatchObject({
        code: '42501',
        message: 'REFUND_REQUIRES_PENDING_APPROVAL',
      });
      expect(
        await failure(
          sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, refund_approval_request_id)
          VALUES (gen_random_uuid(), ${`r:${randomUUID()}`}, 'SEND_RECEIPT', ${orderId}::uuid, 'TEST', 'PENDING', ${rid}::uuid)`.execute(
            db(),
          ),
        ),
      ).toMatchObject({
        code: '23514',
        message: expect.stringContaining('chk_so_refund_needs_approval') as unknown,
      });
      await insertLeg({ dedupe: `ok:${randomUUID()}`, orderId, pi: p, requestId: rid }); // control
      expect(await legs(rid)).toHaveLength(1);
      void intentId;
    });

    it('[B-6] a replayed insert (same dedupe key) inserts nothing and raises nothing, before AND after approval; CONTROL: the TC-20 trigger text raised REFUND_EXCEEDS_REQUEST / REFUND_REQUIRES_PENDING_APPROVAL', async () => {
      const { orderId } = await paid('ra-replay');
      const p = pi();
      const rid = await openReq(orderId, p);
      const key = `replay:${randomUUID()}`;
      await insertLeg({ dedupe: key, orderId, pi: p, requestId: rid });
      await insertLeg({ dedupe: key, orderId, pi: p, requestId: rid }); // (a) before approval
      adminSql(releaseOneSql(rid, `pi:${p}`, 100n));
      await insertLeg({ dedupe: key, orderId, pi: p, requestId: rid }); // (b) after approval
      expect(await legs(rid)).toHaveLength(1);
      // a genuinely NEW leg on the approved request is refused (the control the early return must not weaken)
      expect(
        (await failure(insertLeg({ dedupe: `new:${randomUUID()}`, orderId, pi: p, requestId: rid }))).message,
      ).toBe('REFUND_REQUIRES_PENDING_APPROVAL');
    });

    it('[B-1] app_core cannot lock the request itself; the DEFINER helper does it. CONTROL: REVOKE EXECUTE on the helper -> 42501', async () => {
      const { orderId } = await paid('ra-b1');
      const p = pi();
      const rid = await openReq(orderId, p);
      await insertLeg({ dedupe: `b1:${randomUUID()}`, orderId, pi: p, requestId: rid });
      adminSql('REVOKE EXECUTE ON FUNCTION commerce.lock_refund_request(uuid) FROM app_core');
      try {
        const f = await failure(insertLeg({ dedupe: `b1:${randomUUID()}`, orderId, pi: p, requestId: rid }));
        expect(f.code).toBe('42501');
      } finally {
        adminSql('GRANT EXECUTE ON FUNCTION commerce.lock_refund_request(uuid) TO app_core');
      }
    });

    it('[B-9] app_core cannot write status or created_at of a request; even the superuser cannot insert it APPROVED', async () => {
      const { orderId } = await paid('ra-b9');
      const p = pi();
      expect(
        (
          await failure(
            sql`INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, status)
          VALUES (gen_random_uuid(), ${`pi:${p}`}, 'PAYMENT_INTEGRITY', ${orderId}::uuid, 100, 'PENDING_APPROVAL')`.execute(
              db(),
            ),
          )
        ).code,
      ).toBe('42501');
      expect(() =>
        adminSql(
          `INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, status, approved_at, approved_by_operator, ticket_ref)
           VALUES (gen_random_uuid(), 'pi:${pi()}', 'PAYMENT_INTEGRITY', '${orderId}', 100, 'APPROVED', now(), 'someone.x', 'OPS-1')`,
        ),
      ).toThrow(/REFUND_APPROVAL_INSERT_PENDING_ONLY/);
    });

    it('[B-2] the group key admits fake and IT intent ids (pi_fake_<hex>, pi_gone_x); CONTROL: a charge id is a 23514', async () => {
      const { orderId } = await paid('ra-b2');
      await openReq(orderId, `pi_fake_${randomUUID().replaceAll('-', '')}`);
      await openReq(orderId, 'pi_gone_x');
      expect((await failure(openReq(orderId, 'ch_x'))).code).toBe('23514');
    });

    it('[B-4] OPS_MANUAL leg on a foreign PI -> REFUND_REQUEST_MISMATCH; a PARTIAL leg with no amount -> 23514; CONTROL: the order PI with an amount is accepted', async () => {
      const { orderId, intentId } = await paid('ra-b4');
      const rid = randomUUID();
      adminSql(ENSURE_TESTKIT_CREATOR_SQL);
      await sql`INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents, created_by_admin_id)
                VALUES (${rid}::uuid, ${`ops:${rid}`}, 'OPS_MANUAL', ${orderId}::uuid, 500, ${TESTKIT_CREATOR}::uuid)`.execute(
        db(),
      );
      expect(
        (
          await failure(
            insertLeg({
              dedupe: `m:${randomUUID()}`,
              orderId,
              kind: 'PARTIAL_REFUND',
              pi: pi(),
              amount: 100,
              requestId: rid,
              reason: 'GOODWILL_DELAY',
            }),
          )
        ).message,
      ).toBe('REFUND_REQUEST_MISMATCH');
      expect(
        (
          await failure(
            insertLeg({
              dedupe: `m:${randomUUID()}`,
              orderId,
              kind: 'PARTIAL_REFUND',
              pi: intentId,
              amount: null,
              requestId: rid,
              reason: 'GOODWILL_DELAY',
            }),
          )
        ).code,
      ).toBe('23514');
      expect(
        (
          await failure(
            insertLeg({
              dedupe: `m:${randomUUID()}`,
              orderId,
              kind: 'PARTIAL_REFUND',
              pi: intentId,
              amount: 600,
              requestId: rid,
              reason: 'GOODWILL_DELAY',
            }),
          )
        ).message,
      ).toBe('REFUND_EXCEEDS_REQUEST');
      await insertLeg({
        dedupe: `m:${randomUUID()}`,
        orderId,
        kind: 'PARTIAL_REFUND',
        pi: intentId,
        amount: 500,
        requestId: rid,
      });
      expect(await legs(rid)).toHaveLength(1);
    });
  });

  // ---- release is the function's alone ------------------------------------------------------------------------------------

  describe('only the function releases; the rows are frozen and append-only [B-11 e]', () => {
    const awaiting = async (
      tag: string,
      category: 'PAYMENT_INTEGRITY' | 'OPS_MANUAL' = 'PAYMENT_INTEGRITY',
    ) => {
      const o = await paid(tag);
      const p = category === 'OPS_MANUAL' ? o.intentId : pi();
      const seeded =
        category === 'OPS_MANUAL'
          ? seedRefundObligations({ category, orderId: o.orderId }, [
              { kind: 'PARTIAL_REFUND', paymentIntentId: p, amountCents: 300, status: 'AWAITING_APPROVAL' },
            ])
          : seedRefundObligations({ category, orderId: o.orderId }, [
              { kind: 'FULL_REFUND', paymentIntentId: p, status: 'AWAITING_APPROVAL' },
            ]);
      return { ...o, ...seeded, pi: p };
    };

    it('app_core cannot move AWAITING -> PENDING nor stamp released_at; CONTROL: the approval function releases', async () => {
      const a = await awaiting('ra-rel');
      const id = a.obligationIds[0] ?? '';
      expect(
        (
          await failure(
            sql`UPDATE commerce.settlement_obligation SET status = 'PENDING' WHERE id = ${id}::uuid`.execute(
              db(),
            ),
          )
        ).code,
      ).toBe('42501');
      expect(
        (
          await failure(
            sql`UPDATE commerce.settlement_obligation SET released_at = now() WHERE id = ${id}::uuid`.execute(
              db(),
            ),
          )
        ).code,
      ).toBe('42501');
      expect(await release(a.requestId)).toMatchObject({ kind: 'APPROVED', newlyApproved: [id] });
      expect((await legs(a.requestId))[0]?.status).toBe('PENDING');
    });

    it('ops_admin cannot change ops_resolution or status of an AWAITING leg (REFUND_AWAITING_FROZEN); CONTROL: the same UPDATE on a MANUAL_PAYOUT_REQUIRED leg passes the refund guard', async () => {
      const a = await awaiting('ra-frozen');
      const id = a.obligationIds[0] ?? '';
      const f = await failure(
        runTx(
          opsLocal,
          'DEFAULT',
          (trx) =>
            sql`UPDATE commerce.settlement_obligation SET status = 'MANUAL_PAYOUT_REQUIRED' WHERE id = ${id}::uuid`.execute(
              trx,
            ),
          {
            localRole: 'ops_admin',
          },
        ),
      );
      expect(f).toMatchObject({ code: '42501', message: 'REFUND_RELEASE_REQUIRES_APPROVAL' }); // a status change is the release path: migrator functions only
      expect(
        await failure(
          runTx(
            opsLocal,
            'DEFAULT',
            async (trx) => {
              // the claim is properly audited in the SAME transaction (the ops guard is satisfied): only the awaiting freeze is left to refuse it
              await sql`INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, note_code, created_at)
                VALUES (${id}::uuid, 'CLAIM', 'finance.anna', 'CLAIM_FOR_WIRE_EXECUTION', now())`.execute(
                trx,
              );
              await sql`UPDATE commerce.settlement_obligation SET ops_resolution = 'CLAIM_IN_PROGRESS' WHERE id = ${id}::uuid`.execute(
                trx,
              );
            },
            { localRole: 'ops_admin' },
          ),
        ),
      ).toMatchObject({ code: '42501', message: 'REFUND_AWAITING_FROZEN' }); // even a properly audited ops claim cannot touch an awaiting leg
      const other = seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId: a.orderId }, [
        { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'MANUAL_PAYOUT_REQUIRED' },
      ]);
      const otherId = other.obligationIds[0] ?? '';
      await runTx(
        opsLocal,
        'DEFAULT',
        async (trx) => {
          await sql`INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, note_code, created_at)
            VALUES (${otherId}::uuid, 'CLAIM', 'finance.anna', 'CLAIM_FOR_WIRE_EXECUTION', now())`.execute(
            trx,
          );
          await sql`UPDATE commerce.settlement_obligation SET ops_resolution = 'CLAIM_IN_PROGRESS' WHERE id = ${otherId}::uuid`.execute(
            trx,
          );
        },
        { localRole: 'ops_admin' },
      ); // the CONTROL: the identical audited claim on a released leg passes
    });

    it("an APPROVED request is append-only: UPDATE / DELETE / TRUNCATE -> 42501; a refund row's amount is immutable while a DISPUTE row's amount still updates", async () => {
      const a = await awaiting('ra-append');
      await release(a.requestId);
      for (const stmt of [
        `UPDATE commerce.refund_approval_request SET amount_eur_cents = 1 WHERE id = '${a.requestId}'`,
        `DELETE FROM commerce.refund_approval_request WHERE id = '${a.requestId}'`,
        'TRUNCATE commerce.refund_approval_request CASCADE',
      ])
        expect(() => adminSql(stmt)).toThrow(/REFUND_APPROVAL/);
      expect(
        (
          await failure(
            sql`UPDATE commerce.settlement_obligation SET amount_eur_cents = 1 WHERE id = ${a.obligationIds[0] ?? ''}::uuid`.execute(
              db(),
            ),
          )
        ).code,
      ).toBe('42501');
      const dispute = randomUUID();
      adminSql(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, amount_eur_cents)
         VALUES ('${dispute}', 'dispute:${dispute}', 'DISPUTE', '${a.orderId}', 'TEST', 'PENDING', 5)`,
      );
      await sql`UPDATE commerce.settlement_obligation SET amount_eur_cents = 7 WHERE id = ${dispute}::uuid`.execute(
        db(),
      );
    });
  });

  // ---- who may approve, and how -----------------------------------------------------------------------------------------

  describe('approval functions and roles [B-4][B-5]', () => {
    // FINANCE_ANALYST is read-only for refunds by default (DECISIONS 2026-12-10): the founder grants it REFUND_APPROVE here, through the real definer,
    // exactly as the cap tests below need an approver of that role (the role holds the capability, the cap still bounds the amount)
    beforeAll(async () => {
      await setRolePermission(ops, superAdmin, 'REFUND_APPROVE', [
        'FINANCE_ANALYST',
        'OPS_MANAGER',
        'SUPER_ADMIN',
      ]);
    });
    afterAll(() => restoreRolePermissions(superAdmin.id));

    const integrity = async (tag: string, amount: number | null) => {
      const o = await paid(tag);
      const p = pi();
      const seeded = seedRefundObligations(
        { category: 'PAYMENT_INTEGRITY', orderId: o.orderId, amountCents: amount },
        [{ kind: 'FULL_REFUND', paymentIntentId: p, status: 'AWAITING_APPROVAL' }],
      );
      return { ...o, ...seeded, groupKey: `pi:${p}` };
    };

    it('[B-4] FINANCE_ANALYST with cap 10^6 on a PAYMENT_INTEGRITY request of 100 -> CAP_EXCEEDED (a FULL_REFUND leg is SUPER_ADMIN only); SUPER_ADMIN succeeds, even with a NULL amount; the TS mirror agrees', async () => {
      const r = await integrity('rb-fa', 100);
      const fa = await adminWith('FINANCE_ANALYST', 1_000_000);
      expect(await approveVia(r.requestId, fa)).toEqual({
        kind: 'REFUSED',
        code: 'CAP_EXCEEDED',
        status: 403,
      });
      expect((await request(r.requestId)).status).toBe('PENDING_APPROVAL'); // the challenge consumption rolled back with it
      expect(
        canApprove({
          role: 'FINANCE_ANALYST',
          capCents: 1_000_000n,
          amountCents: 100n,
          hasFullRefundLeg: true,
        }),
      ).toBe(false);
      const unknown = await integrity('rb-sa-null', null);
      expect(await approveVia(unknown.requestId, superAdmin)).toMatchObject({ kind: 'APPROVED' });
      expect(
        canApprove({ role: 'SUPER_ADMIN', capCents: null, amountCents: null, hasFullRefundLeg: true }),
      ).toBe(true);
    });

    it('[B-4] a capped FINANCE_ANALYST approves a PARTIAL OPS_MANUAL request within the cap; over the cap or with a NULL cap -> CAP_EXCEEDED; STUDENT_SUPPORT is refused by the route table (403), a SUSPENDED admin has no session (401)', async () => {
      const o = await paid('rb-ops');
      const seeded = seedRefundObligations({ category: 'OPS_MANUAL', orderId: o.orderId }, [
        {
          kind: 'PARTIAL_REFUND',
          paymentIntentId: o.intentId,
          amountCents: 5_000,
          status: 'AWAITING_APPROVAL',
        },
      ]);
      const low = await adminWith('FINANCE_ANALYST', 4_999);
      const none = await adminWith('FINANCE_ANALYST', null);
      const ok = await adminWith('FINANCE_ANALYST', 5_000);
      for (const a of [low, none])
        expect(await approveVia(seeded.requestId, a)).toEqual({
          kind: 'REFUSED',
          code: 'CAP_EXCEEDED',
          status: 403,
        });
      // the role gate is the LIVE capability REFUND_APPROVE of the role: the options route does not even issue a challenge to a role without it
      const support = await adminWith('STUDENT_SUPPORT', 10_000_000);
      expect(await approveVia(seeded.requestId, support)).toEqual({ kind: 'FAILED', status: 403 });
      const suspended = await adminWith('SUPER_ADMIN', null);
      const token = await ops.login(suspended);
      await ops.enrollment.suspend(suspended.email, 'it suspend');
      expect((await ops.request('GET', '/api/v1/admin/refund-requests', { token })).status).toBe(401);
      expect(await approveVia(seeded.requestId, ok)).toMatchObject({ kind: 'APPROVED' });
      expect((await request(seeded.requestId)).approver_role).toBe('FINANCE_ANALYST');
    });

    it('[B-5 i] the runner consumes the bound challenge, the function releases, one drive timer per leg, ONE audit row carrying the challenge hash; a payload that names another amount is refused STEP_UP_MISSING (the SQL hash binds the real amount); the list shows the queue', async () => {
      const r = await integrity('rb-admin', 4_000);
      const listed = await ops.request('GET', '/api/v1/admin/refund-requests', {
        token: await ops.login(superAdmin),
      });
      expect(listed.status).toBe(200);
      expect((listed.body['requests'] as Array<{ id: string }>).some((x) => x.id === r.requestId)).toBe(true);
      // the runner passes (the signed payload is what the challenge was issued for); the SQL function recomputes the hash of the REAL request and refuses
      expect(await approveVia(r.requestId, superAdmin, 4_001)).toEqual({
        kind: 'REFUSED',
        code: 'STEP_UP_MISSING',
        status: 403,
      });
      expect((await request(r.requestId)).status).toBe('PENDING_APPROVAL');
      const out = await approveVia(r.requestId, superAdmin);
      expect(out).toMatchObject({ kind: 'APPROVED', newlyApproved: r.obligationIds });
      expect(await driveTimers(r.obligationIds)).toBe(1);
      const audit = adminSql(
        `SELECT action || ':' || target_id || ':' || (step_up_challenge_sha256 = (SELECT step_up_challenge_sha256 FROM commerce.refund_approval_request WHERE id = '${r.requestId}')) FROM ops.admin_audit_log WHERE target_id = '${r.requestId}' AND action = 'REFUND_APPROVE'`,
      );
      expect(audit).toBe(`REFUND_APPROVE:${r.requestId}:true`);
      // [replay] a second approval of an approved request answers APPROVED, releases nothing, and its audit row says REFUND_APPROVE_REPLAY
      expect(await approveVia(r.requestId, superAdmin)).toMatchObject({
        kind: 'APPROVED',
        newlyApproved: [],
      });
      expect(
        adminSql(
          `SELECT string_agg(action, ',' ORDER BY id) FROM ops.admin_audit_log WHERE target_id = '${r.requestId}'`,
        ),
      ).toBe('REFUND_APPROVE,REFUND_APPROVE_REPLAY');
      // the function itself: a challenge consumed in an EARLIER transaction is STEP_UP_MISSING (the SQL authority)
      const r2 = await integrity('rb-admin2', 100);
      const early = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
      asMigrator(
        `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, created_at, expires_at, consumed_at)
         VALUES ('${early}', '${superAdmin.id}', 'STEP_UP', 'REFUND_APPROVE', repeat('c', 64), now() - interval '30 seconds', now() + interval '60 seconds', now() - interval '5 seconds')`,
      );
      const f = await failure(
        runTx(ops.db, 'DEFAULT', (trx) =>
          sql`SELECT * FROM commerce.approve_refund_request(${r2.requestId}::uuid, ${superAdmin.id}::uuid, ${early}::bpchar)`.execute(
            trx,
          ),
        ),
      );
      expect(f).toMatchObject({ code: '42501', message: 'REFUND_APPROVAL_STEP_UP_MISSING' });
    });

    it('[MA3B-C1 deviation 1] two approvals by two admins leave IDENTICAL request, leg, timer and ticket states from the same seed; CONTROL: an unapproved request differs', async () => {
      const first = await integrity('diff-a', 4_000);
      const second = await integrity('diff-b', 4_000);
      const untouched = await integrity('diff-none', 4_000);
      const other = await adminWith('SUPER_ADMIN', null);
      expect(await approveVia(first.requestId, superAdmin)).toMatchObject({ kind: 'APPROVED' });
      expect(await approveVia(second.requestId, other)).toMatchObject({ kind: 'APPROVED' });
      const shape = async (x: { requestId: string; obligationIds: readonly string[] }) => {
        const req = await request(x.requestId);
        return {
          request: {
            category: req.category,
            status: req.status,
            amount: req.amount_eur_cents,
            decided: req.approved_at !== null,
          },
          legs: (await legs(x.requestId)).map((l) => ({
            kind: l.kind,
            status: l.status,
            released: l.released_at !== null,
          })),
          driveTimers: await driveTimers(x.obligationIds),
          openTickets: (await tickets(`refund-approval:${x.requestId}`)).filter((t) => t.status === 'OPEN')
            .length,
        };
      };
      const shaped = await shape(first);
      expect(shaped).toMatchObject({
        request: { status: 'APPROVED', decided: true },
        driveTimers: 1,
        openTickets: 0,
      });
      expect(await shape(second)).toEqual(shaped);
      expect(await shape(untouched)).not.toEqual(shaped); // the failing control: the comparison can see a difference
    });

    it('[B-5 iv-v][M-5] controls on the real logins: app_core and ops_admin cannot call the approval function; the ops-api login can (and holds no ops_admin)', async () => {
      const r = await integrity('rb-ctl', 100);
      const argsAdmin = sql`SELECT * FROM commerce.approve_refund_request(${r.requestId}::uuid, ${superAdmin.id}::uuid, ${'0'.repeat(64)}::bpchar)`;
      // (iv) app_core cannot call the admin function, (v) neither can ops_admin
      expect((await failure(argsAdmin.execute(db()))).code).toBe('42501');
      expect(
        (
          await failure(
            runTx(opsLocal, 'DEFAULT', (trx) => argsAdmin.execute(trx), { localRole: 'ops_admin' }),
          )
        ).code,
      ).toBe('42501');
      // the ops-api login reaches the function and is refused by ITS check (no consumed challenge), not by a privilege
      expect(await failure(runTx(ops.db, 'DEFAULT', (trx) => argsAdmin.execute(trx)))).toMatchObject({
        code: '42501',
        message: 'REFUND_APPROVAL_STEP_UP_MISSING',
      });
      expect(await driveTimers(r.obligationIds)).toBe(0);
      expect(
        adminSql(
          `SELECT string_agg(r.rolname || ':' || m.inherit_option || ':' || m.set_option, ',' ORDER BY r.rolname) FROM pg_auth_members m
             JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'ops_api_server'`,
        ),
      ).toBe('ops_api:true:false'); // ENG-T8 0034: ops_api ONLY, app_core is no longer inherited
      expect(await request(r.requestId)).toMatchObject({ status: 'PENDING_APPROVAL' });
    });

    it('[M-A3a-5][M-C2a] the interim refund login is RETIRED: no ops_api_login role exists, and the sealed-ops_admin boot check names the remaining dev login (ops_local)', async () => {
      expect(adminSql("SELECT count(*) FROM pg_roles WHERE rolname = 'ops_api_login'")).toBe('0');
      expect(
        adminSql("SELECT to_regprocedure('commerce.approve_refund_request_cli(uuid,text,text)') IS NULL"),
      ).toBe('t');
      await expect(assertOpsAdminSealedIn(db())).rejects.toThrow(/ops_local/);
    });

    it('[B-5][T-concurrent] ten simultaneous approvals by five admins release each leg exactly once: one newly released set, one drive timer per leg, ONE REFUND_APPROVE audit row (the other nine are REFUND_APPROVE_REPLAY)', async () => {
      const o = await paid('rb-conc');
      const seeded = seedRefundObligations({ category: 'OPS_MANUAL', orderId: o.orderId }, [
        {
          kind: 'PARTIAL_REFUND',
          paymentIntentId: o.intentId,
          amountCents: 100,
          status: 'AWAITING_APPROVAL',
        },
        {
          kind: 'PARTIAL_REFUND',
          paymentIntentId: o.intentId,
          amountCents: 200,
          status: 'AWAITING_APPROVAL',
        },
      ]);
      // passkeys report a counter of 0 for ever (0 -> 0 is allowed): ten CONCURRENT requests of one admin would otherwise race on the monotonic counter, which is
      // the counter's own subject (`t6-mc2a-stepup`), not this one's
      // the provisioning pool is small: the five admins are enrolled one after the other, the TEN APPROVALS are what runs concurrently
      const admins: TestAdmin[] = [];
      for (let i = 0; i < 5; i += 1)
        admins.push(await adminWith('SUPER_ADMIN', null, new SoftAuthenticator({ counterMode: 'fixed' })));
      const outs = await Promise.all(
        Array.from({ length: 10 }, (_, i) => approveVia(seeded.requestId, admins[i % 5])),
      );
      expect(outs.every((x) => x.kind === 'APPROVED')).toBe(true);
      // `newlyApproved` is read from a snapshot diff, so only the winner (and a racing reader) can see it: the DB facts below are the proof
      expect(await driveTimers(seeded.obligationIds)).toBe(2);
      const after = await legs(seeded.requestId);
      expect(after.every((l) => l.released_at !== null && l.status !== 'AWAITING_APPROVAL')).toBe(true);
      expect(
        adminSql(
          `SELECT count(*) FROM ops.admin_audit_log WHERE action = 'REFUND_APPROVE' AND target_id = '${seeded.requestId}'`,
        ),
      ).toBe('1');
      expect(
        adminSql(
          `SELECT count(*) FROM ops.admin_audit_log WHERE action = 'REFUND_APPROVE_REPLAY' AND target_id = '${seeded.requestId}'`,
        ),
      ).toBe('9');
    }, 90_000);

    it('[L-3] an approval of a request with NO legs still writes its REFUND_APPROVE audit row; CONTROL: the idempotent repeat writes a REFUND_APPROVE_REPLAY row, never a second approval', async () => {
      const o = await paid('rb-zero');
      const seeded = seedRefundObligations(
        { category: 'OPS_MANUAL', orderId: o.orderId, amountCents: 300 },
        [],
      );
      expect(await approveVia(seeded.requestId)).toMatchObject({ kind: 'APPROVED', newlyApproved: [] });
      const rows = (action: string) =>
        adminSql(
          `SELECT count(*) FROM ops.admin_audit_log WHERE action = '${action}' AND target_id = '${seeded.requestId}'`,
        );
      expect(rows('REFUND_APPROVE')).toBe('1');
      await approveVia(seeded.requestId);
      expect(rows('REFUND_APPROVE')).toBe('1');
      expect(rows('REFUND_APPROVE_REPLAY')).toBe('1');
    });
  });

  // ---- R5: an order FAILED after a charge ------------------------------------------------------------------------------------

  it('[R5][TC-20 2.10 t7] a price-MISMATCH payment FAILS the order and opens a PAYMENT_INTEGRITY request with a P0 ticket (amount = the vendor charge); the credits stay RESERVED, the healer neither heals nor pages while it waits; a second ORDER_PAID for the intent is DONE; nothing is sent until approval', async () => {
    // the healer reads every order and pages an unexplained reservation once per process: the ones earlier files left are paged here, so the check below sees this order alone
    await h.runtime.commerce.audit.run(new Date());
    const s = await c.buyer('ra-r5');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 2300);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    c.fake().tamper(intentId, { amountCents: 100n, pricedSha256: '0'.repeat(64) });
    const mark = c.fake().refunds.length;
    expect((await c.pay(intentId)).status).toBe(200);
    expect((await c.orderRow(orderId)).status).toBe('FAILED');
    const req = await db()
      .selectFrom('commerce.refund_approval_request')
      .selectAll()
      .where('group_key', '=', `pi:${intentId}`)
      .executeTakeFirstOrThrow();
    expect(req).toMatchObject({
      category: 'PAYMENT_INTEGRITY',
      status: 'PENDING_APPROVAL',
      amount_eur_cents: '100',
    });
    expect((await tickets(`refund-approval:${req.id}`))[0]).toMatchObject({ priority: 'P0', status: 'OPEN' });
    expect((await legs(req.id)).map((l) => l.status)).toEqual(['AWAITING_APPROVAL']);
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['RESERVED']);
    // the healer's own scan returns this order: "no page" below is its answer about it, not a pass that never met it
    const scan = new KyselyReservationHealStore(
      h.runtime.db,
      { driver: () => Promise.reject(new Error('the scan heals nothing')) },
      ids,
    );
    const scanned: string[] = [];
    let page = await scan.orphanedOrders();
    while (page.length > 0) {
      scanned.push(...page.map((o) => o.orderId));
      page = await scan.orphanedOrders(page.at(-1));
    }
    expect(scanned).toContain(orderId);
    const events = captureEvents();
    try {
      await h.runtime.commerce.audit.run(new Date());
    } finally {
      events.restore();
    }
    expect(events.named('CREDIT_RESERVATION_UNEXPLAINED')).toEqual([]); // the healer answers AWAITING_APPROVAL: no page
    // a second payment event for the same intent: DONE (fullRefundExists), no second request
    await c.webhook(c.fake().signedEvent('payment_intent.succeeded', intentId));
    await h.runtime.commerce.driver.drainOnce();
    expect(
      await db()
        .selectFrom('commerce.refund_approval_request')
        .select('id')
        .where('group_key', '=', `pi:${intentId}`)
        .execute(),
    ).toHaveLength(1);
    expect(c.fake().refunds.slice(mark)).toEqual([]);
    expect(await release(req.id)).toMatchObject({ kind: 'APPROVED' });
    await c.settle();
    expect(c.fake().refunds.slice(mark)).toHaveLength(1);
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['AVAILABLE']); // released on refund success, as before
  }, 60_000);

  // ---- R4/R5 tickets, rollback, erasure ------------------------------------------------------------------------------------

  it('[B-11 c] openIn raises its ticket in the SAME transaction: a rollback after openIn leaves no request and no ticket; CONTROL: commit leaves both', async () => {
    const { orderId } = await paid('ra-roll');
    const store = new RefundApprovalStore(ids, new TicketIncidentSink(db(), ids), () => undefined);
    const input = (p: string) => ({
      category: 'PAYMENT_INTEGRITY' as const,
      orderId,
      orderItemId: null,
      groupKey: `pi:${p}`,
      amountCents: 100n,
    });
    const rolled = pi();
    let rolledId = '';
    await failure(
      runTx(db(), 'COMMERCE', async (trx) => {
        rolledId = (await store.openIn(trx, input(rolled))).id;
        throw new Error('force rollback');
      }),
    );
    expect(rolledId).not.toBe('');
    expect(
      await db()
        .selectFrom('commerce.refund_approval_request')
        .select('id')
        .where('group_key', '=', `pi:${rolled}`)
        .execute(),
    ).toEqual([]);
    expect(await tickets(`refund-approval:${rolledId}`)).toEqual([]);
    const created = await runTx(db(), 'COMMERCE', (trx) => store.openIn(trx, input(pi())));
    expect(created.created).toBe(true);
    expect((await tickets(`refund-approval:${created.id}`))[0]).toMatchObject({
      priority: 'P0',
      category: 'REFUND_APPROVAL_PENDING',
    });
  });

  it('[L-2] openIn on an existing group key with a DIFFERENT shape logs P0 REFUND_REQUEST_KEY_CLASH and returns the existing request; CONTROL: the same shape logs nothing', async () => {
    const { orderId } = await paid('ra-l2');
    const logs: Array<Record<string, unknown>> = [];
    const store = new RefundApprovalStore(ids, new TicketIncidentSink(db(), ids), (e) => logs.push(e));
    const key = `pi:${pi()}`;
    const base = {
      category: 'PAYMENT_INTEGRITY' as const,
      orderId,
      orderItemId: null,
      groupKey: key,
      amountCents: 100n,
    };
    const first = await runTx(db(), 'COMMERCE', (trx) => store.openIn(trx, base));
    expect(first.created).toBe(true);
    const same = await runTx(db(), 'COMMERCE', (trx) => store.openIn(trx, base));
    expect([same.created, same.id, logs]).toEqual([false, first.id, []]);
    const other = await paid('ra-l2b');
    const clash = await runTx(db(), 'COMMERCE', (trx) =>
      store.openIn(trx, { ...base, orderId: other.orderId }),
    );
    expect([clash.created, clash.id]).toEqual([false, first.id]);
    expect(logs).toMatchObject([{ event: 'REFUND_REQUEST_KEY_CLASH', severity: 'P0', groupKey: key }]);
  });

  it('[L-1] a refund leg re-enqueued under the same dedupe key but ANOTHER approval request logs P0 OBLIGATION_KEY_CLASH; CONTROL: the same request logs nothing', async () => {
    const { orderId } = await paid('ra-l1');
    const orderPi = adminSql(
      `SELECT provider_payment_intent_id FROM commerce."order" WHERE id = '${orderId}'`,
    );
    const logs: Array<Record<string, unknown>> = [];
    const writer = new ObligationWriter(ids, (e) => logs.push(e));
    const mk = () =>
      Promise.resolve(
        seedRefundObligations({ category: 'OPS_MANUAL', orderId, amountCents: 500 }, []).requestId,
      );
    const [a, b] = [await mk(), await mk()];
    const leg = (requestId: string) => ({
      kind: 'PARTIAL_REFUND' as const,
      refundApprovalRequestId: requestId,
      dedupeKey: `refund:l1:${a}`,
      orderId,
      paymentIntentId: orderPi,
      amountCents: 100n,
      reasonCode: 'GOODWILL_DELAY',
    });
    await runTx(db(), 'COMMERCE', (trx) => writer.enqueueIn(trx, leg(a)));
    await runTx(db(), 'COMMERCE', (trx) => writer.enqueueIn(trx, leg(a)));
    expect(logs).toEqual([]);
    await runTx(db(), 'COMMERCE', (trx) => writer.enqueueIn(trx, leg(b)));
    expect(logs).toMatchObject([{ event: 'OBLIGATION_KEY_CLASH', severity: 'P0' }]);
  });

  it('[TC-20 2.10 t8][B-7] deletion with a refund awaiting approval is refused 409 SETTLEMENT_IN_FLIGHT and starts the DSR clock', async () => {
    const { s, orderId } = await paid('ra-erase');
    seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
      { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
    ]);
    const del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    expect(del.status).toBe(409);
    expect(del.body).toMatchObject({ detail: 'SETTLEMENT_IN_FLIGHT' });
    const flags = await db()
      .selectFrom('identity.applicant')
      .select('first_deletion_requested_at')
      .where('id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    expect(flags.first_deletion_requested_at).not.toBeNull();
  });

  it('[M-A3 C-4] order_ref and gross are immutable from INSERT, paid or not; a written snapshot never changes; a snapshot write needs paid_at', async () => {
    const { orderId } = await paid('ra-c4');
    for (const stmt of [
      `UPDATE commerce."order" SET order_ref = 'PRM-9999-ZZZZ' WHERE id = '${orderId}'`,
      `UPDATE commerce."order" SET gross_eur_cents = gross_eur_cents + 1 WHERE id = '${orderId}'`,
      `UPDATE commerce."order" SET receipt_snapshot_json = '{}'::jsonb WHERE id = '${orderId}'`,
    ])
      expect(() => adminSql(stmt)).toThrow(/ORDER_RECEIPT_SOURCE_IMMUTABLE/);
    const s: Session = await c.buyer('ra-c4b');
    const open = await c.placeOrder(s, [cat.t3, cat.t2]);
    // flipped control: the receipt source of an UNPAID order is immutable too
    expect(() =>
      adminSql(`UPDATE commerce."order" SET order_ref = 'PRM-2027-CHANGED1' WHERE id = '${open.orderId}'`),
    ).toThrow(/ORDER_RECEIPT_SOURCE_IMMUTABLE/);
    expect(() =>
      adminSql(
        `UPDATE commerce."order" SET gross_eur_cents = gross_eur_cents + 1 WHERE id = '${open.orderId}'`,
      ),
    ).toThrow(/ORDER_RECEIPT_SOURCE_IMMUTABLE/);
    // a snapshot write with paid_at NULL is refused
    expect(() =>
      adminSql(
        `UPDATE commerce."order" SET receipt_snapshot_json = '{}'::jsonb WHERE id = '${open.orderId}'`,
      ),
    ).toThrow(/ORDER_RECEIPT_SOURCE_IMMUTABLE/);
    // CONTROL: the other columns of an unpaid order still update (the trigger is column-scoped)
    adminSql(
      `UPDATE commerce."order" SET payment_window_expires_at = payment_window_expires_at + interval '1 minute' WHERE id = '${open.orderId}'`,
    );
    adminSql(`UPDATE commerce."order" SET status = status WHERE id = '${open.orderId}'`);
  });

  it('[M-A3 C-4] CONTROL: the paid-commit write (snapshot NULL -> value, paid_at set) commits; the second write is refused', async () => {
    const { orderId } = await paid('ra-c4c');
    // reproduce the pre-commit state (paid, snapshot not yet written) with triggers bypassed ONLY inside this transaction
    adminSql(
      [
        'BEGIN',
        'SET LOCAL session_replication_role = replica',
        `UPDATE commerce."order" SET receipt_snapshot_json = NULL WHERE id = '${orderId}'`,
        'COMMIT',
      ].join('; '),
    );
    adminSql(`UPDATE commerce."order" SET receipt_snapshot_json = '{"k":1}'::jsonb WHERE id = '${orderId}'`);
    expect(adminSql(`SELECT receipt_snapshot_json->>'k' FROM commerce."order" WHERE id = '${orderId}'`)).toBe(
      '1',
    );
    expect(() =>
      adminSql(
        `UPDATE commerce."order" SET receipt_snapshot_json = '{"k":2}'::jsonb WHERE id = '${orderId}'`,
      ),
    ).toThrow(/ORDER_RECEIPT_SOURCE_IMMUTABLE/);
  });

  // ---- the escalation ladder (B-7) -----------------------------------------------------------------------------------------

  describe('escalation ladder [B-7]', () => {
    const sweep = () => h.runtime.commerce.audit.run(new Date());
    const open = (key: string) =>
      db()
        .selectFrom('ops.discrepancy_ticket')
        .select(['priority', 'category', 'status', 'applicant_id', 'summary_struct'])
        .where('dedupe_key', '=', key)
        .where('status', '=', 'OPEN')
        .execute();

    it('72 h -> P0 OVERDUE (control: 71 h 59 m -> none); 20 d -> P0 STALE_20D FOUNDER (control: 19 d 23 h -> none); approval closes every key; no PII in the summaries', async () => {
      const o = await paid('lad-age');
      const mk = (ago: string) =>
        seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId: o.orderId, createdAgo: ago }, [
          { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
        ]);
      const young = mk('71 hours 59 minutes');
      const overdue = mk('72 hours');
      const nearStale = mk('19 days 23 hours');
      const stale = mk('20 days');
      await sweep();
      expect(await open(`refund-overdue:${young.requestId}`)).toEqual([]);
      expect(await open(`refund-overdue:${overdue.requestId}`)).toMatchObject([
        { priority: 'P0', category: 'REFUND_APPROVAL_OVERDUE' },
      ]);
      expect(await open(`refund-stale20:${nearStale.requestId}`)).toEqual([]);
      const [s20] = await open(`refund-stale20:${stale.requestId}`);
      expect(s20).toMatchObject({ priority: 'P0', category: 'REFUND_APPROVAL_STALE_20D' });
      expect(s20?.summary_struct).toMatchObject({ escalation: 'FOUNDER', category: 'PAYMENT_INTEGRITY' });
      expect(JSON.stringify(s20?.summary_struct)).not.toMatch(/@/);
      await release(stale.requestId);
      expect(await open(`refund-stale20:${stale.requestId}`)).toEqual([]);
      expect(await open(`refund-overdue:${stale.requestId}`)).toEqual([]);
    });

    it('[T7 U-7] 40 h -> P1 SYSTEM_REFUND_PENDING_SLA_BREACH once per SYSTEM request (control: 39 h 59 m -> none; a staff OPS_MANUAL request at 41 h -> none); a second sweep adds no second ticket; approval closes it', async () => {
      const o = await paid('lad-sla40');
      const system = (ago: string) =>
        seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId: o.orderId, createdAgo: ago }, [
          { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
        ]);
      const young = system('39 hours 59 minutes');
      const breached = system('40 hours');
      const staffPi = (await paid('lad-sla40-staff')).intentId;
      const staffOrder = adminSql(
        `SELECT id FROM commerce."order" WHERE provider_payment_intent_id = '${staffPi}'`,
      );
      const staff = seedRefundObligations(
        { category: 'OPS_MANUAL', orderId: staffOrder, amountCents: 500, createdAgo: '41 hours' },
        [{ kind: 'PARTIAL_REFUND', paymentIntentId: staffPi, amountCents: 500, status: 'AWAITING_APPROVAL' }],
      );
      await sweep();
      await sweep();
      expect(await open(`refund-sla40:${young.requestId}`)).toEqual([]);
      expect(await open(`refund-sla40:${staff.requestId}`)).toEqual([]);
      const tickets = await open(`refund-sla40:${breached.requestId}`);
      expect(tickets).toHaveLength(1);
      expect(tickets[0]).toMatchObject({ priority: 'P1', category: 'SYSTEM_REFUND_PENDING_SLA_BREACH' });
      expect(JSON.stringify(tickets[0]?.summary_struct)).not.toMatch(/@/);
      // the 72 h page is a different, later key: nothing at 40 h
      expect(await open(`refund-overdue:${breached.requestId}`)).toEqual([]);
      await release(breached.requestId);
      expect(await open(`refund-sla40:${breached.requestId}`)).toEqual([]);
    });

    it('a requested deletion + an awaiting leg -> P0 BLOCKS_ERASURE (applicant_id set, deadline = first request + 1 month); +20 d -> D20 FOUNDER (control 19 d 23 h); the block cleared by approval closes both; the predicate equals the erasure gate', async () => {
      const { s, orderId } = await paid('lad-erase');
      const seeded = seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
        { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
      ]);
      await sweep();
      expect(await open(`refund-erasure:${s.applicantId}`)).toEqual([]); // no deletion requested: not blocking anyone
      const del = await call(h, 'DELETE', '/api/v1/account', {
        token: s.accessToken,
        body: { confirm: true },
      });
      expect(del.body).toMatchObject({ detail: 'SETTLEMENT_IN_FLIGHT' }); // blocked by the awaiting leg ...
      await sweep();
      const [blocked] = await open(`refund-erasure:${s.applicantId}`); // ... and listed by the sweep
      expect(blocked).toMatchObject({ priority: 'P0', applicant_id: s.applicantId });
      expect(blocked?.summary_struct).toMatchObject({ requestIds: [seeded.requestId] });
      expect(await open(`refund-erasure-d20:${s.applicantId}`)).toEqual([]);
      adminSql(
        `UPDATE identity.applicant SET first_deletion_requested_at = now() - interval '19 days 23 hours' WHERE id = '${s.applicantId}'`,
      );
      await sweep();
      expect(await open(`refund-erasure-d20:${s.applicantId}`)).toEqual([]);
      adminSql(
        `UPDATE identity.applicant SET first_deletion_requested_at = now() - interval '20 days' WHERE id = '${s.applicantId}'`,
      );
      await sweep();
      expect(await open(`refund-erasure-d20:${s.applicantId}`)).toMatchObject([
        { priority: 'P0', category: 'REFUND_BLOCKS_ERASURE_D20' },
      ]);
      await release(seeded.requestId); // approval closes both erasure tickets (no awaiting leg remains for the applicant)
      expect(await open(`refund-erasure:${s.applicantId}`)).toEqual([]);
      expect(await open(`refund-erasure-d20:${s.applicantId}`)).toEqual([]);
    });

    it.each([
      ['2027-01-31T10:00:00Z', '2027-02-28', 'lad-m28'],
      ['2028-01-31T10:00:00Z', '2028-02-29', 'lad-m29'],
      // CONTROL: a month with no clamp is a plain +1 month (a fixed 30-day constant would give 2027-03-02 for the first row)
      ['2027-03-15T10:00:00Z', '2027-04-15', 'lad-m15'],
    ])(
      '[M-3] the Art. 12(3) deadline is computed in SQL: %s + 1 calendar month = %s',
      async (first, expected, tag) => {
        const { s, orderId } = await paid(tag);
        seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
          { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
        ]);
        adminSql(
          `UPDATE identity.applicant SET first_deletion_requested_at = '${first}' WHERE id = '${s.applicantId}'`,
        );
        await sweep();
        const [blocked] = await open(`refund-erasure:${s.applicantId}`);
        expect(
          String((blocked?.summary_struct as { dsrDeadlineAt?: string }).dsrDeadlineAt).slice(0, 10),
        ).toBe(expected);
      },
    );
  });
});
