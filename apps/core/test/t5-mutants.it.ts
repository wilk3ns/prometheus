import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as AnnounceOnce from '../src/modules/identity/app/announce-once.js';
import type * as CheckoutGuards from '../src/modules/commerce/app/checkout-guards.js';
import type * as CreditLedger from '../src/modules/commerce/infra/credit-ledger.js';
import { KyselyErasureStore } from '../src/modules/commerce/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * Removal switches (TECH_CONSULT-9 M7; `invariant-removal.it.ts` style): each guarded line is a NAMED function swapped
 * for its unguarded twin by `vi.mock`, the paired test passes with the guard and FAILS with it removed. No production toggle.
 */
const mutant = vi.hoisted(() => ({ onceGuard: false, delGuard: false, orphanPredicate: false }));
vi.mock('../src/modules/identity/app/announce-once.js', async (importOriginal) => {
  const real = await importOriginal<typeof AnnounceOnce>();
  return {
    ...real,
    announceOnce: (...a: Parameters<typeof real.announceOnce>) =>
      mutant.onceGuard ? a[2]() : real.announceOnce(...a),
  };
});
vi.mock('../src/modules/commerce/app/checkout-guards.js', async (importOriginal) => {
  const real = await importOriginal<typeof CheckoutGuards>();
  return {
    ...real,
    assertNotDeleting: (...a: Parameters<typeof real.assertNotDeleting>) => {
      if (!mutant.delGuard) real.assertNotDeleting(...a);
    },
  };
});
vi.mock('../src/modules/commerce/infra/credit-ledger.js', async (importOriginal) => {
  const real = await importOriginal<typeof CreditLedger>();
  return {
    ...real,
    forfeitApplicantCreditsIn: (...a: Parameters<typeof real.forfeitApplicantCreditsIn>) =>
      mutant.orphanPredicate ? Promise.resolve({ ended: 0 }) : real.forfeitApplicantCreditsIn(...a),
  };
});

describe('[T5-G3][M7] removal controls of the T4 carry-over guards (M-C-3 / M-C-4 / M-C-5 / M-C-7)', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    mutant.onceGuard = mutant.delGuard = mutant.orphanPredicate = false;
    await h?.close();
  });
  const db = () => h.runtime.db;
  const del = (s: Session) =>
    call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
  const paid = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, ...placed };
  };
  const owed = (orderId: string) =>
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status)
       VALUES ('${randomUUID()}', 'FULL_REFUND:${randomUUID()}', 'FULL_REFUND', '${orderId}', 'TEST', 'MANUAL_PAYOUT_REQUIRED')`,
    );
  const exists = async (id: string) =>
    (await db().selectFrom('identity.applicant').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;

  /** A paused erasure whose block has cleared but whose erasure keeps failing: every tick would re-announce without the guard. */
  const resolvedButFailing = async (tag: string, ticks: number) => {
    // `autoErasePending` walks EVERY paused erasure request of the shared database (at most 20 attempts per tick): the requests earlier
    // tests and earlier FILES left behind decide whether this applicant is reached at all. The sweep is global by design, so the test
    // owns the global set: withdraw every other paused request first.
    adminSql(
      `UPDATE identity.applicant SET first_deletion_requested_at = NULL WHERE first_deletion_requested_at IS NOT NULL`,
    );
    const { s, orderId } = await paid(tag);
    owed(orderId);
    expect((await del(s)).status).toBe(409);
    adminSql(
      `UPDATE commerce.settlement_obligation SET status = 'SUCCEEDED' WHERE order_id = '${orderId}' AND kind = 'FULL_REFUND'`,
    );
    const prepare = vi.spyOn(h.runtime.commerce.eraser, 'prepare').mockRejectedValue(new Error('boom'));
    const events = captureEvents();
    try {
      for (let i = 0; i < ticks; i += 1) await h.runtime.profile.autoErasePending();
    } finally {
      events.restore();
      prepare.mockRestore();
    }
    return events.named('ACCOUNT_DELETE_BLOCK_RESOLVED').filter((e) => e['applicantId'] === s.applicantId);
  };

  it('M-C-3: ACCOUNT_DELETE_BLOCK_RESOLVED fires exactly once per resolution (3 failing ticks = 1 P1)', async () => {
    expect(await resolvedButFailing('m7-once', 3)).toHaveLength(1);
  });
  it('M-C-3 control: without the once-guard every tick pages again', async () => {
    mutant.onceGuard = true;
    try {
      expect(await resolvedButFailing('m7-once-ctl', 3)).toHaveLength(3);
    } finally {
      mutant.onceGuard = false;
    }
  });

  /** An applicant mid-deletion with an OPEN order tries to create another order: the open one must stay untouched. */
  const flaggedCreate = async (tag: string) => {
    const s = await c.buyer(tag);
    const open = await c.placeOrder(s, [cat.t2, cat.t3]);
    const q2 = await c.quoteOk(s, [cat.t1, cat.t3b]);
    await sql`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    const r = await c.order(s, q2['quote_id']);
    await c.settle();
    return { refused: r.status, openStatus: (await c.orderRow(open.orderId)).status };
  };
  it('M-C-4: while deletion_requested_at is set T-CREATE refuses BEFORE closeOpenOrders: the open order is untouched', async () => {
    expect(await flaggedCreate('m7-del')).toEqual({ refused: 409, openStatus: 'PENDING_PAYMENT' });
  });
  it('M-C-4 control: without the !del guard the refused request still closes the open order', async () => {
    mutant.delGuard = true;
    try {
      const r = await flaggedCreate('m7-del-ctl');
      expect(r.refused).toBe(409); // the locked re-check in the order transaction still refuses...
      expect(r.openStatus).toBe('CANCELLED'); // ...but only after the side effect happened
    } finally {
      mutant.delGuard = false;
    }
  });

  const pagesOfThreeRefusals = async (tag: string) => {
    const { s, orderId } = await paid(tag);
    owed(orderId);
    const events = captureEvents();
    try {
      for (let i = 0; i < 3; i += 1) expect((await del(s)).status).toBe(409);
    } finally {
      events.restore();
    }
    return events
      .named('ACCOUNT_DELETE_BLOCKED_MANUAL_REFUND')
      .filter((e) => e['applicantId'] === s.applicantId);
  };
  it('M-C-5: the DSR P0 pages only when the clock newly starts (3 refusals = 1 P0)', async () => {
    expect(await pagesOfThreeRefusals('m7-dsr')).toHaveLength(1);
  });
  it('M-C-5 control: if every refusal counted as "newly started" the P0 would page 3 times', async () => {
    const spy = vi.spyOn(KyselyErasureStore.prototype, 'startDsrClock').mockResolvedValue(true);
    try {
      expect(await pagesOfThreeRefusals('m7-dsr-ctl')).toHaveLength(3);
    } finally {
      spy.mockRestore();
    }
  });

  /** A RESERVED head against a CANCELLED order that nothing releases (a lost release). */
  const orphanedReservation = async (tag: string) => {
    const s = await c.buyer(tag);
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const closeId = await h.runtime.commerce.orders.requestClose(orderId, 'OPS');
    if (closeId !== undefined) await h.runtime.commerce.driver.kick(closeId);
    await c.settle();
    expect((await c.orderRow(orderId)).status).toBe('CANCELLED');
    const head = await c.earn(s.applicantId, 'SWAP_CREDIT', 1500);
    await sql`SELECT commerce.credit_reserve(${head}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid, 1500::bigint, ${orderId}::uuid)`.execute(
      db(),
    );
    return { s, orderId };
  };
  it('M-C-7: a RESERVED head nothing explains is 409 SETTLEMENT_IN_FLIGHT + one P1 (the account stays)', async () => {
    const { s } = await orphanedReservation('m7-orphan');
    const events = captureEvents();
    try {
      const r = await del(s);
      expect([r.status, r.body['blocked_reason']]).toEqual([409, 'SETTLEMENT_IN_FLIGHT']);
    } finally {
      events.restore();
    }
    expect(events.named('ACCOUNT_DELETE_ORPHAN_CREDIT_RESERVATION')).toHaveLength(1);
    expect(await exists(s.applicantId)).toBe(true);
  });
  it('M-C-7 control: without the orphan predicate the erasure proceeds over the unexplained reservation', async () => {
    mutant.orphanPredicate = true;
    try {
      const { s } = await orphanedReservation('m7-orphan-ctl');
      expect((await del(s)).status).toBe(204);
      expect(await exists(s.applicantId)).toBe(false);
    } finally {
      mutant.orphanPredicate = false;
    }
  });

  describe('orphan reservation auto-heal (WF-21 settlementAudit)', () => {
    it('a RESERVED head of a CANCELLED order is released by the audit; the erasure then succeeds', async () => {
      const { s } = await orphanedReservation('heal-cancelled');
      expect((await del(s)).status).toBe(409);
      const out = await h.runtime.commerce.audit.run(new Date());
      expect(out.reservationsHealed).toBeGreaterThanOrEqual(1);
      expect((await c.heads(s.applicantId)).filter((x) => x.status === 'RESERVED')).toEqual([]);
      expect((await del(s)).status).toBe(204);
    });

    it('a RESERVED head of a FAILED order whose FULL_REFUND SUCCEEDED is released (+ CREDIT_EXPIRY timers); a FAILED order WITHOUT that refund is left alone and paged P1', async () => {
      const a = await orphanedReservation('heal-failed');
      const pi = `pi_heal_${randomUUID().slice(0, 8)}`;
      adminSql(
        `UPDATE commerce."order" SET status = 'FAILED', provider_payment_intent_id = '${pi}' WHERE id = '${a.orderId}'`,
      );
      const b = await orphanedReservation('heal-unexplained');
      adminSql(
        `UPDATE commerce."order" SET status = 'FAILED', provider_payment_intent_id = 'pi_unexplained_${randomUUID().slice(0, 8)}' WHERE id = '${b.orderId}'`,
      );
      adminSql(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status)
         VALUES ('${randomUUID()}', 'refund:full:${pi}', 'FULL_REFUND', '${a.orderId}', '${pi}', 'TEST', 'SUCCEEDED')`,
      );
      const events = captureEvents();
      try {
        await h.runtime.commerce.audit.run(new Date());
      } finally {
        events.restore();
      }
      expect((await c.heads(a.s.applicantId)).filter((x) => x.status === 'RESERVED')).toEqual([]);
      expect(
        await db()
          .selectFrom('apps.due_timer')
          .select('id')
          .where('kind', '=', 'CREDIT_EXPIRY')
          .where('dedupe_key', 'like', 'credit-expiry:%')
          .limit(1)
          .execute(),
      ).not.toEqual([]);
      expect((await c.heads(b.s.applicantId)).filter((x) => x.status === 'RESERVED')).toHaveLength(1);
      expect(
        events.named('CREDIT_RESERVATION_UNEXPLAINED').filter((e) => e['orderId'] === b.orderId),
      ).toHaveLength(1);
    });
  });
});
