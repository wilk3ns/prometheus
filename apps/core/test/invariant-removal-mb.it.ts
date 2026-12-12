import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { runTx, type Database } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import type * as AppsStore from '../src/modules/apps/infra/kysely-apps-store.js';
import type * as LockSet from '../src/modules/commerce/infra/lock-set.js';
import type * as Locks from '../src/modules/commerce/infra/locks.js';
import type * as SwapGuards from '../src/modules/commerce/infra/swap-guards.js';
import { KyselyPostPaymentStore, ObligationQueue, SettlementStore } from '../src/modules/commerce/index.js';
import { scheduleTimerIn } from '../src/modules/apps/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { asMigrator } from './support/migrator-sql.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import {
  adminSql,
  commerceIt,
  seedCatalog,
  settlementStoreFor,
  type Catalog,
} from './support/commerce-it.js';

/**
 * Removal switches (consult-4 TQ1, M-B scope): each lock level is a NAMED production primitive swapped for its
 * non-locking twin by `vi.mock`; the CAS owners of the swap are named functions as well. L0 is removed by routing the
 * runner entry points through a plain transaction. There is no production toggle anywhere.
 */
const removed = vi.hoisted(() => ({
  l1: false,
  l2: false,
  l3: false,
  l4: false,
  l5: false,
  appCas: false,
  itemCas: false,
}));

vi.mock('../src/modules/commerce/infra/locks.js', async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  const peekOrder = (trx: Parameters<typeof real.lockOrder>[0], id: string) =>
    trx.selectFrom('commerce.order').select('status').where('id', '=', id).executeTakeFirst();
  return {
    ...real,
    lockApplicant: (...a: Parameters<typeof real.lockApplicant>) =>
      removed.l1 ? Promise.resolve(true) : real.lockApplicant(...a),
    lockOrder: (...a: Parameters<typeof real.lockOrder>) =>
      removed.l2 ? peekOrder(a[0], a[1]) : real.lockOrder(...a),
    lockApplicantAndOrder: async (trx: Parameters<typeof real.lockOrder>[0], orderId: string) => {
      if (!removed.l1 && !removed.l2) return real.lockApplicantAndOrder(trx, orderId);
      const applicant = await real.applicantOfOrder(trx, orderId);
      if (applicant === undefined) return false;
      if (applicant !== null && !removed.l1) await real.lockApplicant(trx, applicant);
      return (removed.l2 ? await peekOrder(trx, orderId) : await real.lockOrder(trx, orderId)) !== undefined;
    },
    lockPayLink: (...a: Parameters<typeof real.lockPayLink>) =>
      removed.l3
        ? a[0]
            .selectFrom('commerce.parent_pay_link')
            .select(['status', sql<boolean>`expires_at > now()`.as('live')])
            .where('id', '=', a[1])
            .executeTakeFirst()
        : real.lockPayLink(...a),
    lockItem: (...a: Parameters<typeof real.lockItem>) =>
      removed.l5
        ? a[0].selectFrom('commerce.order_item').selectAll().where('id', '=', a[1]).executeTakeFirst()
        : real.lockItem(...a),
  };
});

vi.mock('../src/modules/commerce/infra/lock-set.js', async (importOriginal) => {
  const real = await importOriginal<typeof LockSet>();
  return {
    ...real,
    lockApplicantsAsc: (...a: Parameters<typeof real.lockApplicantsAsc>) => {
      if (!removed.l1) return real.lockApplicantsAsc(...a);
      const out = new Set(a[1]);
      for (const id of out) real.recordL1(a[0], id);
      return Promise.resolve(out);
    },
    lockOrdersAsc: (...a: Parameters<typeof real.lockOrdersAsc>) =>
      removed.l2 ? Promise.resolve(new Set(a[1])) : real.lockOrdersAsc(...a),
  };
});

vi.mock('../src/modules/apps/infra/kysely-apps-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof AppsStore>();
  return {
    ...real,
    lockApplicationIn: async (...a: Parameters<typeof real.lockApplicationIn>) => {
      if (!removed.l4) return real.lockApplicationIn(...a);
      const [trx, id, applicantId] = a;
      const r = await trx
        .selectFrom('apps.application')
        .selectAll()
        .where('id', '=', id)
        .where('applicant_id', '=', applicantId)
        .executeTakeFirst();
      return r === undefined
        ? undefined
        : {
            id: r.id,
            applicantId: r.applicant_id,
            orderId: r.order_id,
            orderItemId: r.order_item_id,
            programId: r.program_id,
            admissionSeason: r.admission_season,
            status: r.status,
            swapLockedAt: r.swap_locked_at,
          };
    },
    closeApplicationForSwapIn: async (...a: Parameters<typeof real.closeApplicationForSwapIn>) => {
      if (!removed.appCas) return real.closeApplicationForSwapIn(...a);
      await a[0]
        .updateTable('apps.application')
        .set({ status: 'SWAPPED_CLOSED' })
        .where('id', '=', a[1])
        .execute();
      return true;
    },
  };
});

vi.mock('../src/modules/commerce/infra/swap-guards.js', async (importOriginal) => {
  const real = await importOriginal<typeof SwapGuards>();
  return {
    ...real,
    closeItemForSwapIn: async (...a: Parameters<typeof real.closeItemForSwapIn>) => {
      if (!removed.itemCas) return real.closeItemForSwapIn(...a);
      await a[0]
        .updateTable('commerce.order_item')
        .set({ item_status: 'SWAPPED_PRE_PREFILL' })
        .where('id', '=', a[1])
        .execute();
      return true;
    },
  };
});

describe('[T4-G5][consult-4 TQ1][M-B] L0+L2 pairwise and L3..L9 single removals (each with L0 also removed)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    for (const k of Object.keys(removed) as Array<keyof typeof removed>) removed[k] = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = (): Database => h.runtime.db;
  const plain = <T>(work: Parameters<typeof runTx<T>>[2]) => runTx(db(), 'DEFAULT', work);

  /** L0 removed: every runner entry point becomes a plain READ COMMITTED transaction. */
  const withoutL0 = (): (() => void) => {
    const r = h.runtime.commerce.runner;
    const spies = [
      vi.spyOn(r, 'driver').mockImplementation((_p, work) => plain(work)),
      vi.spyOn(r, 'http').mockImplementation((_a, work) => plain(work)),
      vi.spyOn(r, 'reserved').mockImplementation((work) => plain(work)),
    ];
    return () => spies.forEach((s) => s.mockRestore());
  };
  const reset = () => {
    for (const k of Object.keys(removed) as Array<keyof typeof removed>) removed[k] = false;
  };

  /**
   * Hermetic owner-removal probe: runs `before` (the mutant DDL) and then `body` inside ONE superuser transaction that
   * is always aborted (a final RAISE), so nothing the mutant allowed is ever committed. `REFUSED` = `body` raised the
   * named exception class; `ACCEPTED` = it ran through.
   */
  const probe = (before: string, body: string, refusal: string): 'REFUSED' | 'ACCEPTED' => {
    const script = [
      'BEGIN',
      ...(before === '' ? [] : [before]),
      `DO $p$ BEGIN
         BEGIN ${body}; EXCEPTION WHEN ${refusal} THEN RAISE EXCEPTION 'PROBE:REFUSED'; END;
         RAISE EXCEPTION 'PROBE:ACCEPTED';
       END $p$`,
      'ROLLBACK',
    ].join('; ');
    try {
      adminSql(script);
    } catch (error) {
      // the error message also carries the command text: only the server's own ERROR line is the verdict
      const verdict = /ERROR:\s+PROBE:(REFUSED|ACCEPTED)/.exec(
        String((error as { stderr?: unknown }).stderr),
      );
      if (verdict?.[1] === 'REFUSED' || verdict?.[1] === 'ACCEPTED') return verdict[1];
      throw error;
    }
    throw new Error('probe did not abort');
  };

  // ---- L0 + L2 pairwise: CLOSE vs PAID (owner: the T-CLOSE CAS; its own removal breaks) -------------------------------

  /**
   * `n` orders whose PaymentIntent has succeeded; for each, a claimed CLOSE_ORDER runs `closeIn` (the real one, or
   * whatever the caller spied onto the prototype) at the same instant as the payment webhook + driver drain (T-PAID).
   */
  const closeVsPaidRound = async (tag: string): Promise<string[]> => {
    const { writer, store } = await settlementStoreFor(h);
    const queue = new ObligationQueue(db(), () => undefined, writer);
    const runs = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const s = await c.buyer(`${tag}-${i}`);
        await c.earn(s.applicantId, 'SWAP_CREDIT', 700);
        return { s, ...(await c.placeOrder(s, [cat.t2, cat.t3])) };
      }),
    );
    for (const r of runs) c.fake().confirm(r.intentId, { outcome: 'succeeded' });
    const claimed = await Promise.all(
      runs.map(async (r) => {
        const enq = await runTx(db(), 'COMMERCE', (trx) =>
          writer.enqueueIn(trx, {
            kind: 'CLOSE_ORDER',
            dedupeKey: `close:${r.orderId}`,
            orderId: r.orderId,
            reasonCode: 'WINDOW_EXPIRED',
          }),
        );
        const cl = await queue.claim({ priorityOnly: false, onlyId: enq.id });
        if (cl === undefined) throw new Error('close obligation not claimable');
        return cl;
      }),
    );
    await Promise.all(
      runs.flatMap((r, i) => [
        // random arrival: the close lands before, during and after the payment's own transaction
        (async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.random() * 400));
          await plain((trx) =>
            store.closeIn(
              trx,
              claimed[i] as NonNullable<(typeof claimed)[number]>,
              r.intentId,
              'WINDOW_EXPIRED',
            ),
          );
        })(),
        c.webhook(c.fake().signedEvent('payment_intent.succeeded', r.intentId)),
      ]),
    );
    await c.settle();
    const bad: string[] = [];
    for (const r of runs) {
      const row = await c.orderRow(r.orderId);
      const refunds = (await c.obligations(r.orderId)).filter((o) => o.kind === 'FULL_REFUND');
      // the forbidden state: a succeeded payment that is neither a PAID order nor refunded
      if (row.status !== 'PAID' && refunds.length === 0) bad.push(`${r.orderId}:${row.status}`);
    }
    return bad;
  };

  it('[L0+L2] removed together: every succeeded PI still ends PAID or refunded (owner: the T-CLOSE CAS)', async () => {
    const restoreL0 = withoutL0();
    removed.l2 = true;
    try {
      for (let round = 0; round < 4; round += 1)
        expect(await closeVsPaidRound(`p02-${round}`), `round ${round}`).toEqual([]);
    } finally {
      reset();
      restoreL0();
    }
  }, 600_000);

  it('[L0+L2] control: with the T-CLOSE CAS removed too, a succeeded payment ends neither PAID nor refunded (breaks)', async () => {
    const { writer } = await settlementStoreFor(h);
    const noCas = vi
      .spyOn(SettlementStore.prototype, 'closeIn')
      .mockImplementation(async (trx, claimed, _pi, reason) => {
        await sql`UPDATE commerce."order" SET status = 'CANCELLED', close_reason = ${reason}
                   WHERE id = ${claimed.ob.orderId}::uuid`.execute(trx);
        return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'CLOSED')) ? 'DONE' : 'FENCE_LOST';
      });
    const restoreL0 = withoutL0();
    removed.l2 = true;
    let broken: string[] = [];
    try {
      for (let round = 0; round < 10 && broken.length === 0; round += 1)
        broken = await closeVsPaidRound(`p02c-${round}`);
    } finally {
      reset();
      restoreL0();
      noCas.mockRestore();
    }
    expect(broken.length).toBeGreaterThan(0);
  }, 900_000);

  // ---- L4 / L5 (swap): owners are L2, the sibling lock and the two CAS closes ------------------------------------------

  const swapRound = async (tag: string, buyers = 6) => {
    const runs = await Promise.all(
      Array.from({ length: buyers }, async (_, i) => {
        const s = await c.buyer(`${tag}-${i}`);
        const { orderId, intentId } = await c.placeOrder(s, [cat.t3, cat.t2]);
        expect(await c.payStatus(intentId)).toBe('PAID');
        await c.eligible(s.applicantId, [cat.t1, cat.t3b]);
        const app = await db()
          .selectFrom('apps.application')
          .select('id')
          .where('order_id', '=', orderId)
          .where('program_id', '=', cat.t3.program_id)
          .executeTakeFirstOrThrow();
        return { s, orderId, appId: app.id };
      }),
    );
    const post = (r: { s: Session; appId: string }, to: { program_id: string; admission_season: string }) =>
      call(h, 'POST', `/api/v1/applications/${r.appId}/swap`, {
        token: r.s.accessToken,
        idem: true,
        body: { new_program_id: to.program_id, admission_season: to.admission_season },
      });
    await Promise.all(runs.flatMap((r) => [post(r, cat.t1), post(r, cat.t3b)]));
    const bad: string[] = [];
    for (const r of runs) {
      const active = await db()
        .selectFrom('commerce.order_item')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('order_id', '=', r.orderId)
        .where('item_status', '=', 'ACTIVE')
        .executeTakeFirstOrThrow();
      const open = await db()
        .selectFrom('apps.application')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('order_id', '=', r.orderId)
        .where('status', '=', 'PAID_RESOLVING_REQ')
        .executeTakeFirstOrThrow();
      const credit = await db()
        .selectFrom('commerce.credit_ledger')
        .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount_eur_cents'), sql<string>`0`).as('n'))
        .where('order_id', '=', r.orderId)
        .where('reason_code', '=', 'PRE_PREFILL_SWAP_CREDIT')
        .executeTakeFirstOrThrow();
      // one swap per application: 2 live items / applications (the untouched T2 + exactly one replacement), <= 46.00 credit
      if (Number(active.n) !== 2 || Number(open.n) !== 2 || BigInt(credit.n) > 4600n) bad.push(r.orderId);
    }
    return bad;
  };

  for (const [name, off] of [
    ['L4 (application lock)', ['l4']],
    ['L5 (item lock)', ['l5']],
    ['L4 + L5', ['l4', 'l5']],
    ['L1 + L2 + L4 + L5 (every lock; the CAS closes own it)', ['l1', 'l2', 'l4', 'l5']],
  ] as const) {
    it(`[L0 + ${name}] removed: two concurrent swaps of one application still leave exactly one replacement`, async () => {
      const restoreL0 = withoutL0();
      for (const k of off) removed[k] = true;
      try {
        for (let round = 0; round < 2; round += 1)
          expect(await swapRound(`sw-${off.join('')}-${round}`), `round ${round}`).toEqual([]);
      } finally {
        reset();
        restoreL0();
      }
    }, 600_000);
  }

  it('[L4/L5] control: every lock AND both CAS closes removed -> a second replacement appears (breaks)', async () => {
    const restoreL0 = withoutL0();
    for (const k of ['l1', 'l2', 'l4', 'l5', 'appCas', 'itemCas'] as const) removed[k] = true;
    let broken: string[] = [];
    try {
      for (let round = 0; round < 8 && broken.length === 0; round += 1)
        broken = await swapRound(`swc-${round}`);
    } finally {
      reset();
      restoreL0();
    }
    expect(broken.length).toBeGreaterThan(0);
  }, 900_000);

  // ---- L3 (parent pay link): owners are L2 and the unique index idx_parent_link_one_active -----------------------------

  const regenRound = async (tag: string, parallel = 4) => {
    const s = await c.buyer(tag);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    const orderId = String(link.body['order_id']);
    await Promise.all(
      Array.from({ length: parallel }, () =>
        call(h, 'POST', `/api/v1/orders/${orderId}/share-link/regenerate`, {
          token: s.accessToken,
          idem: true,
        }),
      ),
    );
    const n = async (status: string) =>
      Number(
        (
          await db()
            .selectFrom('commerce.parent_pay_link')
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .where('order_id', '=', orderId)
            .where('status', '=', status)
            .executeTakeFirstOrThrow()
        ).n,
      );
    return { active: await n('ACTIVE'), revoked: await n('REVOKED') };
  };

  it('[L0 + L3] removed: concurrent link regenerations never leave two ACTIVE links, at most 3 revocations (owners: L2 + unique index)', async () => {
    const restoreL0 = withoutL0();
    removed.l3 = true;
    try {
      for (let i = 0; i < 4; i += 1) {
        const r = await regenRound(`l3-${i}`);
        expect(r.active, `round ${i}`).toBe(1);
        expect(r.revoked, `round ${i}`).toBeLessThanOrEqual(3);
      }
    } finally {
      reset();
      restoreL0();
    }
  }, 300_000);

  it('[L3] control: with the one-active-link index removed a second ACTIVE link for the order is accepted (breaks); with it, refused', async () => {
    const s = await c.buyer('l3-probe');
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    const orderId = String(link.body['order_id']);
    const second = `INSERT INTO commerce.parent_pay_link (id, order_id, token_sha256, status, expires_at)
                    VALUES (gen_random_uuid(), '${orderId}', repeat('b', 64), 'ACTIVE', now() + interval '1 hour')`;
    expect(probe('', second, 'unique_violation')).toBe('REFUSED');
    expect(probe('DROP INDEX commerce.idx_parent_link_one_active', second, 'unique_violation')).toBe(
      'ACCEPTED',
    );
  }, 120_000);

  // ---- L7 (timers): owner is the unique dedupe key; L8 (credit heads): owner is the supersedes unique constraint ----------

  const ids = createUuidV7Generator(systemClock);
  const scheduleTwice = async (key: string): Promise<number> => {
    const target = randomUUID();
    await Promise.all(
      [0, 1].map(() =>
        plain((trx) =>
          scheduleTimerIn(trx, ids, {
            kind: 'PARENT_LINK_EXPIRY',
            dedupeKey: key,
            targetId: target,
            runAt: new Date(),
          }),
        ).catch(() => undefined),
      ),
    );
    return Number(adminSql(`SELECT count(*) FROM apps.due_timer WHERE dedupe_key = '${key}'`));
  };

  it('[L0 + L7] removed: a timer scheduled twice concurrently exists once (owner: due_timer_dedupe_key_key)', async () => {
    const restoreL0 = withoutL0();
    try {
      expect(await scheduleTwice(`l7:${randomUUID()}`)).toBe(1);
    } finally {
      restoreL0();
    }
  }, 60_000);

  it('[L7] control: with due_timer_dedupe_key_key removed a duplicate timer is accepted (breaks); with it, refused', () => {
    const dup = `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at)
                 VALUES (gen_random_uuid(), 'PARENT_LINK_EXPIRY', 'l7-probe', gen_random_uuid(), now()),
                        (gen_random_uuid(), 'PARENT_LINK_EXPIRY', 'l7-probe', gen_random_uuid(), now())`;
    expect(probe('', dup, 'unique_violation')).toBe('REFUSED');
    expect(
      probe('ALTER TABLE apps.due_timer DROP CONSTRAINT due_timer_dedupe_key_key', dup, 'unique_violation'),
    ).toBe('ACCEPTED');
  });

  // ---- L8 (credit heads): the head function locks the row, the owner of "one successor per head" is the unique key ------

  const reserveCall = (head: string, order: string) =>
    `PERFORM commerce.credit_reserve('${head}'::uuid, gen_random_uuid(), gen_random_uuid(), 5000::bigint, '${order}'::uuid)`;

  it('[L0 + L8] removed: reserving one credit head twice concurrently succeeds once (owner: credit_ledger_supersedes_id_key)', async () => {
    const s = await c.buyer(`l8-${randomUUID().slice(0, 6)}`);
    const head = await c.earn(s.applicantId, 'SWAP_CREDIT', 5000);
    const orders = await Promise.all(
      [0, 1].map(
        async () =>
          (await c.placeOrder(await c.buyer(`l8o-${randomUUID().slice(0, 6)}`), [cat.t2, cat.t3])).orderId,
      ),
    );
    const restoreL0 = withoutL0();
    try {
      const results = await Promise.allSettled(
        orders.map((orderId) =>
          plain(async (trx) => {
            await sql`SELECT commerce.credit_reserve(${head}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid, 5000::bigint, ${orderId}::uuid)`.execute(
              trx,
            );
          }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    } finally {
      restoreL0();
    }
    // control (hermetic: the owner is dropped inside a transaction that never commits)
    const fresh = await c.earn(s.applicantId, 'SWAP_CREDIT', 5000);
    const twiceFresh = `${reserveCall(fresh, orders[0] ?? '')}; ${reserveCall(fresh, orders[1] ?? '')}`;
    expect(probe('', twiceFresh, 'unique_violation')).toBe('REFUSED');
    expect(
      probe(
        'ALTER TABLE commerce.credit_ledger DROP CONSTRAINT credit_ledger_supersedes_id_key',
        twiceFresh,
        'unique_violation',
      ),
    ).toBe('ACCEPTED');
  }, 180_000);

  // ---- L9 (payout / referral reward): vest vs dispute -------------------------------------------------------------------

  const post = () =>
    new KyselyPostPaymentStore(
      h.runtime.commerce.runner,
      ids,
      systemClock,
      new TicketIncidentSink(h.runtime.db, ids),
      () => undefined,
    );

  /** One referrer + referee with a peer code (reward root) and one student with a partner code (CAC payout), all paid. */
  const referralOrders = async (tag: string) => {
    const referrer = await c.buyer(`${tag}-ref`);
    const code = `REF${randomUUID().slice(0, 8).toUpperCase()}`;
    await h.runtime.db
      .insertInto('commerce.promo_code')
      .values({ code, kind: 'PEER_REFERRAL', owner_applicant_id: referrer.applicantId })
      .execute();
    const partnerCode = `IELTS${randomUUID().slice(0, 6).toUpperCase()}`;
    // 0024: a partner code is minted by the step-up definer only; the fixture writes it as the migrator (the definer's owner)
    asMigrator(
      `INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, partner_bounty_cents) VALUES ('${partnerCode}', 'IELTS_PARTNER', 'VOEN-1234567', 3500)`,
    );
    const pay = async (s: Session, promo: string) => {
      const q = await c.quoteOk(s, [cat.t3, cat.t1], promo);
      const o = await c.order(s, q['quote_id']);
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      const row = await c.orderRow(String(o.body['order_id']));
      expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
      return { orderId: row.id, intentId: row.provider_payment_intent_id ?? '' };
    };
    const a = await pay(await c.buyer(`${tag}-a`), code);
    const b = await pay(await c.buyer(`${tag}-b`), partnerCode);
    const root = await h.runtime.db
      .selectFrom('commerce.credit_head')
      .select('root_id')
      .where('applicant_id', '=', referrer.applicantId)
      .executeTakeFirstOrThrow();
    const payout = await h.runtime.db
      .selectFrom('commerce.cac_payout')
      .select('id')
      .where('referee_order_id', '=', b.orderId)
      .executeTakeFirstOrThrow();
    return { a, b, rootId: root.root_id ?? '', payoutId: payout.id, referrerId: referrer.applicantId };
  };

  const raceVestVsDispute = async (tag: string) => {
    const r = await referralOrders(tag);
    await Promise.all([
      post()
        .vest(r.rootId, 'CREDIT')
        .catch(() => undefined),
      post()
        .vest(r.payoutId, 'CAC_PAYOUT')
        .catch(() => undefined),
      c.webhook(c.fake().signedDispute(r.a.intentId)),
      c.webhook(c.fake().signedDispute(r.b.intentId)),
    ]);
    // a dispute that lost a head to the concurrent vest re-arms; give the driver its retries
    for (let i = 0; i < 4; i += 1) {
      await c.makeDue();
      await c.settle();
    }
    const reward = await h.runtime.db
      .selectFrom('commerce.credit_head')
      .select('status')
      .where('root_id', '=', r.rootId)
      .executeTakeFirstOrThrow();
    const payout = await h.runtime.db
      .selectFrom('commerce.cac_payout')
      .select('status')
      .where('id', '=', r.payoutId)
      .executeTakeFirstOrThrow();
    return {
      reward: reward.status,
      payout: payout.status,
      orders: [(await c.orderRow(r.a.orderId)).status, (await c.orderRow(r.b.orderId)).status],
    };
  };

  it('[L9] vest vs dispute: the reward always ends CLAWED_BACK, the payout CLAWED_BACK or APPROVED by exactly one of them (never left PENDING_VEST)', async () => {
    for (let i = 0; i < 4; i += 1) {
      const out = await raceVestVsDispute(`l9-${i}`);
      expect(out.orders, `round ${i}`).toEqual(['DISPUTED', 'DISPUTED']);
      expect(out.reward, `round ${i}`).toBe('CLAWED_BACK');
      expect(['CLAWED_BACK', 'APPROVED'], `round ${i} payout ${out.payout}`).toContain(out.payout);
    }
  }, 600_000);

  it('[L0 + L2 + L9] removed: the same race still ends in one decision per row (owners: the PENDING_VEST CAS and trg_cac_payout_guard_status)', async () => {
    const restoreL0 = withoutL0();
    removed.l2 = true;
    removed.l1 = true;
    try {
      for (let i = 0; i < 4; i += 1) {
        const out = await raceVestVsDispute(`l9x-${i}`);
        expect(out.reward, `round ${i}`).toBe('CLAWED_BACK');
        expect(['CLAWED_BACK', 'APPROVED'], `round ${i} payout ${out.payout}`).toContain(out.payout);
      }
    } finally {
      reset();
      restoreL0();
    }
  }, 600_000);

  it('[L9] control: with trg_cac_payout_guard_status removed a CLAWED_BACK payout is overwritten APPROVED (breaks); with it, refused', async () => {
    const r = await referralOrders('l9c');
    await c.webhook(c.fake().signedDispute(r.b.intentId));
    await c.settle();
    expect(
      (
        await h.runtime.db
          .selectFrom('commerce.cac_payout')
          .select('status')
          .where('id', '=', r.payoutId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('CLAWED_BACK');
    const overwrite = `UPDATE commerce.cac_payout SET status = 'APPROVED' WHERE id = '${r.payoutId}'`;
    expect(probe('', overwrite, 'check_violation')).toBe('REFUSED');
    expect(
      probe(
        'ALTER TABLE commerce.cac_payout DISABLE TRIGGER trg_cac_payout_guard_status',
        overwrite,
        'check_violation',
      ),
    ).toBe('ACCEPTED');
  }, 180_000);

  it('[L9] a payout can only be born PENDING_VEST: INSERT as PAID / APPROVED / CLAWED_BACK is refused (no payout writer exists in T4)', async () => {
    const r = await referralOrders('l9ins');
    for (const status of ['PAID', 'APPROVED', 'CLAWED_BACK']) {
      await expect(
        plain(async (trx) => {
          await sql`INSERT INTO commerce.cac_payout (id, referee_order_id, beneficiary_kind, beneficiary_ref, amount_eur_cents, status)
                    SELECT gen_random_uuid(), o.id, 'IELTS_PARTNER', 'VOEN-1', 100, ${status}
                      FROM commerce."order" o WHERE o.id <> ${r.b.orderId}::uuid LIMIT 1`.execute(trx);
        }),
        status,
      ).rejects.toMatchObject({
        message: expect.stringContaining('CAC_PAYOUT_INSERT_NOT_PENDING_VEST') as unknown,
      });
    }
  }, 120_000);
});
