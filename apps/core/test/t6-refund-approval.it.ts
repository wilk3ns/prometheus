import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertOpsAdminSealedIn,
  connectAsOpsApi,
  connectAsRefundCli,
  pgErrorCode,
  runTx,
  type Database,
} from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { withRawLogin } from '../../../packages/db/test/raw-login.js';
import { captureEvents } from './support/voice-it.js';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { approvePendingRefunds, seedRefundObligations } from './support/refund-approval.js';
import {
  CommerceRunner,
  KyselyRefundApprover,
  ObligationWriter,
  RefundApprovalService,
  RefundApprovalStore,
  canApprove,
  refundApprovePayloadSha256,
} from '../src/modules/commerce/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * [T6-M-A3][FO-T6-1][TC-20 2][TC-21 B-1..B-11] The refund-approval gate on a real database: every cash or card refund is a request whose
 * obligations wait AWAITING_APPROVAL; only the SECURITY DEFINER approval functions release them; the approver is a real `ops_api_login`.
 */
const ids = createUuidV7Generator(systemClock);
const LOGIN_PASSWORD = (): string => {
  const file = join(process.env['SECRETS_DIR'] ?? `${REPO}.secrets`, 'ops_api_login_db_password');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'dev_ops_api_login';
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
  let approverDb: Database;
  let service: RefundApprovalService;
  let approver: KyselyRefundApprover;

  beforeAll(async () => {
    execFileSync(process.execPath, [`${REPO}scripts/db.mjs`, 'dev-roles'], {
      env: process.env,
      stdio: 'pipe',
    });
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    const conn = itConnection('app_core');
    approverDb = await connectAsRefundCli({
      host: conn.host,
      port: conn.port,
      database: conn.database,
      user: 'ops_api_login',
      password: LOGIN_PASSWORD(),
      applicationName: 'it-ops-api-login',
      // the concurrency IT really runs ten approvals at once: a pool of 5 queued half of them behind the 5 s connection timeout under load
      maxConnections: 12,
    });
    const runner = new CommerceRunner(approverDb, undefined, () => undefined, { driverPermits: 1 });
    approver = new KyselyRefundApprover(
      (work) => runner.ops(work),
      ids,
      new ObligationWriter(ids, () => undefined),
      new TicketIncidentSink(approverDb, ids),
    );
    service = new RefundApprovalService(approver, (obligationIds) => h.runtime.commerce.kick(obligationIds));
  });
  afterAll(async () => {
    await approverDb?.destroy();
    await h?.close();
  });
  const db = () => h.runtime.db;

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
  const cli = (requestId: string) =>
    service.approve(requestId, { kind: 'OPS_CLI', operator: 'finance.anna', ticketRef: 'OPS-7' });

  // ---- R1: the buyer's CARD_REFUND, end to end, on the real approver login ---------------------------------------------------

  it('[FO-T6-1][R1][M-6][B-1][B-5 ii] CARD_REFUND opens ONE request, legs AWAIT, no drive timer and no Stripe call before approval; the CLI approval on ops_api_login releases, arms and settles it; the ticket closes', async () => {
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

    const out = await cli(req.id);
    expect(out).toMatchObject({ kind: 'APPROVED' });
    const after = await request(req.id);
    expect(after).toMatchObject({
      status: 'APPROVED',
      approved_by_operator: 'finance.anna',
      ticket_ref: 'OPS-7',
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
    expect(await cli(req.id)).toMatchObject({ kind: 'APPROVED', newlyApproved: [] });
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
      expect(await cli(req.id)).toMatchObject({ kind: 'APPROVED' });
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
    expect(await cli(real.requestId)).toMatchObject({ kind: 'APPROVED' });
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
    }) =>
      sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
          VALUES (${over.id ?? randomUUID()}::uuid, ${over.dedupe}, ${over.kind ?? 'FULL_REFUND'}, ${over.orderId}::uuid, ${over.pi ?? null},
                  ${over.amount ?? null}, 'TEST', ${over.status ?? 'AWAITING_APPROVAL'}, ${over.requestId ?? null}::uuid)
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
      adminSql(
        `SET LOCAL ROLE ops_admin; SELECT commerce.approve_refund_request_cli('${rid}', 'testkit', 'OPS-1'); RESET ROLE`,
      );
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
      await sql`INSERT INTO commerce.refund_approval_request (id, group_key, category, order_id, amount_eur_cents)
                VALUES (${rid}::uuid, ${`ops:${rid}`}, 'OPS_MANUAL', ${orderId}::uuid, 500)`.execute(db());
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
      expect(await cli(a.requestId)).toMatchObject({ kind: 'APPROVED', newlyApproved: [id] });
      expect((await legs(a.requestId))[0]?.status).toBe('PENDING');
    });

    it('ops_admin cannot change ops_resolution or status of an AWAITING leg (REFUND_AWAITING_FROZEN); CONTROL: the same UPDATE on a MANUAL_PAYOUT_REQUIRED leg passes the refund guard', async () => {
      const a = await awaiting('ra-frozen');
      const id = a.obligationIds[0] ?? '';
      const f = await failure(
        runTx(
          approverDb,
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
            approverDb,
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
        approverDb,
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
      await cli(a.requestId);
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
    const adminUser = (role: string, cap: number | null, status = 'ACTIVE'): string => {
      const id = randomUUID();
      adminSql(
        `INSERT INTO ops.admin_user (id, email, display_name, role, status, refund_cap_eur_cents)
         VALUES ('${id}', '${role.toLowerCase()}.${id}@example.test', 'Test', '${role}', '${status}', ${cap === null ? 'NULL' : cap})`,
      );
      return id;
    };
    const challenge = (
      adminId: string,
      requestId: string,
      groupKey: string,
      amount: bigint | null,
      forAmount = amount,
    ): string => {
      const sha = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
      const payload = refundApprovePayloadSha256({ requestId, groupKey, amountCents: forAmount });
      adminSql(
        `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
         VALUES ('${sha}', '${adminId}', 'STEP_UP', 'REFUND_APPROVE', '${payload}', now() + interval '60 seconds')`,
      );
      void amount;
      return sha;
    };
    const admin = (id: string, role: string, sha: string) =>
      ({
        kind: 'ADMIN',
        adminUserId: id,
        adminRole: role,
        stepUpChallengeSha256: sha,
        reason: 'it approval',
        ipHmac: 'a'.repeat(64),
      }) as const;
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
      const fa = adminUser('FINANCE_ANALYST', 1_000_000);
      expect(
        await service.approve(
          r.requestId,
          admin(fa, 'FINANCE_ANALYST', challenge(fa, r.requestId, r.groupKey, 100n)),
        ),
      ).toEqual({
        kind: 'REFUSED',
        code: 'CAP_EXCEEDED',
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
      const sa = adminUser('SUPER_ADMIN', null);
      const unknown = await integrity('rb-sa-null', null);
      const out = await service.approve(
        unknown.requestId,
        admin(sa, 'SUPER_ADMIN', challenge(sa, unknown.requestId, unknown.groupKey, null)),
      );
      expect(out).toMatchObject({ kind: 'APPROVED' });
      expect(
        canApprove({ role: 'SUPER_ADMIN', capCents: null, amountCents: null, hasFullRefundLeg: true }),
      ).toBe(true);
    });

    it('[B-4] a capped FINANCE_ANALYST approves a PARTIAL OPS_MANUAL request within the cap; over the cap or with a NULL cap -> CAP_EXCEEDED; STUDENT_SUPPORT and a SUSPENDED admin -> ROLE', async () => {
      const o = await paid('rb-ops');
      const seeded = seedRefundObligations({ category: 'OPS_MANUAL', orderId: o.orderId }, [
        {
          kind: 'PARTIAL_REFUND',
          paymentIntentId: o.intentId,
          amountCents: 5_000,
          status: 'AWAITING_APPROVAL',
        },
      ]);
      const gk = `ops:${seeded.requestId}`;
      const low = adminUser('FINANCE_ANALYST', 4_999);
      const none = adminUser('FINANCE_ANALYST', null);
      const ok = adminUser('FINANCE_ANALYST', 5_000);
      const support = adminUser('STUDENT_SUPPORT', 10_000_000);
      const suspended = adminUser('SUPER_ADMIN', null, 'SUSPENDED');
      for (const [id, role, code] of [
        [low, 'FINANCE_ANALYST', 'CAP_EXCEEDED'],
        [none, 'FINANCE_ANALYST', 'CAP_EXCEEDED'],
        [support, 'STUDENT_SUPPORT', 'ROLE'],
        [suspended, 'SUPER_ADMIN', 'ROLE'],
      ] as const)
        expect(
          await service.approve(
            seeded.requestId,
            admin(id, role, challenge(id, seeded.requestId, gk, 5_000n)),
          ),
        ).toEqual({ kind: 'REFUSED', code });
      expect(
        await service.approve(
          seeded.requestId,
          admin(ok, 'FINANCE_ANALYST', challenge(ok, seeded.requestId, gk, 5_000n)),
        ),
      ).toMatchObject({ kind: 'APPROVED' });
      expect((await request(seeded.requestId)).approver_role).toBe('FINANCE_ANALYST');
    });

    it('[B-5 i] ADMIN on ops_api_login: consumes the bound challenge, releases, arms one drive timer per leg, writes the audit row; a consumed or other-amount challenge is STEP_UP_INVALID / STEP_UP_MISSING', async () => {
      const r = await integrity('rb-admin', 4_000);
      const sa = adminUser('SUPER_ADMIN', null);
      const wrongAmount = challenge(sa, r.requestId, r.groupKey, 4_000n, 4_001n);
      expect(await service.approve(r.requestId, admin(sa, 'SUPER_ADMIN', wrongAmount))).toEqual({
        kind: 'STEP_UP_INVALID',
      }); // the hash binds the request's real amount
      const good = challenge(sa, r.requestId, r.groupKey, 4_000n);
      const out = await service.approve(r.requestId, admin(sa, 'SUPER_ADMIN', good));
      expect(out).toMatchObject({ kind: 'APPROVED', newlyApproved: r.obligationIds });
      expect(await driveTimers(r.obligationIds)).toBe(1);
      const audit = adminSql(
        `SELECT action || ':' || target_id || ':' || step_up_challenge_sha256 FROM ops.admin_audit_log WHERE target_id = '${r.requestId}'`,
      );
      expect(audit).toBe(`REFUND_APPROVE:${r.requestId}:${good}`);
      expect((await request(r.requestId)).step_up_challenge_sha256).toBe(good);
      // a replayed challenge on an already approved request answers APPROVED before any consumption
      expect(await service.approve(r.requestId, admin(sa, 'SUPER_ADMIN', good))).toMatchObject({
        kind: 'APPROVED',
        newlyApproved: [],
      });
      // the function itself: a challenge consumed in an EARLIER transaction is STEP_UP_MISSING (the SQL authority)
      const r2 = await integrity('rb-admin2', 100);
      const early = challenge(sa, r2.requestId, r2.groupKey, 100n);
      adminSql(
        `UPDATE ops.admin_webauthn_challenge SET consumed_at = now() - interval '5 seconds' WHERE challenge_sha256 = '${early}'`,
      );
      const f = await failure(
        runTx(approverDb, 'COMMERCE', (trx) =>
          sql`SELECT * FROM commerce.approve_refund_request(${r2.requestId}::uuid, ${sa}::uuid, ${early}::bpchar)`.execute(
            trx,
          ),
        ),
      );
      expect(f).toMatchObject({ code: '42501', message: 'REFUND_APPROVAL_STEP_UP_MISSING' });
    });

    it('[MA3B-C1 deviation 1] the ADMIN door and the CLI door leave IDENTICAL request, leg, timer and ticket states from the same seed (ADMIN is not in the t14 operation set); CONTROL: an unapproved request differs', async () => {
      const viaCli = await integrity('diff-cli', 4_000);
      const viaAdmin = await integrity('diff-admin', 4_000);
      const untouched = await integrity('diff-none', 4_000);
      const sa = adminUser('SUPER_ADMIN', null);
      expect(await cli(viaCli.requestId)).toMatchObject({ kind: 'APPROVED' });
      expect(
        await service.approve(
          viaAdmin.requestId,
          admin(sa, 'SUPER_ADMIN', challenge(sa, viaAdmin.requestId, viaAdmin.groupKey, 4_000n)),
        ),
      ).toMatchObject({ kind: 'APPROVED' });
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
      const cliShape = await shape(viaCli);
      expect(cliShape).toMatchObject({
        request: { status: 'APPROVED', decided: true },
        driveTimers: 1,
        openTickets: 0,
      });
      expect(await shape(viaAdmin)).toEqual(cliShape);
      expect(await shape(untouched)).not.toEqual(cliShape); // the failing control: the comparison can see a difference
    });

    it('[B-5 iii-vi][M-5] controls on the real logins: the CLI function without SET ROLE, app_core, ops_admin and ops_local are all refused', async () => {
      const r = await integrity('rb-ctl', 100);
      const sa = adminUser('SUPER_ADMIN', null);
      const argsAdmin = sql`SELECT * FROM commerce.approve_refund_request(${r.requestId}::uuid, ${sa}::uuid, ${'0'.repeat(64)}::bpchar)`;
      // (iii) the login holds ops_admin only through SET ROLE: the bare call is 42501
      expect(
        (
          await failure(
            runTx(approverDb, 'COMMERCE', (trx) =>
              sql`SELECT * FROM commerce.approve_refund_request_cli(${r.requestId}::uuid, 'finance.anna', 'OPS-1')`.execute(
                trx,
              ),
            ),
          )
        ).code,
      ).toBe('42501');
      // (iv) app_core cannot call the admin function, (v) neither can ops_admin
      expect((await failure(argsAdmin.execute(db()))).code).toBe('42501');
      expect(
        (
          await failure(
            runTx(approverDb, 'COMMERCE', (trx) => argsAdmin.execute(trx), { localRole: 'ops_admin' }),
          )
        ).code,
      ).toBe('42501');
      // (vi) ops_local reaches the CLI function (SET ROLE ops_admin) but cannot arm: it has no inherited privileges
      expect(await driveTimers(r.obligationIds)).toBe(0);
      expect(
        adminSql(
          "SELECT pg_has_role('ops_local', 'ops_admin', 'USAGE') || ',' || has_table_privilege('ops_local', 'apps.due_timer', 'INSERT')",
        ),
      ).toBe('false,false');
      // the login memberships are exactly the F-04 shape (SET FALSE, INHERIT TRUE) and ops_admin is SET-only
      expect(
        adminSql(
          `SELECT string_agg(r.rolname || ':' || m.inherit_option || ':' || m.set_option, ',' ORDER BY r.rolname) FROM pg_auth_members m
             JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'ops_api_login'`,
        ),
      ).toBe('app_core:true:false,ops_admin:false:true,ops_api:true:false');
      expect(await request(r.requestId)).toMatchObject({ status: 'PENDING_APPROVAL' });
    });

    it('[M-A3a-5] the CLI login connects through connectAsRefundCli only: connectAsOpsApi (ops_admin ABSENT) refuses it, and the sealed-ops_admin boot check names the dev logins', async () => {
      const conn = itConnection('app_core');
      await expect(
        connectAsOpsApi({
          host: conn.host,
          port: conn.port,
          database: conn.database,
          user: 'ops_api_login',
          password: LOGIN_PASSWORD(),
        }),
      ).rejects.toThrow(/must not be a member of ops_admin/);
      await expect(assertOpsAdminSealedIn(db())).rejects.toThrow(/ops_api_login/);
    });

    it('[B-5][T-concurrent] ten simultaneous approvals (CLI and ADMIN mixed) release each leg exactly once: one newly_approved set, one drive timer per leg', async () => {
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
      const sa = adminUser('SUPER_ADMIN', null);
      const gk = `ops:${seeded.requestId}`;
      // the five step-up challenges first (each is a synchronous `docker exec`), then the pool is warmed to its 12 connections: the burst
      // must race on the REQUEST, not on how fast Docker accepts twelve new logins inside the pool's 5 s connect timeout
      const challenges = Array.from({ length: 5 }, () => challenge(sa, seeded.requestId, gk, 300n));
      await Promise.all(Array.from({ length: 12 }, () => sql`SELECT 1`.execute(approverDb)));
      const outs = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          i % 2 === 0
            ? cli(seeded.requestId)
            : service.approve(seeded.requestId, admin(sa, 'SUPER_ADMIN', challenges[(i - 1) / 2] ?? '')),
        ),
      );
      const first = outs.filter((x) => x.kind === 'APPROVED' && x.newlyApproved.length > 0);
      expect(first).toHaveLength(1);
      expect(outs.filter((x) => x.kind === 'APPROVED')).toHaveLength(10);
      expect(await driveTimers(seeded.obligationIds)).toBe(2);
      const after = await legs(seeded.requestId);
      expect(after.every((l) => l.released_at !== null && l.status !== 'AWAITING_APPROVAL')).toBe(true);
      // [L-3] the WORM audit row records the approval that happened: ONE row when an ADMIN won, none when the CLI won; never one per loser
      const winner = await request(seeded.requestId);
      expect(
        adminSql(
          `SELECT count(*) FROM ops.admin_audit_log WHERE action = 'REFUND_APPROVE' AND target_id = '${seeded.requestId}'`,
        ),
      ).toBe(winner.step_up_challenge_sha256 === null ? '0' : '1');
    });

    it('[L-3] an ADMIN approval of a request with NO legs still writes its audit row; CONTROL: the idempotent repeat writes none', async () => {
      const o = await paid('rb-zero');
      const seeded = seedRefundObligations(
        { category: 'OPS_MANUAL', orderId: o.orderId, amountCents: 300 },
        [],
      );
      const sa = adminUser('SUPER_ADMIN', null);
      const gk = `ops:${seeded.requestId}`;
      const first = await service.approve(
        seeded.requestId,
        admin(sa, 'SUPER_ADMIN', challenge(sa, seeded.requestId, gk, 300n)),
      );
      expect(first).toMatchObject({ kind: 'APPROVED', newlyApproved: [] });
      const rows = () =>
        adminSql(
          `SELECT count(*) FROM ops.admin_audit_log WHERE action = 'REFUND_APPROVE' AND target_id = '${seeded.requestId}'`,
        );
      expect(rows()).toBe('1');
      await service.approve(
        seeded.requestId,
        admin(sa, 'SUPER_ADMIN', challenge(sa, seeded.requestId, gk, 300n)),
      );
      expect(rows()).toBe('1');
    });
  });

  // ---- R5: an order FAILED after a charge ------------------------------------------------------------------------------------

  it('[R5][TC-20 2.10 t7] a price-MISMATCH payment FAILS the order and opens a PAYMENT_INTEGRITY request with a P0 ticket (amount = the vendor charge); the credits stay RESERVED, the healer neither heals nor pages while it waits; a second ORDER_PAID for the intent is DONE; nothing is sent until approval', async () => {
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
    expect(await cli(req.id)).toMatchObject({ kind: 'APPROVED' });
    await c.settle();
    expect(c.fake().refunds.slice(mark)).toHaveLength(1);
    expect((await c.heads(s.applicantId)).map((x) => x.status)).toEqual(['AVAILABLE']); // released on refund success, as before
  }, 60_000);

  it('[B-5 vi] the dev ops_local login (member of ops_admin, nothing inherited) can run the CLI function after SET ROLE but cannot arm the timer: 42501 on the insert', async () => {
    const o = await paid('ra-opslocal');
    const seeded = seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId: o.orderId }, [
      { kind: 'FULL_REFUND', paymentIntentId: pi(), status: 'AWAITING_APPROVAL' },
    ]);
    const password = (() => {
      const file = join(process.env['SECRETS_DIR'] ?? `${REPO}.secrets`, 'ops_local_db_password');
      return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'dev_ops_local';
    })();
    const attempt = await withRawLogin({ user: 'ops_local', password }, async (session) => {
      await session.query('BEGIN');
      try {
        await session.query('SET LOCAL ROLE ops_admin');
        await session.query(
          `SELECT * FROM commerce.approve_refund_request_cli('${seeded.requestId}', 'finance.anna', 'OPS-9')`,
        );
        await session.query('RESET ROLE');
        await session.query(
          `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at)
           VALUES (gen_random_uuid(), 'COMMERCE_DRIVE', 'drive:${seeded.obligationIds[0]}', '${seeded.obligationIds[0]}', '{}', now())`,
        );
        return 'ARMED';
      } catch (e) {
        return (e as { code?: string }).code ?? 'ERROR';
      } finally {
        await session.query('ROLLBACK');
      }
    });
    expect(attempt).toBe('42501');
    expect((await request(seeded.requestId)).status).toBe('PENDING_APPROVAL'); // rolled back with it
  });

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
      reasonCode: 'TEST',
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
      await cli(stale.requestId);
      expect(await open(`refund-stale20:${stale.requestId}`)).toEqual([]);
      expect(await open(`refund-overdue:${stale.requestId}`)).toEqual([]);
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
      await cli(seeded.requestId); // approval closes both erasure tickets (no awaiting leg remains for the applicant)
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
