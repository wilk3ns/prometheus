import { seedRefundObligations } from './support/refund-approval.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { KyselyIdentityStore } from '../src/modules/identity/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T5-G3][U-T4-1][review MEDIUM] the system retry of a paused erasure request must not resurrect a request the user withdrew
 * between the sweep's listing and its prepare (CAS `requirePending`), and the keyset query pages past blocked requests.
 */
describe('[T5-G3][U-T4-1] autoErasePending CAS and keyset listing', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });
  const db = () => h.runtime.db;
  const eraser = () => h.runtime.commerce.eraser;
  const flags = async (id: string) =>
    db()
      .selectFrom('identity.applicant')
      .select(['deletion_requested_at', 'first_deletion_requested_at'])
      .where('id', '=', id)
      .executeTakeFirst();

  /** A paused request whose block has cleared: the sweep will try to erase it. */
  const pausedAndCleared = async (tag: string) => {
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    await c.pay(intentId);
    await c.settle();
    seedRefundObligations({ category: 'PAYMENT_INTEGRITY', orderId }, [
      {
        kind: 'FULL_REFUND',
        paymentIntentId: `pi_testkit_${randomUUID().replaceAll('-', '')}`,
        status: 'MANUAL_PAYOUT_REQUIRED',
      },
    ]);
    const del = await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } });
    expect(del.status).toBe(409);
    expect((await flags(s.applicantId))?.first_deletion_requested_at).not.toBeNull();
    adminSql(`UPDATE commerce.settlement_obligation SET status = 'SUCCEEDED' WHERE order_id = '${orderId}'`);
    return s;
  };
  const cancel = (s: Session) =>
    call(h, 'POST', '/api/v1/account/delete-cancel', { token: s.accessToken, idem: true });

  it('the user withdraws between the listing and the prepare: nothing is re-marked, nothing is erased (the withdrawal wins)', async () => {
    const s = await pausedAndCleared('auto-cas');
    const real = eraser().prepare.bind(eraser());
    const spy = vi.spyOn(eraser(), 'prepare').mockImplementation(async (id, options) => {
      if (id === s.applicantId) expect((await cancel(s)).body['cancelled']).toBe(true); // the interleaved delete-cancel
      return real(id, options);
    });
    try {
      const report = await h.runtime.profile.autoErasePending();
      expect(report.withdrawn).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
    expect(await flags(s.applicantId)).toEqual({
      deletion_requested_at: null,
      first_deletion_requested_at: null,
    });
  });

  it('control: the same interleaving through the user path (no requirePending) DOES re-mark the withdrawn request', async () => {
    const s = await pausedAndCleared('auto-cas-control');
    expect((await cancel(s)).body['cancelled']).toBe(true);
    expect((await flags(s.applicantId))?.deletion_requested_at).toBeNull();
    await eraser().prepare(s.applicantId); // what the sweep did before the CAS: coalesce(deletion_requested_at, now())
    expect((await flags(s.applicantId))?.deletion_requested_at).not.toBeNull();
  });

  it('a still-pending request is erased by the sweep (requirePending does not block the happy path)', async () => {
    const s = await pausedAndCleared('auto-happy');
    await h.runtime.profile.autoErasePending();
    expect(await flags(s.applicantId)).toBeUndefined();
  });

  it('listPendingDeletion pages by (request time, id): the page after a cursor starts strictly behind it', async () => {
    const a = await c.buyer('page-a');
    const b = await c.buyer('page-b');
    const d = await c.buyer('page-d');
    const when = '2020-01-01 00:00:00+00';
    for (const [i, s] of [a, b, d].entries())
      adminSql(
        `UPDATE identity.applicant SET first_deletion_requested_at = '${when}'::timestamptz + interval '${i === 2 ? 1 : 0} second' WHERE id = '${s.applicantId}'`,
      );
    const store = new KyselyIdentityStore(db(), createUuidV7Generator(systemClock));
    const all = (await store.listPendingDeletion(100)).filter((p) =>
      [a, b, d].some((s) => s.applicantId === p.applicantId),
    );
    const sameSecond = [a.applicantId, b.applicantId].sort();
    expect(all.map((p) => p.applicantId)).toEqual([...sameSecond, d.applicantId]);
    const first = all[0];
    if (first === undefined) throw new Error('no pending row');
    const next = (await store.listPendingDeletion(100, first)).map((p) => p.applicantId);
    expect(next).not.toContain(first.applicantId);
    expect(next.indexOf(all[1]?.applicantId ?? '')).toBeLessThan(next.indexOf(d.applicantId));
    adminSql(
      `UPDATE identity.applicant SET first_deletion_requested_at = NULL WHERE id IN ('${a.applicantId}','${b.applicantId}','${d.applicantId}')`,
    );
  });
});
