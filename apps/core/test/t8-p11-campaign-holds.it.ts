import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CartItem } from '@prometheus/contracts';
import { seatStandingIn } from '../src/modules/commerce/infra/campaign-holds.js';
import { UNKNOWN_ORIGIN } from '../src/modules/commerce/index.js';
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
    const racers: Array<{ s: Session; quoteId: unknown }> = [];
    for (let i = 0; i < 51; i += 1) {
      const s = await buyer(`race${String(i)}`);
      racers.push({ s, quoteId: (await c.quoteOk(s, items()))['quote_id'] });
    }
    setSeatCap(seatsTakenNow() + 50);
    const before = seatsTakenNow();
    // all at once. The global commerce mutex answers 503 SERVICE_UNAVAILABLE (lock_timeout 200 ms) to some of a burst this size; a
    // client retries, so they are fired again together until each has a final answer. A 500 or a deadlock is never retried here.
    const results: CallResult[] = [];
    let waiting = racers.map((_, i) => i);
    for (let round = 0; round < 50 && waiting.length > 0; round += 1) {
      const answers = await Promise.all(
        waiting.map((i) => orderFrom(racers[i]?.s as Session, racers[i]?.quoteId)),
      );
      waiting = waiting.filter((i, n) => {
        const answer = answers[n] as CallResult;
        results[i] = answer;
        return answer.status === 503 && answer.body['code'] === 'SERVICE_UNAVAILABLE';
      });
    }
    expect(waiting).toEqual([]);
    expect(results.map((r) => r.status).filter((st) => st >= 500)).toEqual([]);
    const refused = results.filter((r) => r.status !== 201);
    expect(refused.map((r) => r.body['code'])).toEqual(['PRICE_CHANGED']);
    expect(seatsTakenNow() - before).toBe(50);
    expect(seatsTakenNow()).toBe(readSeatCap());
    const loser = racers[results.findIndex((r) => r.status !== 201)];
    if (loser === undefined) throw new Error('one buyer must lose');
    const requote = await c.quoteOk(loser.s, items());
    expect((await rowOf(await orderFrom(loser.s, requote['quote_id']))).campaign_id).toBeNull();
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
