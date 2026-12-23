import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql, type Transaction } from 'kysely';
import { DbBusyError, runTx, type DB } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import type * as OpenCart from '../src/modules/commerce/infra/open-cart.js';
import type * as Rules from '../src/modules/commerce/domain/rules.js';
import { resolveOpenCartsIn } from '../src/modules/commerce/infra/open-cart.js';
import { requestClose } from '../src/modules/commerce/settlement/close-requests.js';
import { ObligationWriter } from '../src/modules/commerce/infra/obligation-store.js';
import { lockOrder } from '../src/modules/commerce/infra/locks.js';
import { directRowLocks, type RowLocks } from '../src/modules/commerce/infra/row-locks.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { parkedOrDone } from './support/lock-wait.js';

/** Failing controls: the grace period set to zero, and the in-transaction resolution switched off (only the index is left). */
const double = vi.hoisted(() => ({ graceSeconds: undefined as number | undefined, skipResolution: false }));

vi.mock('../src/modules/commerce/domain/rules.js', async (importOriginal) => {
  const real = await importOriginal<typeof Rules>();
  return {
    ...real,
    get INTENT_ATTACH_GRACE_SECONDS() {
      return double.graceSeconds ?? real.INTENT_ATTACH_GRACE_SECONDS;
    },
  };
});

vi.mock('../src/modules/commerce/infra/open-cart.js', async (importOriginal) => {
  const real = await importOriginal<typeof OpenCart>();
  return {
    ...real,
    resolveOpenCartsIn: (...a: Parameters<typeof real.resolveOpenCartsIn>) =>
      double.skipResolution
        ? Promise.resolve({ kind: 'CLEAR' as const, closedOrderIds: [] })
        : real.resolveOpenCartsIn(...a),
  };
});

describe('[T8-P11][H-6] one open CART order per applicant', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    double.graceSeconds = undefined;
    double.skipResolution = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const openOrders = (applicantId: string) =>
    db()
      .selectFrom('commerce.order')
      .select(['id', 'status', 'provider_payment_intent_id'])
      .where('applicant_id', '=', applicantId)
      .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT'])
      .execute();

  const parentLink = (s: Session, quoteId: unknown) =>
    call(h, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: quoteId, replace: true },
    });

  const ready = async (tag: string) => {
    const s = await c.buyer(`cart-${tag}-${randomUUID().slice(0, 4)}`);
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    return { s, quoteId: q['quote_id'] };
  };

  /**
   * Holds every intent creation until `expected` creates are accounted for: each has either reached the vendor or answered. No clock:
   * the winner stays between "order committed" and "intent attached" while the others run against it.
   */
  const holdIntents = (expected: number) => {
    const fake = c.fake();
    const real = fake.createPaymentIntent.bind(fake);
    let entered = 0;
    let answered = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const check = () => {
      if (entered + answered >= expected) release();
    };
    const spy = vi.spyOn(fake, 'createPaymentIntent').mockImplementation(async (input) => {
      entered += 1;
      check();
      await gate;
      return real(input);
    });
    return {
      track: async <T>(work: Promise<T>): Promise<T> => {
        const r = await work;
        answered += 1;
        check();
        return r;
      },
      entered: () => entered,
      restore: () => spy.mockRestore(),
    };
  };

  const fiveStudentCreates = async (tag: string) => {
    const { s, quoteId } = await ready(tag);
    const held = holdIntents(5);
    try {
      const responses = await Promise.all(Array.from({ length: 5 }, () => held.track(c.order(s, quoteId))));
      return { s, responses, entered: held.entered() };
    } finally {
      held.restore();
    }
  };

  it('five parallel student creates while the first intent is being created: 1 open order, 4 x 409 ORDER_CLOSING_IN_PROGRESS with Retry-After 2, no 500', async () => {
    const { s, responses, entered } = await fiveStudentCreates('five');
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    for (const r of responses.filter((x) => x.status === 409)) {
      expect(r.body['code']).toBe('ORDER_CLOSING_IN_PROGRESS');
      expect(r.headers.get('retry-after')).toBe('2');
    }
    expect(entered).toBe(1);
    expect(await openOrders(s.applicantId)).toHaveLength(1);
  });

  it('CONTROL: without the grace period every create closes the previous order and reaches the vendor: the burst the rule forbids', async () => {
    double.graceSeconds = 0;
    try {
      const { responses, entered } = await fiveStudentCreates('nograce');
      // several orders reached the vendor, and all but the last were closed under their own creators' feet
      expect(entered).toBeGreaterThan(1);
      expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
      expect(responses.filter((r) => r.body['code'] === 'STATE_CONFLICT')).toHaveLength(entered - 1);
    } finally {
      double.graceSeconds = undefined;
    }
  });

  it('the index backstop: with the locked check switched off the second open CART order is still refused 409, never 500', async () => {
    double.skipResolution = true;
    try {
      const { s, responses } = await fiveStudentCreates('index');
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
      expect(await openOrders(s.applicantId)).toHaveLength(1);
    } finally {
      double.skipResolution = false;
    }
  });

  it('five parallel parent creates: exactly one order stays open, no 500', async () => {
    const { s, quoteId } = await ready('parent');
    const responses = await Promise.all(Array.from({ length: 5 }, () => parentLink(s, quoteId)));
    expect(responses.filter((r) => r.status >= 500)).toEqual([]);
    expect(responses.some((r) => r.status < 300)).toBe(true);
    expect(await openOrders(s.applicantId)).toHaveLength(1);
  });

  it('an order with no intent is closed by the next create itself: one path to CANCELLED, its CLOSE_ORDER obligation settled with it', async () => {
    const { s, quoteId } = await ready('inline');
    const first = await parentLink(s, quoteId);
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    const firstId = String(first.body['order_id']);
    const second = await c.order(s, quoteId);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body['replaced_order_ids']).toEqual([firstId]);
    expect((await c.orderRow(firstId)).status).toBe('CANCELLED');
    expect((await c.obligations(firstId)).map((o) => [o.kind, o.status, o.reason_code])).toEqual([
      ['CLOSE_ORDER', 'SUCCEEDED', 'CLOSED'],
    ]);
    const links = await db()
      .selectFrom('commerce.parent_pay_link')
      .select('status')
      .where('order_id', '=', firstId)
      .execute();
    expect(links.map((l) => l.status)).toEqual(['REVOKED']);
  });

  it('an intent that attaches to an order closed inline is cancelled at the vendor and never attached', async () => {
    const { s, quoteId } = await ready('attach');
    const fake = c.fake();
    const real = fake.createPaymentIntent.bind(fake);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atVendor = new Promise<void>((r) => (reached = r));
    let firstIntent = '';
    const spy = vi.spyOn(fake, 'createPaymentIntent').mockImplementationOnce(async (input) => {
      reached();
      await gate;
      const out = await real(input);
      firstIntent = out.intentId;
      return out;
    });
    try {
      const creating = c.order(s, quoteId);
      await atVendor;
      const [old] = await openOrders(s.applicantId);
      // past the grace period: the order is now simply one without an intent
      adminSql(
        `UPDATE commerce."order" SET created_at = now() - interval '1 minute' WHERE id = '${old?.id}'`,
      );
      const next = await c.order(s, quoteId);
      expect(next.status, JSON.stringify(next.body)).toBe(201);
      release();
      const late = await creating;
      expect([late.status, late.body['code']]).toEqual([409, 'STATE_CONFLICT']);
      await c.settle();
      const closed = await c.orderRow(String(old?.id));
      expect([closed.status, closed.provider_payment_intent_id]).toEqual(['CANCELLED', null]);
      expect((await fake.retrievePaymentFacts(firstIntent)).status).toBe('canceled');
      expect((await openOrders(s.applicantId)).map((o) => o.id)).toEqual([String(next.body['order_id'])]);
    } finally {
      spy.mockRestore();
    }
  });

  /** `runTx` reports a deadlock as exhausted retries whose cause is the classified failure. */
  const failureOf = (error: unknown): string => {
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof DbBusyError ? cause.failure : String(error);
  };

  /**
   * Register line 21: the expiry timer (`requestClose`, no L0) against the inline close of the same order. The inline side holds the
   * order, the timer arrives, then the inline side writes the `close:` obligation.
   */
  const timerAgainstInlineClose = async (tag: string, timerLocks: RowLocks) => {
    const { s, quoteId } = await ready(tag);
    const link = await parentLink(s, quoteId);
    const orderId = String(link.body['order_id']);
    const writer = new ObligationWriter(createUuidV7Generator(systemClock), () => undefined);
    let held!: () => void;
    const locked = new Promise<void>((r) => (held = r));
    let go!: () => void;
    const timerArrived = new Promise<void>((r) => (go = r));
    const inline = runTx(db(), 'DEFAULT', async (trx: Transaction<DB>) => {
      await lockOrder(trx, orderId);
      held();
      await timerArrived;
      return resolveOpenCartsIn(trx, writer, s.applicantId);
    });
    await locked;
    const timer = runTx(db(), 'DEFAULT', (trx) =>
      requestClose(trx, writer, orderId, 'LINK_EXPIRED', timerLocks),
    );
    expect(await parkedOrDone(db(), timer)).toBe('PARKED');
    go();
    const results = await Promise.allSettled([inline, timer]);
    return {
      orderId,
      errors: results.flatMap((r) => (r.status === 'rejected' ? [failureOf(r.reason)] : [])),
    };
  };

  it('[deadlock] the expiry timer waits for the order before it writes the obligation: no 40P01, the order is closed once', async () => {
    const run = await timerAgainstInlineClose('timer', directRowLocks);
    expect(run.errors).toEqual([]);
    expect((await c.orderRow(run.orderId)).status).toBe('CANCELLED');
    expect((await c.obligations(run.orderId)).map((o) => o.kind)).toEqual(['CLOSE_ORDER']);
  });

  it('[deadlock] CONTROL: with the order lock removed from requestClose the two deadlock (40P01)', async () => {
    const unlocked: RowLocks = {
      ...directRowLocks,
      orderStatus: async (trx, orderId) =>
        (
          await sql<{
            status: string;
          }>`SELECT status FROM commerce."order" WHERE id = ${orderId}::uuid`.execute(trx)
        ).rows[0]?.status,
    };
    const run = await timerAgainstInlineClose('timer-unlocked', unlocked);
    expect(run.errors).toEqual(['DEADLOCK']);
  });

  it('[0038] the pre-check names duplicate open CART orders instead of failing on the index', async () => {
    const migration = readFileSync(
      new URL('../../../db/migrations/2026121900038_t8_campaign_holds.sql', import.meta.url),
      'utf8',
    );
    const precheck = /DO \$pre\$[\s\S]*?END \$pre\$;/.exec(migration)?.[0];
    if (precheck === undefined) throw new Error('0038 has no pre-check block');
    // one transaction: the index is dropped, a duplicate is made, the block runs, and everything is rolled back
    const { s, quoteId } = await ready('precheck');
    await parentLink(s, quoteId);
    const copy = `INSERT INTO commerce."order" SELECT (jsonb_populate_record(o, jsonb_build_object('id', gen_random_uuid(), 'order_ref', o.order_ref || '-D'))).* FROM commerce."order" o WHERE applicant_id = '${s.applicantId}'`;
    const run = (duplicate: boolean): string => {
      try {
        adminSql(
          `BEGIN; DROP INDEX commerce.uq_order_open_cart; ${duplicate ? `${copy};` : ''} ${precheck} ROLLBACK;`,
        );
        return 'PASSED';
      } catch (error) {
        return String((error as { stderr?: unknown }).stderr ?? error);
      }
    };
    expect(run(false)).toBe('PASSED');
    expect(run(true)).toContain('ORDER_DUPLICATE_OPEN_CART');
  });
});
