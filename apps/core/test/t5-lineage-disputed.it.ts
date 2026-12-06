import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lineageDisputedIn, type LineageRefs } from '../src/modules/commerce/infra/lineage.js';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T5-G3][ENG-T5 section 0 rule 4][TECH_CONSULT-9 H3] `lineageDisputed`: the 7 Stripe dispute statuses x {chargeback
 * activated, not}, over a multi-leg lineage (order + PaymentIntent of each leg). Controls: the T4 formula
 * (`!= 'warning_closed'`) and the formula without the `chargeback_activated_at` clause each disagree with the matrix.
 */
const STATUSES = [
  'needs_response',
  'under_review',
  'warning_needs_response',
  'warning_under_review',
  'warning_closed',
  'won',
  'lost',
] as const;

const expected = (status: string, activated: boolean): boolean => {
  if (status === 'warning_closed') return false;
  if (status === 'won') return activated; // locked only AFTER a chargeback (until the T7 Ops unlock)
  return true;
};

describe('[T5-G3][H3] lineageDisputed matrix', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });

  /** Two PAID orders = a two-leg lineage; a dispute row is placed on the SECOND leg only (by order, or by PaymentIntent). */
  const lineage = async (tag: string): Promise<{ refs: LineageRefs; legOrder: string; legPi: string }> => {
    const s = await c.buyer(tag);
    const first = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(first.intentId)).toBe('PAID');
    const second = await c.placeOrder(s, [cat.t1]);
    expect(await c.payStatus(second.intentId)).toBe('PAID');
    return {
      refs: {
        orderIds: [first.orderId, second.orderId].sort(),
        paymentIntentIds: [first.intentId, second.intentId].sort(),
      },
      legOrder: second.orderId,
      legPi: second.intentId,
    };
  };

  const seedDispute = async (
    orderId: string | null,
    pi: string | null,
    status: string | null,
    activated: boolean,
  ): Promise<string> => {
    const id = randomUUID();
    await sql`INSERT INTO commerce.settlement_obligation
        (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status, dispute_status, chargeback_activated_at)
      VALUES (${id}::uuid, ${`dispute:${id}`}, 'DISPUTE', ${orderId}::uuid, ${pi}, 'T5_MATRIX', 'SUCCEEDED', ${status},
              ${activated ? new Date() : null})`.execute(h.runtime.db);
    return id;
  };

  const t4Formula = async (refs: LineageRefs): Promise<boolean> => {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM commerce.settlement_obligation so
       WHERE so.kind = 'DISPUTE'
         AND (so.order_id = ANY(${[...refs.orderIds]}::uuid[]) OR so.payment_intent_id = ANY(${[...refs.paymentIntentIds]}::text[]))
         AND (so.dispute_status IS NULL OR so.dispute_status != 'warning_closed')`.execute(h.runtime.db);
    return (rows[0]?.n ?? 0) > 0;
  };

  it('no dispute row on the lineage: not disputed', async () => {
    const l = await lineage('lin-none');
    expect(await lineageDisputedIn(h.runtime.db, l.refs)).toBe(false);
  });

  it.each(STATUSES.flatMap((s) => [true, false].map((a) => [s, a] as const)))(
    'status %s, chargeback activated=%s, dispute on the second leg by PaymentIntent',
    async (status, activated) => {
      const l = await lineage(`lin-${status}-${activated}`);
      await seedDispute(null, l.legPi, status, activated);
      expect(await lineageDisputedIn(h.runtime.db, l.refs)).toBe(expected(status, activated));
    },
  );

  it('an unknown dispute status (NULL) is disputed; a dispute matched by ORDER id on any leg counts', async () => {
    const a = await lineage('lin-null');
    await seedDispute(null, a.legPi, null, false);
    expect(await lineageDisputedIn(h.runtime.db, a.refs)).toBe(true);
    const b = await lineage('lin-by-order');
    await seedDispute(b.legOrder, null, 'needs_response', true);
    expect(await lineageDisputedIn(h.runtime.db, b.refs)).toBe(true);
  });

  it('an order in status DISPUTED anywhere on the lineage is disputed, with no dispute row at all', async () => {
    const l = await lineage('lin-order-status');
    await sql`UPDATE commerce."order" SET status = 'DISPUTED' WHERE id = ${l.legOrder}::uuid`.execute(
      h.runtime.db,
    );
    expect(await lineageDisputedIn(h.runtime.db, l.refs)).toBe(true);
  });

  it('a dispute of ANOTHER lineage never locks this one', async () => {
    const mine = await lineage('lin-mine');
    const other = await lineage('lin-other');
    await seedDispute(null, other.legPi, 'needs_response', true);
    expect(await lineageDisputedIn(h.runtime.db, mine.refs)).toBe(false);
  });

  it('reference (a query reimplemented in this test, not a production switch): the T4 formula (anything but warning_closed locks) would wrongly lock a FIRST-SEEN won', async () => {
    const l = await lineage('lin-ctl-t4');
    await seedDispute(null, l.legPi, 'won', false);
    expect(await lineageDisputedIn(h.runtime.db, l.refs)).toBe(false); // H3: a first-seen won does not lock
    expect(await t4Formula(l.refs)).toBe(true); // the T4 formula would: the matrix test above fails on it
  });

  it('reference (a query reimplemented in this test, not a production switch): a predicate without the chargeback_activated_at clause cannot lock a won AFTER a chargeback', async () => {
    const l = await lineage('lin-ctl-activated');
    await seedDispute(null, l.legPi, 'won', true);
    expect(await lineageDisputedIn(h.runtime.db, l.refs)).toBe(true);
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM commerce.settlement_obligation so
       WHERE so.kind = 'DISPUTE' AND so.payment_intent_id = ${l.legPi}
         AND (so.dispute_status IS NULL OR so.dispute_status IN ('needs_response','under_review','warning_needs_response','warning_under_review','lost'))`.execute(
      h.runtime.db,
    );
    expect(rows[0]?.n).toBe(0); // the clause-less predicate sees nothing: the activated clause is what locks
  });

  it('the dispute writer stamps chargeback_activated_at on an ACTIVE chargeback only (not on warning_* nor a first-seen won)', async () => {
    const s = await c.buyer('lin-writer');
    const { intentId } = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    const stamp = async (): Promise<boolean> => {
      const r = await sql<{ a: boolean }>`
        SELECT chargeback_activated_at IS NOT NULL AS a FROM commerce.settlement_obligation
         WHERE kind = 'DISPUTE' AND payment_intent_id = ${intentId}`.execute(h.runtime.db);
      return r.rows[0]?.a === true;
    };
    await c.webhook(
      c.fake().signedDispute(intentId, {
        disputeId: 'dp_t5_writer',
        status: 'warning_needs_response',
        amountCents: 100n,
      }),
    );
    await c.settle();
    expect(await stamp()).toBe(false);
    await c.webhook(
      c.fake().signedDispute(intentId, {
        disputeId: 'dp_t5_writer',
        type: 'charge.dispute.updated',
        status: 'needs_response',
        amountCents: 100n,
      }),
    );
    await c.settle();
    expect(await stamp()).toBe(true);
    await c.webhook(
      c.fake().signedDispute(intentId, {
        disputeId: 'dp_t5_writer',
        type: 'charge.dispute.closed',
        status: 'won',
        amountCents: 100n,
      }),
    );
    await c.settle();
    expect(await stamp()).toBe(true); // survives the `won`
  });

  /** The swap of the student's T3 application to the equal-tier T3b, through the API: 200, or the lineage lock 409. */
  const swapAttempt = async (tag: string, disputeEvents: Array<{ type?: string; status: string }>) => {
    const s = await c.buyer(tag);
    const { intentId } = await c.placeOrder(s, [cat.t3, cat.t2]);
    expect(await c.payStatus(intentId)).toBe('PAID');
    await c.eligible(s.applicantId, [cat.t3b]);
    const disputeId = `dp_${tag.replaceAll('-', '')}`; // Stripe ids are alphanumeric: the webhook drops anything else
    for (const e of disputeEvents) {
      await c.webhook(
        c.fake().signedDispute(intentId, {
          disputeId,
          ...(e.type === undefined ? {} : { type: e.type }),
          status: e.status,
          amountCents: 100n,
        }),
      );
      await c.settle();
    }
    const app = await h.runtime.db
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t3.program_id)
      .executeTakeFirstOrThrow();
    const swap = await call(h, 'POST', `/api/v1/applications/${app.id}/swap`, {
      token: s.accessToken,
      idem: true,
      body: { new_program_id: cat.t3b.program_id, admission_season: cat.t3b.admission_season },
    });
    const rows = await sql<{ a: boolean; s: string | null }>`
      SELECT chargeback_activated_at IS NOT NULL AS a, dispute_status AS s FROM commerce.settlement_obligation
       WHERE kind = 'DISPUTE' AND payment_intent_id = ${intentId}`.execute(h.runtime.db);
    return { swap, activated: rows.rows.some((r) => r.a), seen: rows.rows.map((r) => r.s) };
  };

  it('webhook-driven: a dispute whose FIRST event is `won` never activates the chargeback and the swap is allowed (H3 writer negative case)', async () => {
    const r = await swapAttempt('lin-first-won', [{ type: 'charge.dispute.closed', status: 'won' }]);
    expect(r.seen).toEqual(['won']); // the dispute row exists (the assertions below are not vacuous)
    expect(r.activated).toBe(false);
    expect(r.swap.status, JSON.stringify(r.swap.body)).toBe(200);
  });

  it('webhook-driven control: the same `won` AFTER an active chargeback (needs_response first) keeps the lineage swap-locked', async () => {
    const r = await swapAttempt('lin-won-after', [
      { status: 'needs_response' },
      { type: 'charge.dispute.closed', status: 'won' },
    ]);
    expect(r.seen).toEqual(['won']);
    expect(r.activated).toBe(true);
    expect([r.swap.status, r.swap.body['code']]).toEqual([409, 'SWAP_LOCKED']);
  });
});
