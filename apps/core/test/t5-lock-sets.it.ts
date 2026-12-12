import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as LockSet from '../src/modules/commerce/infra/lock-set.js';
import { CreditOwnerNotLockedError } from '../src/modules/commerce/infra/lock-set.js';
import { creditTransitionIn } from '../src/modules/commerce/infra/credit-ledger.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { KyselyPostPaymentStore } from '../src/modules/commerce/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt, ensurePeerCode, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/** Test-local switches on the H6 primitives (no production toggle): a recorder, a referrer dropper, a lock-set shaker. */
const probe = vi.hoisted(() => ({
  trace: [] as Array<{ tx: number; level: 'L1' | 'L2'; ids: string[] }>,
  txIds: new WeakMap<object, number>(),
  txSeq: 0,
  dropOwners: new Set<string>(),
  /** The first `n` unlocked owner reads of the NEXT transactions get a phantom applicant (the lock set "changed"). */
  phantomReads: 0,
  readsThisTx: 0,
}));
vi.mock('../src/modules/commerce/infra/lock-set.js', async (importOriginal) => {
  const real = await importOriginal<typeof LockSet>();
  const txOf = (trx: object): number => {
    let id = probe.txIds.get(trx);
    if (id === undefined) {
      probe.txSeq += 1;
      id = probe.txSeq;
      probe.txIds.set(trx, id);
    }
    return id;
  };
  return {
    ...real,
    lockApplicantsAsc: async (...a: Parameters<typeof real.lockApplicantsAsc>) => {
      probe.trace.push({ tx: txOf(a[0]), level: 'L1', ids: [...a[1]] });
      const ids = [...a[1]].filter((id) => !probe.dropOwners.has(id));
      return real.lockApplicantsAsc(a[0], ids);
    },
    lockOrdersAsc: (...a: Parameters<typeof real.lockOrdersAsc>) => {
      probe.trace.push({ tx: txOf(a[0]), level: 'L2', ids: [...a[1]] });
      return real.lockOrdersAsc(...a);
    },
    readOwnersOfOrders: async (...a: Parameters<typeof real.readOwnersOfOrders>) => {
      const owners = await real.readOwnersOfOrders(...a);
      probe.readsThisTx += 1;
      if (probe.phantomReads > 0 && probe.readsThisTx % 2 === 1) {
        probe.phantomReads -= 1;
        owners.add(randomUUID());
      }
      return owners;
    },
  };
});

/**
 * [T5-G3][TECH_CONSULT-9 H6][M-12] the lock set of every transaction that transitions a credit head: L1 of the buyer AND the
 * referrers (ascending) strictly BEFORE the first L2, the tracer that refuses a transition of an owner this transaction
 * did not lock, the retry of a changed lock set, and an erased referrer.
 */
describe('[T5-G3][H6] lock sets of credit-head transitions', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  const ids = createUuidV7Generator(systemClock);
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(() => {
    probe.trace.length = 0;
    probe.dropOwners.clear();
    probe.phantomReads = 0;
    probe.readsThisTx = 0;
  });
  const db = () => h.runtime.db;

  const referred = async (tag: string) => {
    const referrer = await c.buyer(`${tag}-ref`);
    const first = await c.placeOrder(referrer, [cat.t3, cat.t2]);
    expect(await c.payStatus(first.intentId)).toBe('PAID');
    const code = await ensurePeerCode(
      db(),
      referrer.applicantId,
      `REF${randomUUID().slice(0, 8).toUpperCase()}`,
    );
    const s = await c.buyer(tag);
    const q = await c.quoteOk(s, [cat.t3, cat.t2], code);
    const o = await c.order(s, q['quote_id']);
    const order = await c.orderRow(String(o.body['order_id']));
    expect(await c.payStatus(order.provider_payment_intent_id ?? '')).toBe('PAID');
    await c.resolveApplications(s.applicantId);
    const reward = (await c.heads(referrer.applicantId)).find((x) => x.credit_type === 'PROMO_CREDIT');
    if (reward === undefined || reward.root_id === null) throw new Error('no reward');
    return { referrer, s, order, reward, rootId: reward.root_id };
  };

  /** `referred` resolves the applications (guard 2); a verdict only lands on an application still resolving (H-1 CAS). */
  const reopen = async (applicationId: string): Promise<void> => {
    await sql`UPDATE apps.application SET status = 'PAID_RESOLVING_REQ' WHERE id = ${applicationId}::uuid`.execute(
      db(),
    );
  };

  /** M-12, per transaction: the last L1 of a transaction precedes its first L2. At least one transaction must have been traced. */
  const noL2BeforeL1 = (): void => {
    const byTx = new Map<number, Array<'L1' | 'L2'>>();
    for (const e of probe.trace) byTx.set(e.tx, [...(byTx.get(e.tx) ?? []), e.level]);
    expect(byTx.size).toBeGreaterThan(0);
    for (const [tx, levels] of byTx) {
      const lastL1 = levels.lastIndexOf('L1');
      const firstL2 = levels.indexOf('L2');
      if (firstL2 >= 0) expect(lastL1, `tx ${tx}: ${levels.join(',')}`).toBeLessThan(firstL2);
    }
  };

  it('every credit-moving transaction takes L1 (buyer + referrers) before ANY L2: T-PAID, T-SCEN, T-REFUND, WF-09 vest', async () => {
    const a = await referred('h6-order');
    noL2BeforeL1(); // T-PAID of the referee's order (promo owner is part of its scope)
    probe.trace.length = 0;
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', a.s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await reopen(app.id);
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    const choice = await call(
      h,
      'POST',
      `/api/v1/orders/${a.order.id}/items/${app.order_item_id}/scenario-a-choice`,
      {
        token: a.s.accessToken,
        idem: true,
        body: { choice: 'CARD_REFUND' },
      },
    );
    expect(choice.status, JSON.stringify(choice.body)).toBe(200);
    await c.makeDue();
    await c.settle();
    noL2BeforeL1(); // T-SCEN and the T-REFUND of its legs (finalizeItem + guard 1), which the choice kicks inline
    // WF-09: a second referral that is still pending (the first was clawed back by guard 1) vests under the same discipline
    await referred('h6-vest');
    probe.trace.length = 0;
    await c.timeTravel(73);
    noL2BeforeL1();
  });

  it('T-SWAP takes the buyer AND the referrers as ONE ascending L1 set, then the lineage orders (H6 point 3): a single L1 step precedes the single L2 step', async () => {
    const a = await referred('h6-swap');
    await c.eligible(a.s.applicantId, [cat.t3b]);
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', a.s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    probe.trace.length = 0;
    const r = await call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
      token: a.s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3b.program_id, admission_season: cat.t3b.admission_season },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const swapTx = probe.trace.filter((e) => e.tx === probe.trace[0]?.tx);
    expect(swapTx.map((e) => e.level)).toEqual(['L1', 'L2']);
    expect(new Set(swapTx[0]?.ids)).toEqual(new Set([a.s.applicantId, a.referrer.applicantId]));
  });

  it('the tracer: a credit transition of an owner this transaction did not lock throws CreditOwnerNotLockedError (nothing is written); with the owner held it passes', async () => {
    const s = await c.buyer('h6-tracer');
    const root = await c.earn(s.applicantId, 'SWAP_CREDIT', 1500);
    const head = (await c.heads(s.applicantId)).find((x) => x.root_id === root);
    if (head === undefined || head.id === null) throw new Error('no head');
    const headId = head.id;
    await expect(
      h.runtime.commerce.runner.ops((trx) => creditTransitionIn(trx, ids, headId, 'EXPIRED', 'EXPIRY')),
    ).rejects.toBeInstanceOf(CreditOwnerNotLockedError);
    expect((await c.heads(s.applicantId)).find((x) => x.root_id === root)?.status).toBe('AVAILABLE');
    await h.runtime.commerce.runner.ops(async (trx) => {
      const { lockScope } = await import('../src/modules/commerce/infra/lock-scope.js');
      await lockScope(trx, [], [s.applicantId], () => undefined);
      await creditTransitionIn(trx, ids, headId, 'EXPIRED', 'EXPIRY');
    });
    expect((await c.heads(s.applicantId)).find((x) => x.root_id === root)?.status).toBe('EXPIRED');
  });

  it('control: dropping the REFERRER from the L1 set makes the vest REFUSE the head (NOT_PENDING, head untouched; M-1) instead of transitioning an owner it did not lock', async () => {
    const a = await referred('h6-drop');
    const post = new KyselyPostPaymentStore(
      h.runtime.commerce.runner,
      ids,
      systemClock,
      new TicketIncidentSink(h.runtime.db, ids),
      () => undefined,
    );
    probe.dropOwners.add(a.referrer.applicantId);
    expect(await post.vest(a.rootId, 'CREDIT')).toBe('NOT_PENDING');
    expect((await c.heads(a.referrer.applicantId)).find((x) => x.root_id === a.rootId)?.status).toBe(
      'PENDING_VEST',
    );
    probe.dropOwners.clear();
    expect(await post.vest(a.rootId, 'CREDIT')).toBe('PENDING_PASSPORT_MRZ');
  });

  it('a lock set that changed between the unlocked read and the locks is retried (whole transaction), and after 2 retries answers 409 STATE_CONFLICT with a P1 each time', async () => {
    const s = await c.buyer('h6-retry');
    const placed = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    await c.eligible(s.applicantId, [cat.t3b, cat.t1]);
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    const swap = (to: { program_id: string; admission_season: string }, sess: Session) =>
      call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
        token: sess.accessToken,
        idem: true,
        body: { new_program_id: to.program_id, admission_season: to.admission_season },
      });
    const events = captureEvents();
    try {
      probe.phantomReads = 1; // one transaction attempt sees a changed set, the retry is clean
      const ok = await swap(cat.t3b, s);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(events.named('LOCK_SET_CHANGED')).toHaveLength(1);
      probe.readsThisTx = 0;
      const next = await db()
        .selectFrom('apps.application')
        .select('id')
        .where('applicant_id', '=', s.applicantId)
        .where('status', '=', 'PAID_RESOLVING_REQ')
        .where('program_id', '=', cat.t3b.program_id)
        .executeTakeFirstOrThrow();
      probe.phantomReads = 3; // every attempt changes: 3 attempts = 1 run + 2 retries
      const failed = await call(h, 'POST', `/api/v1/applications/${next.id}/swap`, {
        token: s.accessToken,
        idem: true,
        body: { new_program_id: cat.t3.program_id, admission_season: cat.t3.admission_season },
      });
      expect([failed.status, failed.body['code']]).toEqual([409, 'STATE_CONFLICT']);
      expect(events.named('LOCK_SET_CHANGED')).toHaveLength(3);
    } finally {
      events.restore();
    }
    expect(
      (
        await db()
          .selectFrom('apps.application')
          .select('status')
          .where(
            'id',
            '=',
            (
              await db()
                .selectFrom('apps.application')
                .select('id')
                .where('applicant_id', '=', s.applicantId)
                .where('program_id', '=', cat.t3b.program_id)
                .executeTakeFirstOrThrow()
            ).id,
          )
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('PAID_RESOLVING_REQ');
  });

  it("an ERASED referrer: the referee's Scenario A CARD_REFUND still succeeds and raises no CREDIT_OWNER_MISSING", async () => {
    const a = await referred('h6-erased');
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: a.referrer.accessToken, body: { confirm: true } }))
        .status,
    ).toBe(204);
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'order_item_id'])
      .where('applicant_id', '=', a.s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    await reopen(app.id);
    expect((await c.enterIneligible(app.id)).kind).toBe('CHOICE_PENDING');
    const events = captureEvents();
    try {
      const r = await call(
        h,
        'POST',
        `/api/v1/orders/${a.order.id}/items/${app.order_item_id}/scenario-a-choice`,
        {
          token: a.s.accessToken,
          idem: true,
          body: { choice: 'CARD_REFUND' },
        },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await c.approveRefunds();
      await c.makeDue();
      await c.settle();
    } finally {
      events.restore();
    }
    expect(events.named('CREDIT_OWNER_MISSING')).toEqual([]);
    expect(
      (
        await db()
          .selectFrom('commerce.order_item')
          .select('item_status')
          .where('id', '=', app.order_item_id)
          .executeTakeFirstOrThrow()
      ).item_status,
    ).toBe('REFUNDED');
  });
});
