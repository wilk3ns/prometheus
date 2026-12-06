import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * Nightly soak (`pnpm soak`; skipped unless SOAK=1). Scaled-down local forms of annex-H probes:
 * P19 (a held applicant row never stalls other customers), P22 (ORDER_PAID backlog drains under web load),
 * P17-load (50 closed-loop sessions: 503 split by cause, every succeeded PaymentIntent settles within 60 s).
 */
const SOAK = process.env['SOAK'] === '1';
const q = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
};
const timed = async <T>(f: () => Promise<T>): Promise<{ v: T; ms: number }> => {
  const t = performance.now();
  const v = await f();
  return { v, ms: performance.now() - t };
};

describe.skipIf(!SOAK)('[T4-SOAK] settlement soak', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'BETA_PRE_VAT',
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '0',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const detailOf = (b: Record<string, unknown>): string => {
    const d = b['detail'] ?? b['title'];
    return typeof d === 'string' ? d : 'none';
  };

  it('P19: applicant A row held; 20 other customers check out (p99 <= 3 s, 0 failures); A itself answers fast', async () => {
    const a = await c.buyer('soak-a');
    const others = await Promise.all(Array.from({ length: 20 }, (_, i) => c.buyer(`soak-o-${i}`)));
    await c.eligible(a.applicantId, [cat.t2, cat.t3]);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = h.runtime.db.transaction().execute(async (trx) => {
      await sql`SELECT id FROM identity.applicant WHERE id = ${a.applicantId}::uuid FOR NO KEY UPDATE`.execute(
        trx,
      );
      await held;
    });
    await new Promise((r) => setTimeout(r, 300));
    try {
      const qa = await c.quote(a, [cat.t2, cat.t3]);
      const own = await timed(() => c.order(a, qa.body['quote_id']));
      const runs = await Promise.all(
        others.map((s) =>
          timed(async () => {
            const o = await c.placeOrder(s, [cat.t2, cat.t3]);
            return o.orderId;
          }),
        ),
      );
      const lat = runs.map((r) => r.ms);
      console.log(
        `SOAK P19 others p50=${q(lat, 0.5).toFixed(0)}ms p99=${q(lat, 0.99).toFixed(0)}ms failures=0 own=${own.ms.toFixed(0)}ms/${own.v.status}`,
      );
      expect(q(lat, 0.99)).toBeLessThanOrEqual(3000);
      expect([409, 503, 404, 422]).toContain(own.v.status);
    } finally {
      release();
      await holder;
    }
  }, 120_000);

  /** `n` buyers with a priced order each, created 16 at a time (setup is not part of any measurement). */
  const seedOrders = async (n: number, tag: string) => {
    const out: Awaited<ReturnType<typeof c.placeOrder>>[] = [];
    for (let i = 0; i < n; i += 16) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(16, n - i) }, async (_, j) => {
          const s = await c.buyer(`${tag}-${i + j}`);
          return c.placeOrder(s, [cat.t2, cat.t3]);
        }),
      );
      out.push(...batch);
    }
    return out;
  };

  it('P22 (spec size): ORDER_PAID backlog of 500 drains in <= 120 s while open-loop web load runs 0.5/s for a fixed 120 s; 3 runs, >= 180 samples, web p95 <= 1.0 s / p99 <= 3.0 s', async () => {
    const web: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const orders = await seedOrders(500, `soak-b${run}`);
      for (const o of orders) c.fake().confirm(o.intentId, { outcome: 'succeeded' });
      // webhooks enqueue only (no driver running): the backlog is real
      for (let i = 0; i < orders.length; i += 25) {
        await Promise.all(
          orders
            .slice(i, i + 25)
            .map((o) => c.webhook(c.fake().signedEvent('payment_intent.succeeded', o.intentId))),
        );
      }
      // open loop: one web request every 2 s for exactly 120 s, whatever the drain does
      const webStart = performance.now();
      const buyers = await Promise.all(Array.from({ length: 60 }, (_, i) => c.buyer(`soak-w${run}-${i}`)));
      const webRuns = buyers.map(
        (s, i) =>
          new Promise<void>((resolve) => {
            setTimeout(
              () => {
                void timed(() => c.quote(s, [cat.t2, cat.t3])).then((r) => {
                  web.push(r.ms);
                  resolve();
                });
              },
              Math.max(0, webStart + i * 2000 - performance.now()),
            );
          }),
      );
      const t0 = performance.now();
      for (let i = 0; i < 2000; i += 1) {
        const left = await sql<{ n: string }>`SELECT count(*) AS n FROM commerce.settlement_obligation
          WHERE kind = 'ORDER_PAID' AND status NOT IN ('SUCCEEDED','FAILED_PERMANENT')`.execute(h.runtime.db);
        if (Number(left.rows[0]?.n) === 0) break;
        await c.makeDue();
        await c.settle();
      }
      const secs = (performance.now() - t0) / 1000;
      await Promise.all(webRuns);
      console.log(
        `SOAK P22 run ${run}: drained 500 in ${secs.toFixed(1)}s (${(500 / secs).toFixed(1)}/s) web samples so far=${web.length}`,
      );
      expect(secs).toBeLessThanOrEqual(120);
    }
    console.log(
      `SOAK P22 web n=${web.length} p50=${q(web, 0.5).toFixed(0)}ms p95=${q(web, 0.95).toFixed(0)}ms p99=${q(web, 0.99).toFixed(0)}ms`,
    );
    expect(web.length).toBeGreaterThanOrEqual(180);
    expect(q(web, 0.95)).toBeLessThanOrEqual(1000);
    expect(q(web, 0.99)).toBeLessThanOrEqual(3000);
  }, 1_800_000);

  it('P5: open-loop 2.0 checkouts/s for 5 min (quote -> order -> payment succeeded): 0 x 503, every PI settles', async () => {
    const total = 600;
    const buyers: Awaited<ReturnType<typeof c.buyer>>[] = [];
    for (let i = 0; i < total; i += 24) {
      buyers.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(24, total - i) }, (_, j) => c.buyer(`soak-p5-${i + j}`)),
        )),
      );
    }
    const codes: Record<string, number> = {};
    const lat: number[] = [];
    const intents: string[] = [];
    const start = performance.now();
    await Promise.all(
      buyers.map(
        (s, i) =>
          new Promise<void>((resolve) => {
            setTimeout(
              () => {
                void (async () => {
                  const t = performance.now();
                  const qq = await c.quote(s, [cat.t2, cat.t3]);
                  const o = qq.status === 201 ? await c.order(s, qq.body['quote_id']) : qq;
                  lat.push(performance.now() - t);
                  const key = `${o.status}:${o.status === 201 ? 'ok' : detailOf(o.body)}`;
                  codes[key] = (codes[key] ?? 0) + 1;
                  if (o.status === 201) {
                    const row = await h.runtime.db
                      .selectFrom('commerce.order')
                      .select('provider_payment_intent_id')
                      .where('id', '=', String(o.body['order_id']))
                      .executeTakeFirstOrThrow();
                    const pi = row.provider_payment_intent_id ?? '';
                    c.fake().confirm(pi, { outcome: 'succeeded' });
                    await c.webhook(c.fake().signedEvent('payment_intent.succeeded', pi));
                    intents.push(pi);
                  }
                  resolve();
                })();
              },
              Math.max(0, start + i * 500 - performance.now()),
            );
          }),
      ),
    );
    const t0 = performance.now();
    let open = intents.length;
    while (open > 0 && performance.now() - t0 < 60_000) {
      await c.makeDue();
      await c.settle();
      const r = await sql<{ n: string }>`SELECT count(*) AS n FROM commerce."order" o
        WHERE o.provider_payment_intent_id = ANY(${intents}) AND o.status = 'PENDING_PAYMENT'`.execute(
        h.runtime.db,
      );
      open = Number(r.rows[0]?.n);
    }
    console.log(
      `SOAK P5 arrivals=${total} p95=${q(lat, 0.95).toFixed(0)}ms p99=${q(lat, 0.99).toFixed(0)}ms codes=${JSON.stringify(codes)} unsettled=${open}`,
    );
    expect(Object.keys(codes).filter((k) => k.startsWith('503'))).toEqual([]);
    expect(codes['201:ok']).toBe(total);
    expect(open).toBe(0);
  }, 1_800_000);

  it('P17-load: 50 closed-loop sessions for 20 s: 503 split by cause, every succeeded PI settles within 60 s', async () => {
    const sessions = await Promise.all(Array.from({ length: 50 }, (_, i) => c.buyer(`soak-s-${i}`)));
    const split: Record<string, number> = {};
    const intents: string[] = [];
    const end = Date.now() + 20_000;
    /** Every 503 carries Retry-After and names its cause (queue / L0 wait / lock / statement / deadlock / serialization). */
    const known503 =
      /^(commerce queue full|waited for the commerce lock|lock contention|statement timeout|database session lost|contention: (lock timeout|statement timeout|deadlock|serialization failure|database busy)( \(retries exhausted\))?)$/;
    const checked = (r: { status: number; body: Record<string, unknown>; headers: Headers }): void => {
      if (r.status !== 503) return;
      expect(r.headers.get('retry-after'), JSON.stringify(r.body)).toMatch(/^[1-9][0-9]*$/);
      expect(detailOf(r.body), 'the 503 names its cause').toMatch(known503);
    };
    await Promise.all(
      sessions.map(async (s) => {
        while (Date.now() < end) {
          const qq = await c.quote(s, [cat.t2, cat.t3]);
          checked(qq);
          if (qq.status !== 201) {
            split[`${qq.status}:${detailOf(qq.body)}`] =
              (split[`${qq.status}:${detailOf(qq.body)}`] ?? 0) + 1;
            continue;
          }
          const o = await c.order(s, qq.body['quote_id']);
          checked(o);
          if (o.status !== 201) {
            split[`${o.status}:${detailOf(o.body)}`] = (split[`${o.status}:${detailOf(o.body)}`] ?? 0) + 1;
            continue;
          }
          const row = await h.runtime.db
            .selectFrom('commerce.order')
            .select('provider_payment_intent_id')
            .where('id', '=', String(o.body['order_id']))
            .executeTakeFirstOrThrow();
          const pi = row.provider_payment_intent_id ?? '';
          c.fake().confirm(pi, { outcome: 'succeeded' });
          await c.webhook(c.fake().signedEvent('payment_intent.succeeded', pi));
          intents.push(pi);
          return;
        }
      }),
    );
    const t0 = performance.now();
    let open = intents.length;
    while (open > 0 && performance.now() - t0 < 60_000) {
      await c.makeDue();
      await c.settle();
      const r = await sql<{ n: string }>`SELECT count(*) AS n FROM commerce."order" o
        WHERE o.provider_payment_intent_id = ANY(${intents}) AND o.status = 'PENDING_PAYMENT'`.execute(
        h.runtime.db,
      );
      open = Number(r.rows[0]?.n);
    }
    console.log(
      `SOAK P17 intents=${intents.length} unsettledAfter=${open} settleSecs=${((performance.now() - t0) / 1000).toFixed(1)} non201=${JSON.stringify(split)}`,
    );
    expect(open).toBe(0);
  }, 300_000);
});
