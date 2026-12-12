import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { pgErrorCode } from '@prometheus/db';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { KyselyPostPaymentStore } from '../src/modules/commerce/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G5][consult-5 b] L9: a CAC payout decided at vest time is final. The CAS rowcount (`NOT_PENDING` when this
 * statement did not move the row) and the database trigger are two owners of the same invariant.
 */
describe('[T4-G5][L9] CAC payout terminal states', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const store = () =>
    new KyselyPostPaymentStore(
      h.runtime.commerce.runner,
      createUuidV7Generator(systemClock),
      systemClock,
      new TicketIncidentSink(h.runtime.db, createUuidV7Generator(systemClock)),
      () => undefined,
    );

  /** A PENDING_VEST payout on a fresh order (inserted by the superuser: the paid path needs a whole partner flow). */
  const payout = async (tag: string): Promise<string> => {
    const s = await c.buyer(tag);
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce.cac_payout (id, referee_order_id, beneficiary_kind, beneficiary_ref, amount_eur_cents)
       VALUES ('${id}', '${orderId}', 'IELTS_PARTNER', 'VOEN-1234567', 3500)`,
    );
    return id;
  };
  const status = async (id: string) =>
    (
      await db()
        .selectFrom('commerce.cac_payout')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).status;
  const setStatus = (id: string, to: string) =>
    db().updateTable('commerce.cac_payout').set({ status: to }).where('id', '=', id).execute();

  it('the vest decides once: APPROVED, and a second vest is NOT_PENDING', async () => {
    const id = await payout('l9-once');
    expect(await store().vest(id, 'CAC_PAYOUT')).toBe('APPROVED');
    expect(await status(id)).toBe('APPROVED');
    expect(await store().vest(id, 'CAC_PAYOUT')).toBe('NOT_PENDING');
  });

  it('[rowcount] a vest whose UPDATE did not move the row reports NOT_PENDING, never the decision it did not make', async () => {
    const id = await payout('l9-rowcount');
    // a test-local BEFORE UPDATE trigger swallows the update (0 rows): what a competing writer leaves behind
    adminSql(
      `CREATE FUNCTION commerce.it_swallow_payout_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
       CREATE TRIGGER it_swallow BEFORE UPDATE ON commerce.cac_payout FOR EACH ROW
         WHEN (OLD.id = '${id}') EXECUTE FUNCTION commerce.it_swallow_payout_update()`,
    );
    try {
      expect(await store().vest(id, 'CAC_PAYOUT')).toBe('NOT_PENDING');
      expect(await status(id)).toBe('PENDING_VEST');
    } finally {
      adminSql(
        'DROP TRIGGER it_swallow ON commerce.cac_payout; DROP FUNCTION commerce.it_swallow_payout_update()',
      );
    }
    expect(await store().vest(id, 'CAC_PAYOUT')).toBe('APPROVED'); // control: without the swallow it decides
  });

  it('[DB] the terminal states cannot be left: CLAWED_BACK and PAID are final, APPROVED only advances to PAID', async () => {
    const forbidden = (id: string, to: string) =>
      expect(setStatus(id, to)).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '23514');

    const clawed = await payout('l9-clawed');
    await setStatus(clawed, 'CLAWED_BACK');
    for (const to of ['APPROVED', 'PAID', 'PENDING_VEST']) await forbidden(clawed, to);
    expect(await status(clawed)).toBe('CLAWED_BACK');

    const approved = await payout('l9-approved');
    await setStatus(approved, 'APPROVED');
    for (const to of ['CLAWED_BACK', 'PENDING_VEST']) await forbidden(approved, to);
    await setStatus(approved, 'PAID');
    for (const to of ['APPROVED', 'CLAWED_BACK', 'PENDING_VEST']) await forbidden(approved, to);
    expect(await status(approved)).toBe('PAID');

    const pending = await payout('l9-pending');
    await forbidden(pending, 'PAID'); // a payout cannot skip the approval
    expect(await status(pending)).toBe('PENDING_VEST');
  });
});
