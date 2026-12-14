import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { runTx } from '@prometheus/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CampaignLock from '../src/modules/commerce/infra/campaign-lock.js';
import type * as Locks from '../src/modules/commerce/infra/locks.js';
import { lockCampaignIfApplicable } from '../src/modules/commerce/infra/campaign-seats.js';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Test-local switches on the leaf lock (no production toggle): a recorder of the lock order and a remover for the control. */
const probe = vi.hoisted(() => ({
  trace: [] as Array<{ tx: number; what: 'L1' | 'CAMPAIGN' }>,
  txIds: new WeakMap<object, number>(),
  txSeq: 0,
  noCampaignLock: false,
}));
const txOf = (trx: object): number => {
  let id = probe.txIds.get(trx);
  if (id === undefined) {
    probe.txSeq += 1;
    id = probe.txSeq;
    probe.txIds.set(trx, id);
  }
  return id;
};
vi.mock('../src/modules/commerce/infra/campaign-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof CampaignLock>();
  return {
    ...real,
    lockCampaignIn: (...a: Parameters<typeof real.lockCampaignIn>) => {
      probe.trace.push({ tx: txOf(a[0]), what: 'CAMPAIGN' });
      return probe.noCampaignLock ? Promise.resolve() : real.lockCampaignIn(...a);
    },
  };
});
vi.mock('../src/modules/commerce/infra/locks.js', async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  return {
    ...real,
    lockApplicant: (...a: Parameters<typeof real.lockApplicant>) => {
      probe.trace.push({ tx: txOf(a[0]), what: 'L1' });
      return real.lockApplicant(...a);
    },
  };
});

/**
 * [ADR-S-T7-23b R3][finance/02 3.2 Founding Beta: strictly the first 50 paid students; no customer inside the payment window is refunded for the cap] ONE seat rule: `commerce.campaign_seats_taken()` (paid or
 * open orders). The campaign cap is lowered to (seats now + n) for the test (admin SQL, guard trigger off, restored after) so a run needs a handful of buyers, not fifty. Controls remove the lock and L0.
 */
describe('[ADR-S-T7-23b R3] one seat rule, the leaf lock, no refund inside the window, late payment re-acquires', () => {
  let h: Harness;
  let cat: Catalog;
  const SEED = '5eed0000-0000-4000-8000-00000000be7a';
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'BETA_PRE_VAT', FOUNDING_BETA_ENABLED: 'true' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    setCap(50);
    await h?.close();
  });
  beforeEach(() => {
    probe.trace.length = 0;
    probe.noCampaignLock = false;
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  /** The seed's cap, changed through admin SQL (the table is immutable for every role but the superuser who may switch the guard off). */
  function setCap(cap: number): void {
    adminSql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard;
      UPDATE commerce.price_campaign SET seat_cap = ${String(cap)} WHERE id = '${SEED}';
      ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
  }
  const seatsTaken = async (): Promise<number> =>
    Number(
      (await sql<{ n: number }>`SELECT commerce.campaign_seats_taken(${SEED}::uuid) AS n`.execute(db()))
        .rows[0]?.n,
    );
  /** Cap = the seats held now + `free`: exactly `free` more orders can take the campaign. */
  const openSeats = async (free: number): Promise<void> => {
    setCap((await seatsTaken()) + free);
  };
  const withCampaign = async (orderId: string): Promise<boolean> =>
    (await c.orderRow(orderId)).campaign_id === SEED;

  /** Quote then order; a `409 PRICE_CHANGED` (the last seat went between the quote and the order) re-quotes, as a client does. */
  const place = async (s: Session) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const q = await c.quoteOk(s, [cat.t2, cat.t3]);
      const o = await c.order(s, q['quote_id']);
      if (o.status === 201)
        return { status: 201, orderId: String(o.body['order_id']), attempts: attempt + 1 };
      expect(o.body['code'], JSON.stringify(o.body)).toBe('PRICE_CHANGED');
    }
    throw new Error('the price kept moving');
  };

  it('two concurrent creates for the LAST seat: exactly one gets the campaign, the other is re-priced at the bundle and still orders', async () => {
    await openSeats(1);
    const cap = (await seatsTaken()) + 1;
    const sessions = await Promise.all(
      ['a', 'b'].map((t) => c.buyer(`seat-${t}-${randomUUID().slice(0, 6)}`)),
    );
    const quotes = await Promise.all(sessions.map((s) => c.quoteOk(s, [cat.t2, cat.t3])));
    expect(
      quotes.map((q) => (q['campaign'] as { code: string } | null)?.code),
      'both quotes saw a free seat',
    ).toEqual(['FOUNDING_BETA', 'FOUNDING_BETA']);
    const results = await Promise.all(sessions.map((s, i) => c.order(s, quotes[i]?.['quote_id'])));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = results.findIndex((r) => r.status === 201);
    const loser = 1 - winner;
    expect(results[loser]?.body['code']).toBe('PRICE_CHANGED');
    expect(await withCampaign(String(results[winner]?.body['order_id']))).toBe(true);
    expect(await seatsTaken(), 'the cap is reached, never passed').toBe(cap);
    const again = await place(sessions[loser] as Session);
    expect(await withCampaign(again.orderId), 'the re-priced order carries no campaign').toBe(false);
    expect(await seatsTaken()).toBe(cap);
  }, 300_000);

  it('6 buyers for 3 seats: exactly 3 orders carry the campaign, 3 are priced at the bundle, and the seat count equals the cap', async () => {
    const before = await seatsTaken();
    await openSeats(3);
    const cap = before + 3;
    const sessions = await Promise.all(
      Array.from({ length: 6 }, (_, i) => c.buyer(`seat6-${i}-${randomUUID().slice(0, 4)}`)),
    );
    const placed = await Promise.all(sessions.map((s) => place(s)));
    const flags = await Promise.all(placed.map((p) => withCampaign(p.orderId)));
    expect(flags.filter(Boolean)).toHaveLength(3);
    expect(flags.filter((f) => !f)).toHaveLength(3);
    expect(await seatsTaken()).toBe(cap);
  }, 600_000);

  it('CONTROL (the leaf lock is what keeps the count exact once L0 is narrowed): plain transactions without the lock overshoot the cap, with it they do not', async () => {
    const attempt = async (locked: boolean): Promise<number> => {
      probe.noCampaignLock = !locked;
      await openSeats(3);
      const cap = (await seatsTaken()) + 3;
      const ids = Array.from({ length: 8 }, () => randomUUID());
      await Promise.all(
        ids.map((id, i) =>
          runTx(db(), 'DEFAULT', async (trx) => {
            // the PRODUCTION lock decision (the same function order-create calls); the control removes only the lock itself
            await lockCampaignIfApplicable(trx, {
              catalog: 'BETA_PRE_VAT',
              isAddOn: false,
              orderKind: 'CART',
              campaignsEnabled: true,
            });
            const taken =
              (
                await sql<{ n: number }>`SELECT commerce.campaign_seats_taken(${SEED}::uuid) AS n`.execute(
                  trx,
                )
              ).rows[0]?.n ?? 0;
            if (taken >= cap) return;
            await sql`SELECT pg_sleep(0.15)`.execute(trx);
            await sql`INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, founding_beta_applied, campaign_id, campaign_pct, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
              VALUES (${id}::uuid, ${`PRM-2027-RACE${String(i).padStart(6, '0')}`}, 's', 'BETA_PRE_VAT', '{}', ${'e'.repeat(64)}, 'PENDING_PAYMENT', true, ${SEED}::uuid, 30, 'AZ', 'PRE_STS_BETA', 1, 1, 1, now() + interval '1 hour')`.execute(
              trx,
            );
          }),
        ),
      );
      const over = (await seatsTaken()) - cap;
      adminSql(`DELETE FROM commerce."order" WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`);
      return over;
    };
    expect(await attempt(true), 'with the lock: exactly the cap').toBe(0);
    expect(await attempt(false), 'without it: more than the cap').toBeGreaterThan(0);
    probe.noCampaignLock = false;
  }, 300_000);

  it('[review M-1] CONTROL: with L0 out of the picture (plain transactions) a FULL campaign still serialises creates: a second create waits for the first, so a seat released between an unlocked "full" read and the pricing cannot be taken twice; without the lock it does not wait', async () => {
    await openSeats(0); // cap = seats held now: the campaign is full
    expect(await seatsTaken()).toBeGreaterThanOrEqual(1);
    const ctx = {
      catalog: 'BETA_PRE_VAT',
      isAddOn: false,
      orderKind: 'CART',
      campaignsEnabled: true,
    } as const;
    const waits = async (locked: boolean): Promise<boolean> => {
      probe.noCampaignLock = !locked;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let firstHolds: () => void = () => undefined;
      const holding = new Promise<void>((r) => (firstHolds = r));
      const first = runTx(db(), 'DEFAULT', async (trx) => {
        await lockCampaignIfApplicable(trx, ctx);
        firstHolds();
        await gate;
      });
      await holding;
      let secondDone = false;
      const second = runTx(db(), 'DEFAULT', async (trx) => {
        await lockCampaignIfApplicable(trx, ctx);
        secondDone = true;
      });
      await new Promise((r) => setTimeout(r, 600));
      const blocked = !secondDone;
      release();
      await Promise.all([first, second]);
      return blocked;
    };
    try {
      expect(await waits(true), 'the full campaign took the lock: the second create waits').toBe(true);
      expect(await waits(false), 'control: without the lock nothing waits').toBe(false);
    } finally {
      probe.noCampaignLock = false;
    }
  }, 120_000);

  it('an order that holds its seat pays INSIDE its window even when the campaign is full (never refunded for the cap); a later buyer is priced at the bundle', async () => {
    await openSeats(1);
    const cap = (await seatsTaken()) + 1;
    const a = await place(await c.buyer(`inwin-a-${randomUUID().slice(0, 6)}`));
    expect(await withCampaign(a.orderId)).toBe(true);
    const full = await place(await c.buyer(`inwin-b-${randomUUID().slice(0, 6)}`));
    expect(await withCampaign(full.orderId), 'the campaign is full: the next order is at the bundle').toBe(
      false,
    );
    const row = await c.orderRow(a.orderId);
    expect(await c.payStatus(row.provider_payment_intent_id ?? '')).toBe('PAID');
    expect((await c.orderRow(a.orderId)).campaign_id).toBe(SEED);
    expect(await seatsTaken(), 'paying changes no seat count').toBe(cap);
  }, 300_000);

  it('seat release: an expired (cancelled, unpaid) campaign order frees its seat; the next buyer takes it', async () => {
    await openSeats(1);
    const a = await place(await c.buyer(`rel-a-${randomUUID().slice(0, 6)}`));
    expect(await withCampaign(a.orderId)).toBe(true);
    const before = await seatsTaken();
    const closeId = await h.runtime.commerce.orders.requestClose(a.orderId, 'WINDOW_EXPIRED');
    if (closeId !== undefined) await h.runtime.commerce.driver.kick(closeId);
    await c.settle();
    expect((await c.orderRow(a.orderId)).status).toBe('CANCELLED');
    expect(await seatsTaken(), 'the seat is free again').toBe(before - 1);
    const b = await place(await c.buyer(`rel-b-${randomUUID().slice(0, 6)}`));
    expect(await withCampaign(b.orderId)).toBe(true);
  }, 300_000);

  /** A close that never reached Stripe (ops / crash): the order is CANCELLED but its intent can still succeed. A real window close cancels the intent first, so no late success can follow it. */
  const forceCancelled = async (orderId: string) => {
    await db()
      .updateTable('commerce.order')
      .set({ status: 'CANCELLED', close_reason: 'OPS' })
      .where('id', '=', orderId)
      .execute();
  };

  it('late payment: the seat its expiry released is still free -> PAID with its campaign; retaken meanwhile -> FAILED with a FULL_REFUND, and the seats never pass the cap', async () => {
    // free seat
    await openSeats(1);
    const early = await place(await c.buyer(`late-a-${randomUUID().slice(0, 6)}`));
    const earlyRow = await c.orderRow(early.orderId);
    await forceCancelled(early.orderId);
    expect((await c.orderRow(early.orderId)).status).toBe('CANCELLED');
    expect(
      await c.payStatus(earlyRow.provider_payment_intent_id ?? ''),
      'seat free: the late payment lands',
    ).toBe('PAID');
    expect((await c.orderRow(early.orderId)).campaign_id).toBe(SEED);

    // retaken
    await openSeats(1);
    const first = await place(await c.buyer(`late-b-${randomUUID().slice(0, 6)}`));
    const firstRow = await c.orderRow(first.orderId);
    await forceCancelled(first.orderId);
    const taker = await place(await c.buyer(`late-c-${randomUUID().slice(0, 6)}`));
    expect(await withCampaign(taker.orderId), 'another buyer took the released seat').toBe(true);
    const cap = await seatsTaken();
    expect(
      await c.payStatus(firstRow.provider_payment_intent_id ?? ''),
      'seat gone: the late payment is refused',
    ).toBe('FAILED');
    expect(
      (await c.obligations(first.orderId)).filter((o) => o.kind === 'FULL_REFUND'),
      'exactly one full refund',
    ).toHaveLength(1);
    expect(await seatsTaken(), 'a refused late payment takes no seat').toBe(cap);
  }, 600_000);

  it('lock set: the campaign lock is taken AFTER the buyer lock, once, whenever the campaign applies to the order (a full campaign included)', async () => {
    await openSeats(1);
    const s = await c.buyer(`trace-a-${randomUUID().slice(0, 6)}`);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    probe.trace.length = 0;
    const o = await c.order(s, q['quote_id']);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const txs = new Set(probe.trace.map((t) => t.tx));
    const campaignTx = [...txs].filter((tx) => probe.trace.some((t) => t.tx === tx && t.what === 'CAMPAIGN'));
    expect(campaignTx, 'one transaction took the campaign lock').toHaveLength(1);
    const mine = probe.trace.filter((t) => t.tx === campaignTx[0]).map((t) => t.what);
    expect(mine.filter((w) => w === 'CAMPAIGN')).toHaveLength(1);
    expect(mine.at(-1), 'the campaign lock is the last lock taken').toBe('CAMPAIGN');
    expect(mine.indexOf('L1'), 'after the buyer').toBeGreaterThanOrEqual(0);

    // the campaign is now full: the next order STILL takes the campaign lock (review M-1: an unlocked "full" read must never decide to skip it)
    const s2 = await c.buyer(`trace-b-${randomUUID().slice(0, 6)}`);
    const q2 = await c.quoteOk(s2, [cat.t2, cat.t3]);
    probe.trace.length = 0;
    expect((await c.order(s2, q2['quote_id'])).status).toBe(201);
    expect(
      probe.trace.filter((t) => t.what === 'CAMPAIGN'),
      'a full campaign still takes the lock, once',
    ).toHaveLength(1);
  }, 300_000);
});
