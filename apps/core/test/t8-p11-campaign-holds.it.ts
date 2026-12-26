import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import { DbBusyError, runTx } from '@prometheus/db';
import { mayHoldSeat, type HoldOrigin } from '../src/modules/commerce/domain/campaign-hold.js';
import type * as CampaignHolds from '../src/modules/commerce/infra/campaign-holds.js';
import { recordHoldSignalIn, seatStandingIn } from '../src/modules/commerce/infra/campaign-holds.js';
import type * as CampaignLock from '../src/modules/commerce/infra/campaign-lock.js';
import { lockCampaignIfApplicable } from '../src/modules/commerce/infra/campaign-seats.js';
import { CommerceRunner, type Trx } from '../src/modules/commerce/infra/commerce-runner.js';
import { UNKNOWN_ORIGIN } from '../src/modules/commerce/index.js';
import { parkedOrDone } from './support/lock-wait.js';
import { captureEvents } from './support/voice-it.js';
import { call, openHarness, PASS, type CallResult, type Harness, type Session } from './support/core-it.js';
import {
  FOUNDING_BETA_ID,
  openSeatHeadroom,
  readSeatCap,
  seatsTakenNow,
  setSeatCap,
} from './support/campaign-seats-it.js';
import { adminSql, attestations, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Test-local recorder (no production toggle) of which transaction took the campaign lock and which asked the buyer's seat standing, in order. */
const probe = vi.hoisted(() => ({
  trace: [] as Array<{ tx: object; what: 'CAMPAIGN' | 'STANDING' }>,
}));
vi.mock('../src/modules/commerce/infra/campaign-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof CampaignLock>();
  return {
    ...real,
    lockCampaignIn: (...a: Parameters<typeof real.lockCampaignIn>) => {
      probe.trace.push({ tx: a[0], what: 'CAMPAIGN' });
      return real.lockCampaignIn(...a);
    },
  };
});
vi.mock('../src/modules/commerce/infra/campaign-holds.js', async (importOriginal) => {
  const real = await importOriginal<typeof CampaignHolds>();
  return {
    ...real,
    seatStandingIn: (...a: Parameters<typeof real.seatStandingIn>) => {
      probe.trace.push({ tx: a[0], what: 'STANDING' });
      return real.seatStandingIn(...a);
    },
  };
});

/** A network the harness declares as trusted NAT (TEST-NET-3). */
const TRUSTED = '203.0.113.7';

/** A public documentation-range address no other test uses (the dev harness otherwise sends private ones, which the cap skips). */
const publicIp = () => `198.51.${String(randomInt(0, 255))}.${String(randomInt(1, 254))}`;

describe('[T8-P11][ADR-S-T8-11] a campaign seat cannot be squatted', () => {
  let h: Harness;
  let cat: Catalog;
  let restoreCap: (() => void) | undefined;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'BETA_PRE_VAT',
      CAMPAIGNS_ENABLED: 'true',
      TRUSTED_NAT_CIDRS: '203.0.113.0/24',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterEach(() => removePlanted());
  beforeEach(() => {
    restoreCap?.();
    restoreCap = openSeatHeadroom(60);
  });
  afterAll(async () => {
    // the database is shared with later files: hand back every seat still held, so the restored cap is not left oversold
    if (buyers.length > 0)
      adminSql(
        `UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'OPS'
          WHERE status IN ('PENDING_PAYMENT','PENDING_PARENT') AND applicant_id IN (${buyers.map((id) => `'${id}'`).join(',')})`,
      );
    restoreCap?.();
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const items = (): CartItem[] => [cat.t2, cat.t3];
  const buyers: string[] = [];
  const planted: string[] = [];
  const removePlanted = (): void => {
    if (planted.length === 0) return;
    const ids = planted
      .splice(0)
      .map((id) => `'${id}'`)
      .join(',');
    adminSql(`DELETE FROM commerce.campaign_hold_signal WHERE order_id IN (${ids});
      DELETE FROM commerce."order" WHERE id IN (${ids})`);
  };
  const buyer = async (tag: string) => {
    const s = await c.buyer(`hold-${tag}-${randomUUID().slice(0, 6)}`);
    buyers.push(s.applicantId);
    return s;
  };

  const orderFrom = (s: Session, quoteId: unknown, ip?: string, over: Record<string, unknown> = {}) =>
    c.order(s, quoteId, over, ip === undefined ? {} : { 'cf-connecting-ip': ip });

  const rowOf = (res: CallResult) => {
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return c.orderRow(String(res.body['order_id']));
  };

  /** Quote (from a private address, so it is campaign-priced) and order from `ip`. */
  const attempt = async (tag: string, ip: string) => {
    const s = await buyer(tag);
    const q = await c.quoteOk(s, items());
    return { s, quoteId: q['quote_id'], res: await orderFrom(s, q['quote_id'], ip) };
  };
  const holdsSeat = async (tag: string, ip: string) => {
    const { res } = await attempt(tag, ip);
    return (await rowOf(res)).campaign_id;
  };

  const quoteFrom = (s: Session, ip: string) =>
    call(h, 'POST', '/api/v1/cart/quote', {
      token: s.accessToken,
      idem: true,
      ip,
      body: { items: items() },
    });

  /**
   * Fires every order at once. The HTTP lane of the commerce runner admits 8 transactions and queues 32 (`HTTP_SEMAPHORE`); the rest of a burst is
   * shed at once with 503 SERVICE_UNAVAILABLE "commerce queue full". A client retries, so those are fired again together until each has a final
   * answer. `shed` is how many 503 answers there were; `dbFailures` is every database failure the HTTP lane saw, retried ones included.
   */
  const fireAll = async (orders: ReadonlyArray<() => Promise<CallResult>>) => {
    const lane = CommerceRunner.prototype as unknown as { mapHttp: (error: unknown) => unknown };
    const real = lane.mapHttp;
    const dbFailures: string[] = [];
    let seen = 0;
    const spy = vi.spyOn(lane, 'mapHttp').mockImplementation(function (this: unknown, error: unknown) {
      seen += 1;
      const cause = error instanceof DbBusyError ? error : (error as { cause?: unknown }).cause;
      if (cause instanceof DbBusyError) dbFailures.push(cause.failure);
      return real.call(this, error);
    });
    const results: CallResult[] = [];
    let waiting = orders.map((_, i) => i);
    const details: unknown[] = [];
    try {
      for (let round = 0; round < 50 && waiting.length > 0; round += 1) {
        const answers = await Promise.all(waiting.map((i) => (orders[i] as () => Promise<CallResult>)()));
        waiting = waiting.filter((i, n) => {
          const answer = answers[n] as CallResult;
          results[i] = answer;
          if (answer.status === 503) details.push(answer.body['detail']);
          return answer.status === 503 && answer.body['code'] === 'SERVICE_UNAVAILABLE';
        });
      }
    } finally {
      spy.mockRestore();
    }
    expect(waiting, 'every order has a final answer').toEqual([]);
    expect(results.map((r) => r.status).filter((st) => st >= 500)).toEqual([]);
    // the recorder is live: every 503 passed through it (a full queue is one without a database failure)
    expect(seen).toBeGreaterThanOrEqual(details.length);
    // the queue bound sheds them, never a lock wait: neither L0 (3 s) nor the 200 ms of the later locks
    expect(details.filter((d) => d !== 'commerce queue full')).toEqual([]);
    expect(dbFailures).not.toContain('DEADLOCK');
    return { results, shed: details.length };
  };

  const racersFor = async (tag: string, n: number) => {
    const racers: Array<{ s: Session; quoteId: unknown }> = [];
    for (let i = 0; i < n; i += 1) {
      const s = await buyer(`${tag}${String(i)}`);
      racers.push({ s, quoteId: (await c.quoteOk(s, items()))['quote_id'] });
    }
    return racers;
  };

  /** Open orders written directly (no app, no L0): the seats or address holds a control starts from. Returns their ids. */
  const plantOrders = async (ex: Trx | ReturnType<typeof db>, count: number): Promise<string[]> => {
    const ids = Array.from({ length: count }, () => randomUUID());
    for (const id of ids)
      await sql`INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, campaign_id, campaign_pct, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at)
        VALUES (${id}::uuid, ${`PRM-2027-R4${id.replaceAll('-', '').slice(-10).toUpperCase()}`}, 's', 'BETA_PRE_VAT', '{}', ${'e'.repeat(64)}, 'PENDING_PAYMENT', ${FOUNDING_BETA_ID}::uuid, 30, 'AZ', 'PRE_STS_BETA', 1, 1, 1, now() + interval '1 hour')`.execute(
        ex,
      );
    planted.push(...ids);
    return ids;
  };

  /**
   * Two plain transactions (L0 out of the picture, as the leaf-lock control of `t7-mr-campaign-seats`) ask for the last place with the PRODUCTION lock
   * decision, reads and rule. A holds the lock, has checked and not yet written when B arrives; B parks on the lock. `check` is made under the lock (what
   * order-create does) or before it: a stale answer then lets B through after A.
   */
  const lastPlaceRace = async (
    check: (trx: Trx) => Promise<boolean>,
    when: 'UNDER_LOCK' | 'BEFORE_LOCK',
    origin: HoldOrigin,
  ): Promise<void> => {
    let aChecked: () => void = () => undefined;
    const aHolds = new Promise<void>((r) => (aChecked = r));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let bRead: () => void = () => undefined;
    const bHasRead = new Promise<void>((r) => (bRead = r));
    const claim = (beforeLock: () => void, beforeWrite: () => Promise<void>) =>
      runTx(db(), 'DEFAULT', async (trx) => {
        const early = when === 'BEFORE_LOCK' ? await check(trx) : undefined;
        beforeLock();
        await lockCampaignIfApplicable(trx, {
          catalog: 'BETA_PRE_VAT',
          isAddOn: false,
          orderKind: 'CART',
          campaignsEnabled: true,
        });
        const may = early ?? (await check(trx));
        await beforeWrite();
        if (!may) return;
        const [orderId] = await plantOrders(trx, 1);
        await recordHoldSignalIn(trx, orderId as string, FOUNDING_BETA_ID, origin);
      });
    const a = claim(
      () => undefined,
      () => {
        aChecked();
        return gate;
      },
    );
    let b: Promise<void> | undefined;
    try {
      await aHolds;
      b = claim(bRead, () => Promise.resolve());
      if (when === 'BEFORE_LOCK') await bHasRead;
      expect(await parkedOrDone(db(), b)).toBe('PARKED');
    } finally {
      release();
      await Promise.all([a, b]);
    }
  };

  it('2 open holds per public address: the third order is refused at the new price, and its quote already says so (control: another address)', async () => {
    const ip = publicIp();
    expect(await holdsSeat('a', ip)).toBe(FOUNDING_BETA_ID);
    const second = await attempt('b', ip);
    expect((await rowOf(second.res)).campaign_id).toBe(FOUNDING_BETA_ID);
    const third = await attempt('c', ip);
    expect(third.res.status, JSON.stringify(third.res.body)).toBe(409);
    expect(third.res.body['code']).toBe('PRICE_CHANGED');
    // the quote from that address carries the ordinary price, and that order goes through
    const requote = await quoteFrom(third.s, ip);
    expect(requote.status, JSON.stringify(requote.body)).toBe(201);
    expect((await rowOf(await orderFrom(third.s, requote.body['quote_id'], ip))).campaign_id).toBeNull();
    expect(await holdsSeat('d', publicIp())).toBe(FOUNDING_BETA_ID);

    const signals = await db()
      .selectFrom('commerce.campaign_hold_signal')
      .select(['ip_hmac', 'trusted_net'])
      .where('order_id', '=', String(second.res.body['order_id']))
      .execute();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.ip_hmac).toMatch(/^[0-9a-f]{32}$/);
    expect(signals[0]?.trusted_net).toBe(false);

    // a hold that is released no longer counts
    adminSql(
      `UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'OPS' WHERE id = '${String(second.res.body['order_id'])}'`,
    );
    expect(await holdsSeat('e', ip)).toBe(FOUNDING_BETA_ID);
  });

  it('6 buyers order at once from one address: exactly 2 hold the campaign price, 4 get the ordinary price, no 500 and no 40P01', async () => {
    const ip = publicIp();
    const racers = await racersFor('ip-burst', 6);
    probe.trace.length = 0;
    const { results } = await fireAll(racers.map((r) => () => orderFrom(r.s, r.quoteId, ip)));
    // order-create asks the address cap under the campaign's leaf lock, in that order, in every transaction that took it
    const locked = new Set(probe.trace.filter((t) => t.what === 'CAMPAIGN').map((t) => t.tx));
    expect(locked.size).toBeGreaterThanOrEqual(6);
    for (const tx of locked)
      expect(probe.trace.filter((t) => t.tx === tx).map((t) => t.what)).toEqual(['CAMPAIGN', 'STANDING']);

    const winners = results.filter((r) => r.status === 201);
    expect(winners).toHaveLength(2);
    for (const won of winners) expect((await rowOf(won)).campaign_id).toBe(FOUNDING_BETA_ID);
    const losers = racers.filter((_, i) => results[i]?.status !== 201);
    expect(results.filter((r) => r.status !== 201).map((r) => r.body['code'])).toEqual(
      Array.from({ length: 4 }, () => 'PRICE_CHANGED'),
    );
    for (const loser of losers) {
      const requote = await quoteFrom(loser.s, ip);
      const placed = await orderFrom(loser.s, requote.body['quote_id'], ip);
      expect((await rowOf(placed)).campaign_id).toBeNull();
    }
  });

  it('CONTROL: an address cap checked outside the leaf lock lets a third hold through; under it, it stops at 2', async () => {
    const run = async (when: 'UNDER_LOCK' | 'BEFORE_LOCK'): Promise<number> => {
      const origin: HoldOrigin = { ipRef: randomBytes(16).toString('hex'), trustedNet: false };
      const [first] = await plantOrders(db(), 1);
      await recordHoldSignalIn(db(), first as string, FOUNDING_BETA_ID, origin);
      const standing = () =>
        seatStandingIn(db(), {
          applicantId: randomUUID(),
          campaignId: FOUNDING_BETA_ID,
          origin,
          excludeOrderIds: [],
        });
      await lastPlaceRace(
        async (trx) =>
          mayHoldSeat(
            origin,
            await seatStandingIn(trx, {
              applicantId: randomUUID(),
              campaignId: FOUNDING_BETA_ID,
              origin,
              excludeOrderIds: [],
            }),
          ),
        when,
        origin,
      );
      return (await standing()).openHoldsFromOrigin;
    };
    expect(await run('UNDER_LOCK')).toBe(2);
    expect(await run('BEFORE_LOCK')).toBe(3);
  });

  it('5 open holds inside TRUSTED_NAT_CIDRS, not 6', async () => {
    const seats: Array<string | null> = [];
    for (let i = 0; i < 5; i += 1) seats.push(await holdsSeat(`nat${String(i)}`, TRUSTED));
    expect(seats).toEqual(Array.from({ length: 5 }, () => FOUNDING_BETA_ID));
    const sixth = await attempt('nat6', TRUSTED);
    expect(sixth.res.body['code']).toBe('PRICE_CHANGED');
  });

  it('a private address is unknown: the address cap does not apply and nothing about it is stored', async () => {
    const ip = `10.9.${String(randomInt(0, 255))}.9`;
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const row = await rowOf((await attempt(`priv${String(i)}`, ip)).res);
      expect(row.campaign_id).toBe(FOUNDING_BETA_ID);
      ids.push(row.id);
    }
    const signals = await db()
      .selectFrom('commerce.campaign_hold_signal')
      .select('order_id')
      .where('order_id', 'in', ids)
      .execute();
    expect(signals).toEqual([]);
  });

  it('IPv6 addresses of one /64 share the cap (control: the neighbouring /64)', async () => {
    const net = `2001:db8:${randomInt(1, 0xffff).toString(16)}`;
    expect(await holdsSeat('v6a', `${net}:1::1`)).toBe(FOUNDING_BETA_ID);
    expect(await holdsSeat('v6b', `${net}:1::2`)).toBe(FOUNDING_BETA_ID);
    expect((await attempt('v6c', `${net}:1:ffff::3`)).res.body['code']).toBe('PRICE_CHANGED');
    expect(await holdsSeat('v6d', `${net}:2::1`)).toBe(FOUNDING_BETA_ID);
  });

  it('a campaign-priced order needs a passed Turnstile check; an order at the ordinary price does not', async () => {
    const s = await buyer('turnstile');
    const q = await c.quoteOk(s, items());
    const body = { quote_id: q['quote_id'], attestations: attestations() };
    const post = (path: string, extra: Record<string, unknown>) =>
      call(h, 'POST', path, { token: s.accessToken, idem: true, body: { ...body, ...extra } });
    for (const extra of [{}, { turnstile_token: 'not-a-passed-token' }]) {
      const refused = await post('/api/v1/orders', extra);
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body['code']).toBe('TURNSTILE_FAILED');
    }
    const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    expect(link.body['code']).toBe('TURNSTILE_FAILED');
    expect(
      await db()
        .selectFrom('commerce.order')
        .select('id')
        .where('applicant_id', '=', s.applicantId)
        .execute(),
    ).toEqual([]);
    expect((await post('/api/v1/orders', { turnstile_token: PASS })).status).toBe(201);

    // control: no seat left, the quote carries no campaign, no token is asked
    setSeatCap(seatsTakenNow());
    const other = await buyer('turnstile-full');
    const plain = await c.quoteOk(other, items());
    const ok = await call(h, 'POST', '/api/v1/orders', {
      token: other.accessToken,
      idem: true,
      body: { quote_id: plain['quote_id'], attestations: attestations() },
      headers: { 'x-test-ip-country': 'AZ' },
    });
    expect((await rowOf(ok)).campaign_id).toBeNull();
  });

  it('one paid seat per buyer: the late payment of an abandoned campaign order is refunded once another of theirs is paid; the paying order never counts against itself', async () => {
    const abandon = async (s: Session) => {
      const placed = await c.placeOrder(s, items());
      adminSql(
        `UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'OPS' WHERE id = '${placed.orderId}'`,
      );
      return placed;
    };
    // control first: a late payment with no other seat keeps the campaign price
    const alone = await abandon(await buyer('late-alone'));
    await c.pay(alone.intentId);
    expect((await c.orderRow(alone.orderId)).status).toBe('PAID');

    const s = await buyer('second-seat');
    const first = await abandon(s);
    const second = await c.placeOrder(s, items());
    expect((await c.orderRow(second.orderId)).campaign_id).toBe(FOUNDING_BETA_ID);
    const standing = (excludeOrderIds: readonly string[]) =>
      seatStandingIn(db(), {
        applicantId: s.applicantId,
        campaignId: FOUNDING_BETA_ID,
        origin: UNKNOWN_ORIGIN,
        excludeOrderIds,
      });
    expect((await standing([second.orderId])).hasOtherSeat).toBe(false);
    expect((await standing([])).hasOtherSeat).toBe(true);
    await c.pay(second.intentId);
    expect((await c.orderRow(second.orderId)).status).toBe('PAID');

    await c.pay(first.intentId);
    await c.approveRefunds();
    expect((await c.orderRow(first.orderId)).status).toBe('FAILED');

    // with a paid seat, a later cart of the same buyer is priced without the campaign
    const q = await c.quoteOk(s, [cat.t3b, cat.t1]);
    expect((await rowOf(await orderFrom(s, q['quote_id']))).campaign_id).toBeNull();
  });

  it('51 racers for 50 free seats: exactly 50 campaign orders, the 51st is offered the ordinary price, no 5xx', async () => {
    const racers = await racersFor('race', 51);
    setSeatCap(seatsTakenNow() + 50);
    const before = seatsTakenNow();
    const { results, shed } = await fireAll(racers.map((r) => () => orderFrom(r.s, r.quoteId)));
    // 51 at once is more than the 8 + 32 the lane holds, so this burst does meet the bound
    expect(shed).toBeGreaterThan(0);
    const refused = results.filter((r) => r.status !== 201);
    expect(refused.map((r) => r.body['code'])).toEqual(['PRICE_CHANGED']);
    expect(seatsTakenNow() - before).toBe(50);
    expect(seatsTakenNow()).toBe(readSeatCap());
    const loser = racers[results.findIndex((r) => r.status !== 201)];
    if (loser === undefined) throw new Error('one buyer must lose');
    const requote = await c.quoteOk(loser.s, items());
    expect((await rowOf(await orderFrom(loser.s, requote['quote_id']))).campaign_id).toBeNull();
  });

  it('CONTROL: 51 buyers for 50 seats oversell when the seat count is read outside the leaf lock; under it, 50', async () => {
    const run = async (when: 'UNDER_LOCK' | 'BEFORE_LOCK'): Promise<number> => {
      const before = seatsTakenNow();
      const cap = before + 50;
      setSeatCap(cap);
      // buyers 1 to 49 hold their seats; buyers 50 and 51 race for the last one
      const filled = await plantOrders(db(), 49);
      await lastPlaceRace(
        async (trx) => {
          const { rows } = await sql<{
            n: number;
          }>`SELECT commerce.campaign_seats_taken(${FOUNDING_BETA_ID}::uuid) AS n`.execute(trx);
          return (rows[0]?.n ?? cap) < cap;
        },
        when,
        UNKNOWN_ORIGIN,
      );
      const sold = seatsTakenNow() - before;
      expect(filled).toHaveLength(49);
      removePlanted();
      return sold;
    };
    expect(await run('UNDER_LOCK')).toBe(50);
    expect(await run('BEFORE_LOCK'), 'oversold').toBe(51);
  });

  it('the settlement audit purges signals older than 7 days and raises CAMPAIGN_HOLD_PRESSURE once a day without blocking', async () => {
    const old = String((await attempt('purge-old', publicIp())).res.body['order_id']);
    const fresh = String((await attempt('purge-new', publicIp())).res.body['order_id']);
    adminSql(
      `UPDATE commerce.campaign_hold_signal SET created_at = now() - interval '8 days' WHERE order_id = '${old}';
       UPDATE commerce.campaign_hold_signal SET created_at = now() - interval '6 days' WHERE order_id = '${fresh}'`,
    );
    // the two open orders above are more than a quarter of a cap of 4
    const open = Number(
      adminSql(
        `SELECT count(*) FROM commerce."order" WHERE campaign_id = '${FOUNDING_BETA_ID}' AND status IN ('PENDING_PAYMENT','PENDING_PARENT')`,
      ).trim(),
    );
    setSeatCap(open * 4 - 1);
    const events = captureEvents();
    try {
      const now = new Date();
      await h.runtime.commerce.audit.run(now);
      await h.runtime.commerce.audit.run(new Date(now.getTime() + 60_000));
      expect(events.named('CAMPAIGN_HOLD_PRESSURE')).toEqual([
        expect.objectContaining({ severity: 'P2', openHolds: open, seatCap: open * 4 - 1 }),
      ]);
    } finally {
      events.restore();
    }
    const left = await db()
      .selectFrom('commerce.campaign_hold_signal')
      .select('order_id')
      .where('order_id', 'in', [old, fresh])
      .execute();
    expect(left.map((r) => r.order_id)).toEqual([fresh]);
  });
});
