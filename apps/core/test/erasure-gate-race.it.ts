import { seedRefundObligations } from './support/refund-approval.js';
import { parkedOrDone } from './support/lock-wait.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { runTx } from '@prometheus/db';
import { KyselyIdentityStore } from '../src/modules/identity/index.js';
import type * as Locks from '../src/modules/commerce/infra/locks.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * Test doubles for two NAMED production primitives (consult-4 TQ1: no production toggles). `lockAllOrdersOf` is the
 * "every order FOR UPDATE" step of D3b: a test can run a hook right after L1, or swap the step for a no-op (the control
 * "orders not locked").
 */
const lockDouble = vi.hoisted(() => ({
  skipOrderLocks: false,
  skipApplicantLock: false,
  afterL1: undefined as undefined | ((trx: unknown) => Promise<void>),
  beforeL1: undefined as undefined | (() => Promise<void>),
}));

vi.mock('../src/modules/commerce/infra/locks.js', async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  return {
    ...real,
    lockApplicant: async (...a: Parameters<typeof real.lockApplicant>) => {
      if (lockDouble.beforeL1 !== undefined) await lockDouble.beforeL1();
      return lockDouble.skipApplicantLock ? true : real.lockApplicant(...a);
    },
    lockAllOrdersOf: async (...a: Parameters<typeof real.lockAllOrdersOf>) => {
      if (lockDouble.afterL1 !== undefined) await lockDouble.afterL1(a[0]);
      return lockDouble.skipOrderLocks ? 0 : real.lockAllOrdersOf(...a);
    },
  };
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const MIN = 60_000;

describe('[T4-G6][U-2][I12][I13][R-9] the erasure is atomic with its payment predicate (D1 -> D2 -> D3a -> hooks -> D3b)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    lockDouble.skipOrderLocks = false;
    lockDouble.skipApplicantLock = false;
    lockDouble.afterL1 = undefined;
    lockDouble.beforeL1 = undefined;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const eraser = () => h.runtime.commerce.eraser;
  const identity = () => new KyselyIdentityStore(db(), createUuidV7Generator(systemClock));
  const erase = (applicantId: string) =>
    eraser().finalize(applicantId, (trx) => identity().eraseIn(trx, applicantId));
  const del = (s: Session) =>
    call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });

  const applicantExists = async (id: string) =>
    (await db().selectFrom('identity.applicant').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;
  const quotesOf = async (id: string) =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM commerce.quote WHERE applicant_id = ${id}::uuid`.execute(db())
      ).rows[0]?.n,
    );
  /** A PAID account: one order, settled. */
  const paidAccount = async (tag: string) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await c.pay(intentId);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('PAID');
    return { s, orderId };
  };
  const seedObligation = (
    orderId: string,
    kind: string,
    status: string,
    over: { readonly dispute?: string; readonly age?: string } = {},
  ) =>
    kind === 'FULL_REFUND'
      ? seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
          {
            kind: 'FULL_REFUND',
            paymentIntentId: `pi_testkit_${randomUUID().replaceAll('-', '')}`,
            status: status as 'MANUAL_PAYOUT_REQUIRED',
            after: { created_at: `now() - interval '${over.age ?? '0 days'}'` },
          },
        ])
      : adminSql(
          `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, created_at)
       VALUES ('${randomUUID()}', '${kind}:${randomUUID()}', '${kind}', '${orderId}', 'TEST', '${status}',
               ${over.dispute === undefined ? 'NULL' : `'${over.dispute}'`}, now() - interval '${over.age ?? '0 days'}')`,
        );

  // ---- happy path and the data it leaves ---------------------------------------------------------------------

  it('[G6][NEW-2][R-12] a PAID account is erased atomically: 0 applicant, 0 plaintext PII on the order, credits ended, accounting kept', async () => {
    const { s, orderId } = await paidAccount('erase-paid');
    await c.earn(s.applicantId, 'SWAP_CREDIT', 1500);
    // a minor's order carries guardian data on the order row (NEW-2); the CHECK admits NULLs only with the applicant gone
    adminSql(
      `UPDATE commerce."order" SET requires_guardian = true, guardian_name = 'Guardian Name', guardian_email = 'guardian@example.test' WHERE id = '${orderId}'`,
    );
    const before = await c.orderRow(orderId);
    expect(before.payer_email ?? before.guardian_email).not.toBeNull();
    const out = await del(s);
    expect(out.status, JSON.stringify(out.body)).toBe(204);
    expect(await applicantExists(s.applicantId)).toBe(false);
    const after = await c.orderRow(orderId);
    expect(after).toMatchObject({
      applicant_id: null,
      guardian_name: null,
      guardian_email: null,
      payer_email: null,
      status: 'PAID',
      gross_eur_cents: before.gross_eur_cents,
      vat_eur_cents: before.vat_eur_cents,
    });
    const ledger = await sql<{ status: string }>`
      SELECT status FROM commerce.credit_head WHERE applicant_id = ${s.applicantId}::uuid`.execute(db());
    expect(ledger.rows.length).toBeGreaterThan(0);
    expect(ledger.rows.every((r) => ['EXPIRED', 'CLAWED_BACK', 'CONSUMED'].includes(r.status))).toBe(true);
  });

  it('[G6] an account without commerce history is erased and leaves no quote behind', async () => {
    const s = await c.buyer('erase-clean');
    await c.quoteOk(s, [cat.t2, cat.t3]);
    expect(await quotesOf(s.applicantId)).toBeGreaterThan(0);
    expect((await del(s)).status).toBe(204);
    expect(await applicantExists(s.applicantId)).toBe(false);
    expect(await quotesOf(s.applicantId)).toBe(0);
  });

  it('[F-4] the quote cleanup of D1 runs OUTSIDE L0: it completes while another transaction holds the mutex', async () => {
    const s = await c.buyer('quote-outside-l0');
    await c.quoteOk(s, [cat.t2, cat.t3]);
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const holder = h.runtime.commerce.runner.ops(async () => {
      held();
      await releaseP;
    });
    await heldP;
    try {
      await eraser().prepare(s.applicantId); // no open order: nothing here needs L0
      expect(await quotesOf(s.applicantId)).toBe(0);
    } finally {
      release();
      await holder;
    }
  });

  // ---- the three blocks (D3a / D3b) -----------------------------------------------------------------------------

  it('[NEW-6][M-i] an unresolved card dispute younger than 120 d blocks with its COPY-U1 key; resolved, or older than 120 d, it does not', async () => {
    const open = await paidAccount('blk-dispute');
    seedObligation(open.orderId, 'DISPUTE', 'SUCCEEDED', { dispute: 'needs_response' });
    const events = captureEvents();
    try {
      const r = await del(open.s);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body).toMatchObject({
        code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
        detail: 'OPEN_PAYMENT_DISPUTE',
        notice_copy_key: 'account.delete.blocked_dispute',
      });
      expect(events.named('ACCOUNT_DELETE_BLOCKED_DISPUTE')).toHaveLength(1);
    } finally {
      events.restore();
    }
    expect(await applicantExists(open.s.applicantId)).toBe(true);
    expect((await c.orderRow(open.orderId)).applicant_id).toBe(open.s.applicantId);
    // the dispute is closed: the stale flag is withdrawn (D-CLEAR) and the next attempt erases
    adminSql(
      `UPDATE commerce.settlement_obligation SET dispute_status = 'warning_closed' WHERE order_id = '${open.orderId}' AND kind = 'DISPUTE'`,
    );
    await h.runtime.commerce.audit.run(new Date(Date.now() + 11 * MIN));
    expect((await del(open.s)).status).toBe(204);

    const old = await paidAccount('blk-dispute-old');
    seedObligation(old.orderId, 'DISPUTE', 'SUCCEEDED', { dispute: 'needs_response', age: '121 days' });
    expect((await del(old.s)).status).toBe(204);
  });

  it('[M-k][Counsel #4] a refund still owed blocks (P0 + copy key), starts the sticky DSR clock, escalates from day 20 once a day, and the paused erasure is executed once it is paid (U-T4-1)', async () => {
    const { s, orderId } = await paidAccount('blk-manual');
    seedObligation(orderId, 'FULL_REFUND', 'MANUAL_PAYOUT_REQUIRED');
    const events = captureEvents();
    try {
      const r = await del(s);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body).toMatchObject({
        detail: 'MANUAL_REFUND_PENDING',
        notice_copy_key: 'account.delete.blocked_manual_refund',
      });
      expect(events.named('ACCOUNT_DELETE_BLOCKED_MANUAL_REFUND')).toContainEqual(
        expect.objectContaining({ severity: 'P0', applicantId: s.applicantId }),
      );
      const row = () =>
        db()
          .selectFrom('identity.applicant')
          .select(['deletion_requested_at', 'first_deletion_requested_at'])
          .where('id', '=', s.applicantId)
          .executeTakeFirstOrThrow();
      const first = (await row()).first_deletion_requested_at;
      expect(first).not.toBeNull();
      // D-CLEAR withdraws the stale flag, the sticky clock stays while the refund is owed
      await h.runtime.commerce.audit.run(new Date(Date.now() + 11 * MIN));
      expect(await row()).toMatchObject({ deletion_requested_at: null, first_deletion_requested_at: first });
      // a second refusal does not restart the clock
      expect((await del(s)).status).toBe(409);
      expect((await row()).first_deletion_requested_at).toEqual(first);
      // day 20: a P0 per UTC day, not per sweep
      // the instant is stamped from the SAME clock the audit reads (the application's): `now() - 21 days` on the database clock made 20.99999 days of a 21-day-old request whenever the two clocks differed by a few ms
      const day = new Date();
      adminSql(
        `UPDATE identity.applicant SET first_deletion_requested_at = '${new Date(day.getTime() - 21 * 24 * 3_600_000).toISOString()}'::timestamptz WHERE id = '${s.applicantId}'`,
      );
      await h.runtime.commerce.audit.run(day);
      await h.runtime.commerce.audit.run(day);
      const esc = events
        .named('ACCOUNT_DELETE_DSR_ESCALATION')
        .filter((e) => e['applicantId'] === s.applicantId);
      expect(esc).toHaveLength(1);
      expect(esc[0]).toMatchObject({ severity: 'P0', daysSinceFirstRequest: 21 });
    } finally {
      events.restore();
    }
    // the payer is repaid: U-T4-1 (superseding the T4 "clock resets"): the audit leaves the clock alone and the 60 s sweep
    // EXECUTES the paused erasure itself, so the data subject never has to ask a second time
    adminSql(
      `UPDATE commerce.settlement_obligation SET status = 'SUCCEEDED' WHERE order_id = '${orderId}' AND kind = 'FULL_REFUND'`,
    );
    await h.runtime.commerce.audit.run(new Date());
    expect(
      (
        await db()
          .selectFrom('identity.applicant')
          .select('first_deletion_requested_at')
          .where('id', '=', s.applicantId)
          .executeTakeFirstOrThrow()
      ).first_deletion_requested_at,
    ).not.toBeNull();
    expect((await h.runtime.profile.autoErasePending()).failed).toBe(0);
    expect(
      await db().selectFrom('identity.applicant').select('id').where('id', '=', s.applicantId).execute(),
    ).toEqual([]);
  });

  it('[R-9] an open obligation (RECORD_VAT_EVIDENCE included) blocks with Retry-After 900 until it settles', async () => {
    const { s, orderId } = await paidAccount('blk-inflight');
    seedObligation(orderId, 'RECORD_VAT_EVIDENCE', 'PENDING');
    const r = await del(s);
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body['detail']).toBe('SETTLEMENT_IN_FLIGHT');
    expect(r.headers.get('retry-after')).toBe('900');
    expect(await applicantExists(s.applicantId)).toBe(true);
    adminSql(
      `UPDATE commerce.settlement_obligation SET status = 'SUCCEEDED' WHERE order_id = '${orderId}' AND kind = 'RECORD_VAT_EVIDENCE'`,
    );
    expect((await del(s)).status).toBe(204);
  });

  it('[M-5] DELETE /account is limited to 5 per 15 minutes per applicant', async () => {
    const { s, orderId } = await paidAccount('rate');
    seedObligation(orderId, 'DISPUTE', 'SUCCEEDED', { dispute: 'under_review' });
    for (let i = 0; i < 5; i += 1) expect((await del(s)).status).toBe(409);
    const sixth = await del(s);
    expect(sixth.status).toBe(429);
    expect(sixth.body['code']).toBe('RATE_LIMITED');
  });

  // ---- I12: no commerce write between D1 and the clear ------------------------------------------------------------

  /** The refusal of T-CREATE for an account whose erasure was requested: exactly this status and code. */
  const expectRefused = (r: { status: number; body: Record<string, unknown> }) => {
    expect({ status: r.status, code: r.body['code'] }, JSON.stringify(r.body)).toEqual({
      status: 409,
      code: 'STATE_CONFLICT',
    });
  };
  /** D1 as an open transaction (the flag is stamped but not yet visible to anybody else). */
  const openD1 = async (applicantId: string) => {
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const done = runTx(db(), 'DEFAULT', async (trx) => {
      await sql`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = ${applicantId}::uuid`.execute(
        trx,
      );
      held();
      await releaseP;
    });
    await heldP;
    return { release, done };
  };

  /**
   * One order create behind an open D1, following the create's own lock requests instead of a clock. A create that parks on L1 asks again only after it gave up on D1's row lock, so no order exists
   * at its SECOND request: D1 commits there. A create that does not take L1 asks again from its next transaction, with the order already committed behind the still open D1.
   */
  const orderBehindOpenD1 = async (s: Session, quoteId: unknown, d1: Awaited<ReturnType<typeof openD1>>) => {
    let requests = 0;
    let ordersAtSecondRequest: number | undefined;
    lockDouble.beforeL1 = async () => {
      requests += 1;
      if (requests === 2) {
        ordersAtSecondRequest = await ordersOf(s.applicantId);
        // nothing created: this request is the retry, D1 may commit now. An order already there: D1 stays open until the create has answered
        if (ordersAtSecondRequest === 0) {
          d1.release();
          await d1.done;
        }
      }
    };
    try {
      const response = await c.order(s, quoteId);
      return { response, ordersAtSecondRequest };
    } finally {
      lockDouble.beforeL1 = undefined;
      d1.release();
      await d1.done;
    }
  };

  it('[I12] D1 first: T-CREATE behind a committed D1, and behind an UNCOMMITTED D1 (it parks on L1), is refused 409 STATE_CONFLICT', async () => {
    const a = await c.buyer('i12-after');
    const qa = await c.quoteOk(a, [cat.t2, cat.t3]);
    await sql`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = ${a.applicantId}::uuid`.execute(
      db(),
    );
    expectRefused(await c.order(a, qa['quote_id']));
    expect(await ordersOf(a.applicantId)).toBe(0);

    const b = await c.buyer('i12-behind');
    const qb = await c.quoteOk(b, [cat.t2, cat.t3]);
    const d1 = await openD1(b.applicantId);
    const behind = await orderBehindOpenD1(b, qb['quote_id'], d1);
    expect(
      behind.ordersAtSecondRequest,
      'T-CREATE must be parked on L1: it asked again with nothing created',
    ).toBe(0);
    expectRefused(behind.response);
    expect(await ordersOf(b.applicantId)).toBe(0);
  });

  /**
   * D1 against a stand-in for the order transaction. `takesL1` is what T-CREATE does; the answer follows the database's lock state:
   * did D1 park behind the in-flight transaction, or finish while it was still open?
   */
  const d1AgainstOpenCreate = async (applicantId: string, takesL1: boolean) => {
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const createTx = runTx(db(), 'DEFAULT', async (trx) => {
      await sql`SELECT 1 FROM identity.applicant WHERE id = ${applicantId}::uuid ${sql.raw(takesL1 ? 'FOR NO KEY UPDATE' : '')}`.execute(
        trx,
      );
      held();
      await releaseP;
    });
    await heldP;
    const d1 = eraser().prepare(applicantId);
    const seen = await parkedOrDone(db(), d1);
    release();
    await createTx;
    await d1;
    return seen;
  };

  it('[I12] T-CREATE first: D1 waits for the L1 the order transaction holds, so the order is created BEFORE the flag and D2 will close it; afterwards T-CREATE is refused', async () => {
    const s = await c.buyer('i12-first');
    await c.quoteOk(s, [cat.t2, cat.t3]);
    expect(
      await d1AgainstOpenCreate(s.applicantId, true),
      'D1 must wait behind the L1 of the in-flight T-CREATE',
    ).toBe('PARKED');
    // D1's quote cleanup removed the old quote; quotes stay allowed while flagged (M-k), orders do not
    const fresh = await c.quoteOk(s, [cat.t2, cat.t3]);
    expectRefused(await c.order(s, fresh['quote_id']));
    expect(await ordersOf(s.applicantId)).toBe(0);
  });

  it('[I12][control] without that L1 D1 finishes while the order transaction is still open (the order would land behind the flag)', async () => {
    const s = await c.buyer('i12-first-mutant');
    expect(await d1AgainstOpenCreate(s.applicantId, false)).toBe('DONE');
  });

  it('[I12][control] with L1 removed from T-CREATE (lockApplicant no-op) an order IS created behind an uncommitted D1 (the invariant breaks)', async () => {
    const s = await c.buyer('i12-mutant');
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const d1 = await openD1(s.applicantId);
    lockDouble.skipApplicantLock = true;
    let behind;
    try {
      behind = await orderBehindOpenD1(s, q['quote_id'], d1);
    } finally {
      lockDouble.skipApplicantLock = false;
    }
    // the same run as above: never parked, so the order was already committed while D1 was open
    expect(behind.ordersAtSecondRequest).toBe(1);
    expect(behind.response.status, JSON.stringify(behind.response.body)).toBe(201);
    expect(await ordersOf(s.applicantId)).toBe(1);
  });
  const ordersOf = async (applicantId: string) =>
    Number(
      (
        await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM commerce."order" WHERE applicant_id = ${applicantId}::uuid`.execute(db())
      ).rows[0]?.n,
    );

  // ---- I13: U-2 commits only with no in-flight settlement (D3b locks every order BEFORE the predicate) ------------------

  /** A T-EVENT shaped writer: inserts a dispute obligation for the order (FK -> KEY SHARE on the order) and keeps its transaction open. */
  const openDisputeWriter = async (orderId: string) => {
    let inserted!: () => void;
    const insertedP = new Promise<void>((r) => (inserted = r));
    let commit!: () => void;
    const commitP = new Promise<void>((r) => (commit = r));
    const done = runTx(db(), 'DEFAULT', async (trx) => {
      await sql`INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status)
                VALUES (${randomUUID()}::uuid, ${`DISPUTE:${randomUUID()}`}, 'DISPUTE', ${orderId}::uuid, 'DISPUTE_OPENED', 'PENDING', 'needs_response')`.execute(
        trx,
      );
      inserted();
      await commitP;
    });
    await insertedP;
    return { commit, done };
  };
  const disputeOnErasedOrder = async (orderId: string) =>
    Number(
      (
        await sql<{ n: string }>`
          SELECT count(*) AS n FROM commerce.settlement_obligation so JOIN commerce."order" o ON o.id = so.order_id
           WHERE o.id = ${orderId}::uuid AND o.applicant_id IS NULL AND so.kind = 'DISPUTE' AND so.status = 'PENDING'`.execute(
          db(),
        )
      ).rows[0]?.n,
    );

  it('[I13] a dispute racing D3b: D3b waits for the writer (order FOR UPDATE), then SEES it and refuses; nothing is erased', async () => {
    const { s, orderId } = await paidAccount('i13-real');
    const writer = await openDisputeWriter(orderId);
    await eraser().prepare(s.applicantId); // D1 + D3a: the uncommitted dispute is not visible yet
    // no clock: D3b waits for an order 200 ms, then retries. The writer commits when the retry begins, so the first attempt can only have given up on the writer's lock
    let attempts = 0;
    lockDouble.afterL1 = async () => {
      attempts += 1;
      if (attempts === 2) {
        writer.commit();
        await writer.done;
      }
    };
    try {
      await expect(erase(s.applicantId)).rejects.toMatchObject({
        code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
        detail: 'OPEN_PAYMENT_DISPUTE',
      });
    } finally {
      lockDouble.afterL1 = undefined;
      writer.commit();
      await writer.done;
    }
    expect(attempts, 'D3b must be parked on the order lock').toBe(2);
    expect(await applicantExists(s.applicantId)).toBe(true);
    expect((await c.orderRow(orderId)).applicant_id).toBe(s.applicantId);
  });

  it('[I13][control] with the order locks removed D3b does not wait, erases, and the dispute lands on an erased account (the invariant breaks)', async () => {
    const { s, orderId } = await paidAccount('i13-mutant');
    const writer = await openDisputeWriter(orderId);
    await eraser().prepare(s.applicantId);
    lockDouble.skipOrderLocks = true;
    try {
      expect(await erase(s.applicantId)).toBe(true);
    } finally {
      lockDouble.skipOrderLocks = false;
    }
    writer.commit();
    await writer.done;
    expect(await applicantExists(s.applicantId)).toBe(false);
    expect(await disputeOnErasedOrder(orderId)).toBe(1);
  });

  it('[M-12][Annex G §4] D3b takes L1 FOR UPDATE BEFORE it waits for an order (L2): it parks on the order while already owning the applicant', async () => {
    const { s, orderId } = await paidAccount('lock-order');
    await eraser().prepare(s.applicantId);
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const holder = runTx(db(), 'DEFAULT', async (trx) => {
      await sql`SELECT 1 FROM commerce."order" WHERE id = ${orderId}::uuid FOR UPDATE`.execute(trx);
      held();
      await releaseP;
    });
    await heldP;
    const applicantLock = () =>
      runTx(db(), 'DEFAULT', (trx) =>
        sql`SELECT id FROM identity.applicant WHERE id = ${s.applicantId}::uuid FOR UPDATE NOWAIT`.execute(
          trx,
        ),
      ).then(
        () => 'FREE',
        (error: { failure?: string }) => error.failure,
      );
    // no clock: each attempt reports, right before it asks for the order, whether it already owns the applicant. The order is freed when the retry begins, so the first attempt gave up on it
    const atTheOrder: (string | undefined)[] = [];
    lockDouble.afterL1 = async () => {
      atTheOrder.push(await applicantLock());
      if (atTheOrder.length === 2) {
        release();
        await holder;
      }
    };
    try {
      expect(await erase(s.applicantId)).toBe(true);
    } finally {
      lockDouble.afterL1 = undefined;
      release();
      await holder;
    }
    expect(atTheOrder).toEqual(['LOCK_TIMEOUT', 'LOCK_TIMEOUT']);
  });

  it('[R-9][D-CLEAR] D3b refuses (and erases nothing) when the erasure flag was withdrawn since D1', async () => {
    const s = await c.buyer('flag-withdrawn');
    await eraser().prepare(s.applicantId);
    await h.runtime.commerce.audit.run(new Date(Date.now() + 11 * MIN));
    await expect(erase(s.applicantId)).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    expect(await applicantExists(s.applicantId)).toBe(true);
  });

  // ---- the three-way race --------------------------------------------------------------------------------------------

  it('[race x12] DELETE /account vs POST /orders: whatever wins, no orphan, no applicant PII, no unredacted evidence', async () => {
    const outcomes = { deleted: 0, refused: 0, orders: 0 };
    for (let round = 0; round < 12; round++) {
      const s = await c.buyer(`gate-race-${round}`);
      const q = await c.quoteOk(s, [cat.t2, cat.t3]);
      const jitter = (max: number) => sleep(Math.floor(Math.random() * max));
      const [ord, res] = await Promise.all([
        jitter(20).then(() => c.order(s, q['quote_id'])),
        jitter(160).then(() => del(s)),
      ]);
      const gone = !(await applicantExists(s.applicantId));
      const unredacted =
        gone && ord.status === 201
          ? Number(
              (
                await sql<{ n: string }>`SELECT count(*) AS n FROM compliance.non_eu_vat_evidence
                WHERE order_id = ${String(ord.body['order_id'])}::uuid AND redacted_at IS NULL`.execute(db())
              ).rows[0]?.n,
            )
          : 0;
      expect(unredacted, `round ${round}: evidence of an erased applicant stays unredacted`).toBe(0);
      if (ord.status === 201) {
        outcomes.orders++;
        const o = await c.orderRow(String(ord.body['order_id']));
        if (res.status === 204) {
          expect(o, `round ${round}: an order that survived the erasure is anonymised`).toMatchObject({
            applicant_id: null,
            guardian_name: null,
            guardian_email: null,
            payer_email: null,
          });
          expect(['CANCELLED', 'PENDING_PAYMENT', 'PENDING_PARENT']).toContain(o.status);
        }
      }
      if (res.status === 204) {
        outcomes.deleted++;
        expect(await applicantExists(s.applicantId)).toBe(false);
        expect(await quotesOf(s.applicantId)).toBe(0);
      } else {
        outcomes.refused++;
        expect([409, 503], JSON.stringify(res.body)).toContain(res.status);
        expect(await applicantExists(s.applicantId)).toBe(true);
      }
    }
    expect(outcomes.deleted + outcomes.refused).toBe(12);
    process.stdout.write(`erasure race outcomes ${JSON.stringify(outcomes)}\n`);
  }, 240_000);
});
