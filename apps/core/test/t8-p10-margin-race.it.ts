import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql, withSuperuserSessions } from '@prometheus/db/testing';
import type * as PriceSetLock from '../src/modules/commerce/infra/price-set-lock.js';
import { campaignWorstMargin, belowFloor } from '../src/modules/commerce/domain/campaign-policy.js';
import { DEFAULT_MARGIN_ASSUMPTIONS } from '../src/modules/commerce/domain/margin.js';
import { worstMargin } from '../src/modules/commerce/domain/price-policy.js';
import { openRouteHarness, type Caller, type RouteHarness } from './support/admin-route-it.js';
import { restoreSeed, retireBackofficeCampaigns, setSeedAside } from './support/campaign-it.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/** The control switch: the application's decision lock removed (the definers still take theirs, which comes after the reads). */
const probe = vi.hoisted(() => ({ noLock: false }));
vi.mock('../src/modules/commerce/infra/price-set-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof PriceSetLock>();
  return {
    lockPriceSetIn: (...a: Parameters<typeof real.lockPriceSetIn>) =>
      probe.noLock ? Promise.resolve() : real.lockPriceSetIn(...a),
  };
});

/**
 * [ENG-T8 P10][A1 H-7][F-24][guardrails: ENG-T4 Gate 3 margin floor] a price list and a campaign that are each sellable alone and not together can never both be approved, whatever the order of
 * two concurrent admins. The interleaving is forced by holding the decision lock in a separate session until both requests wait on it (no clock).
 *
 * Under the stated cost model no campaign can cross the floor (t8-p10-campaign-policy.test.ts pins it), so the harness injects a dearer one, and the preconditions below are checked against the
 * same domain functions: the active list and the new list both pass alone, 90 % passes over the active list and fails over the new one.
 */
const DEAR = { ...DEFAULT_MARGIN_ASSUMPTIONS, cardFeeFixedCents: 460n, maxBountyCents: 0n };
const ACTIVE = { T1: 4_900n, T2: 7_200n, T3: 9_500n };
const NEW_LIST = { T1: 4_300n, T2: 7_200n, T3: 9_500n };

describe('[T8-P10][H-7] the margin proof runs under the decision lock', () => {
  let h: RouteHarness;
  const prices = '/api/v1/admin/pricing';
  const campaigns = `${prices}/campaigns`;
  const q = (text: string): string => adminSql(text).trim();
  const hour = 3_600_000;
  const iso = (ms: number): string => new Date(Date.now() + ms).toISOString();

  beforeAll(async () => {
    h = await openRouteHarness({ margin: DEAR });
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    setSeedAside();
  });
  const retire = (): void => {
    retireBackofficeCampaigns();
    q(
      `UPDATE commerce.price_set SET status = 'CANCELLED' WHERE status = 'SCHEDULED' AND source = 'BACKOFFICE'`,
    );
  };
  afterEach(() => {
    probe.noLock = false;
    retire();
  });
  afterAll(async () => {
    retire();
    restoreSeed();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    await h?.close();
  });

  it('the preconditions of the fixture, checked against the domain', () => {
    for (const list of [ACTIVE, NEW_LIST]) expect(belowFloor(worstMargin(list, DEAR))).toBe(false);
    expect(belowFloor(campaignWorstMargin(90, [ACTIVE], DEAR))).toBe(false);
    expect(belowFloor(campaignWorstMargin(90, [NEW_LIST], DEAR))).toBe(true);
  });

  const proposedList = async (): Promise<Record<string, unknown> & { id: string }> => {
    const list = {
      id: randomUUID(),
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      t1_eur_cents: Number(NEW_LIST.T1),
      t2_eur_cents: Number(NEW_LIST.T2),
      t3_eur_cents: Number(NEW_LIST.T3),
      effective_from: iso(30 * hour),
      reason_code: 'MARKET_ADJUSTMENT',
    };
    const res = await h.post('FINANCE_ANALYST', `${prices}/proposals`, list);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return list;
  };
  const campaign = () => {
    const id = randomUUID();
    return {
      id,
      code: `H7_${id.replaceAll('-', '').slice(0, 24).toUpperCase()}`,
      label_key: 'campaign.founding_beta',
      reason_code: 'SEASONAL_SALE',
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      percent: 90,
      starts_at: iso(48 * hour),
      ends_at: iso(72 * hour),
      seat_cap: 10,
    };
  };
  const approveList = (list: Record<string, unknown> & { id: string }, who: Caller) =>
    h.signed(who, 'POST', `${prices}/proposals/${list.id}/approve`, 'PRICE_SET_APPROVE', {
      id: list.id,
      t1_eur_cents: list['t1_eur_cents'],
      t2_eur_cents: list['t2_eur_cents'],
      t3_eur_cents: list['t3_eur_cents'],
      effective_from: list['effective_from'],
    });
  const approveCampaign = (c: ReturnType<typeof campaign>, who: Caller) =>
    h.signed(who, 'POST', `${campaigns}/${c.id}/approve`, 'CAMPAIGN_APPROVE', {
      id: c.id,
      code: c.code,
      percent: c.percent,
      starts_at: c.starts_at,
      ends_at: c.ends_at,
      seat_cap: c.seat_cap,
    });
  const proposeCampaign = (c: ReturnType<typeof campaign>) =>
    h.post('FINANCE_ANALYST', `${campaigns}/proposals`, c);

  const KEY = `hashtextextended('commerce.price_set', 0)`;
  const waiters = (): number =>
    Number(
      q(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = ${KEY}
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`),
    );
  const untilWaiting = async (n: number): Promise<void> => {
    const deadline = Date.now() + 15_000;
    while (waiters() < n) {
      if (Date.now() > deadline)
        throw new Error(`only ${String(waiters())} of ${String(n)} requests wait for the decision lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  type Reply = { status: number; body: Record<string, unknown> };
  /** Both requests reach the decision lock in this order while it is held elsewhere; the lock queue is first come, first served. */
  const race = (first: () => Promise<Reply>, second: () => Promise<Reply>): Promise<[Reply, Reply]> =>
    withSuperuserSessions(1, async ([holder]) => {
      await holder?.query(`SELECT pg_advisory_lock(${KEY})`);
      let a: Promise<Reply>;
      let b: Promise<Reply>;
      try {
        a = first();
        await untilWaiting(1);
        b = second();
        await untilWaiting(2);
      } finally {
        await holder?.query(`SELECT pg_advisory_unlock(${KEY})`);
      }
      return Promise.all([a, b]);
    });

  const marginRefused = (res: Reply): boolean =>
    res.status === 422 && JSON.stringify(res.body['field_errors']).includes('MARGIN_FLOOR');
  const listStatus = (id: string): string => q(`SELECT status FROM commerce.price_set WHERE id = '${id}'`);
  const campaignState = (id: string): string =>
    q(`SELECT coalesce((SELECT status FROM commerce.price_campaign WHERE id = '${id}'), 'NONE')`);

  it('approve a list and approve a campaign, both arrival orders: exactly one succeeds, the other is refused MARGIN_FLOOR', async () => {
    for (const listFirst of [true, false]) {
      const c = campaign();
      // the proposal is made while the list is not yet proposed
      expect((await proposeCampaign(c)).status).toBe(201);
      const list = await proposedList();
      const [admin1, admin2] = [await h.another('SUPER_ADMIN'), await h.another('SUPER_ADMIN')];
      const l = () => approveList(list, admin1);
      const k = () => approveCampaign(c, admin2);
      const [x, y] = listFirst ? await race(l, k) : await race(k, l);
      const [listReply, campaignReply] = listFirst ? [x, y] : [y, x];
      const order = `listFirst=${String(listFirst)} ${JSON.stringify([listReply.body, campaignReply.body])}`;
      expect(marginRefused(listReply), order).toBe(true);
      expect(campaignReply.status, order).toBe(200);
      expect([listStatus(list.id), campaignState(c.id)]).toEqual(['PROPOSED', 'SCHEDULED']);
      retire();
    }
  }, 120_000);

  it('approve a list while a campaign is being proposed, both arrival orders: exactly one succeeds, the other is refused MARGIN_FLOOR', async () => {
    for (const listFirst of [true, false]) {
      const list = await proposedList();
      const c = campaign();
      const admin = await h.another('SUPER_ADMIN');
      const l = () => approveList(list, admin);
      const p = () => proposeCampaign(c);
      const [x, y] = listFirst ? await race(l, p) : await race(p, l);
      const [listReply, proposeReply] = listFirst ? [x, y] : [y, x];
      const order = `listFirst=${String(listFirst)} ${JSON.stringify([listReply.body, proposeReply.body])}`;
      if (listFirst) {
        expect(listReply.status, order).toBe(200);
        expect([proposeReply.body['code'], marginRefused(proposeReply)], order).toEqual([
          'MARGIN_FLOOR_BREACH',
          true,
        ]);
        expect([listStatus(list.id), campaignState(c.id)]).toEqual(['SCHEDULED', 'NONE']);
      } else {
        expect(proposeReply.status, order).toBe(201);
        expect(marginRefused(listReply), order).toBe(true);
        expect([listStatus(list.id), campaignState(c.id)]).toEqual(['PROPOSED', 'PROPOSED']);
      }
      retire();
    }
  }, 120_000);

  it('FAILING CONTROL: without the decision lock taken before the reads, both succeed and an unsellable pair is on record', async () => {
    probe.noLock = true;
    const list = await proposedList();
    const c = campaign();
    const admin = await h.another('SUPER_ADMIN');
    const [listReply, proposeReply] = await race(
      () => approveList(list, admin),
      () => proposeCampaign(c),
    );
    expect(
      [listReply.status, proposeReply.status],
      JSON.stringify([listReply.body, proposeReply.body]),
    ).toEqual([200, 201]);
    expect([listStatus(list.id), campaignState(c.id)]).toEqual(['SCHEDULED', 'PROPOSED']);
  }, 120_000);
});
