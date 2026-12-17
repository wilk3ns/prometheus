import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../src/http/app.js';
import { ClientAddressGate } from '../src/http/client-address.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';

/**
 * [ENG-T8 P6-0 client address ruling][founder directive 2026-12-17: anyone anywhere can pay] the REAL route tables of both processes under a production policy.
 * Proof 1: each public, app and pay route of core is a 503 without the edge's address. Proof 2: so is each admin route of the ops-api. Proof 3: a signed Stripe
 * webhook without it settles the order, a bad signature is still refused. The shape rules (proof 4), the log (proof 9) and the health routes (proof 5) are
 * `client-address.test.ts`; the real edge (proof 6) is `apps/edge/test/edge-image.spec.ts`.
 */
const HEADER = 'x-prom-client-ip';
const SAMPLE = randomUUID();

/** A production gate whose clock moves a minute per refusal, so every refusal is a line and names its own route. */
function strictGate() {
  const lines: Record<string, unknown>[] = [];
  let clock = 0;
  const gate = new ClientAddressGate(
    { source: 'header', header: HEADER, required: true },
    (l) => lines.push(l),
    () => (clock += 61_000),
  );
  return { gate, lines };
}

/** 503 SERVICE_UNAVAILABLE as a problem body; any other answer (an empty one included) is "not refused". */
async function isRefusal(res: Response): Promise<boolean> {
  if (res.status !== 503) return false;
  try {
    return ((await res.json()) as { code?: string }).code === 'SERVICE_UNAVAILABLE';
  } catch {
    return false;
  }
}

const concrete = (path: string): string => path.replace(/:[A-Za-z0-9_]+/g, SAMPLE);

describe('[ENG-T8 P6-0][proof 1][proof 3] core under the production address rule', () => {
  let h: Harness;
  let strict: BuiltApp;
  let cat: Catalog;
  const log = strictGate();
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    strict = buildApp({ ...h.runtime, clientAddress: log.gate });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('every public, app and pay route answers 503 SERVICE_UNAVAILABLE without the header, and each refusal is logged under its own route key', async () => {
    const routes = strict.routes.list().filter((r) => r.audience !== 'webhook');
    expect(routes.length).toBeGreaterThan(50);
    expect(new Set(routes.map((r) => r.audience))).toEqual(new Set(['public', 'app', 'pay']));
    const notRefused: string[] = [];
    for (const r of routes) {
      const res = await strict.app.request(concrete(r.path), { method: r.method });
      if (!(await isRefusal(res))) notRefused.push(`${r.method} ${r.path}`);
    }
    expect(notRefused, 'routes that were not refused before their handler').toEqual([]);
    const logged = new Set(
      log.lines.filter((l) => l['event'] === 'CLIENT_ADDRESS_REFUSED').map((l) => l['route']),
    );
    expect([...logged].sort()).toEqual(routes.map((r) => `${r.method} ${r.path}`).sort());
    expect(JSON.stringify(log.lines)).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });

  it('CONTROL: the same requests under the dev-test rule are not refused for the address (a 503 here would be a handler of its own)', async () => {
    const dev = buildApp(h.runtime);
    const seen = new Map<string, number>();
    for (const r of dev.routes.list().filter((x) => x.audience === 'public')) {
      const res = await dev.app.request(concrete(r.path), { method: r.method });
      seen.set(`${r.method} ${r.path}`, res.status);
    }
    expect([...seen.values()].filter((s) => s !== 503).length).toBeGreaterThan(0);
    expect(seen.get('GET /api/v1/wiki/programs')).toBe(400);
  });

  it('a request with one valid address passes the guard (the route answers for itself: 401 without a token, not 503)', async () => {
    const res = await strict.app.request('/api/v1/profile', { headers: { [HEADER]: '203.0.113.9' } });
    expect(res.status).toBe(401);
  });

  it('[proof 3] a signed Stripe webhook without the header settles the order; a bad signature is still refused', async () => {
    const asStrict: Harness = { ...h, app: strict.app, built: strict };
    const seller = commerceIt(() => h);
    const payer = commerceIt(() => asStrict);
    const s = await seller.buyer('p60');
    const placed = await seller.placeOrder(s, [cat.t2, cat.t3]);
    const bad = await payer.webhook({
      rawBody: '{"id":"evt_p60","type":"payment_intent.succeeded"}',
      signature: 't=1,v1=00',
    });
    expect([400, 401, 403]).toContain(bad.status);
    expect(bad.status).not.toBe(503);
    expect((await seller.orderRow(placed.orderId)).status).not.toBe('PAID');
    const res = await payer.pay(placed.intentId);
    expect(res.status).toBe(200);
    expect((await seller.orderRow(placed.orderId)).status).toBe('PAID');
    expect(
      log.lines.some((l) => l['event'] === 'CLIENT_ADDRESS_MISSING_ON_WEBHOOK' && l['reason'] === 'missing'),
    ).toBe(true);
  });
});

describe('[ENG-T8 P6-0][proof 2] ops-api under the production address rule', () => {
  let ops: OpsApiIt;
  const log = strictGate();
  beforeAll(async () => {
    ops = await openOpsApiIt({ clientAddress: log.gate });
  });
  afterAll(async () => {
    await ops?.db.destroy();
    await ops?.provisioning.destroy();
  });

  it('every admin route, the login included, answers 503 without the header, before the origin check, the session and the body', async () => {
    const routes = ops.built.routes;
    expect(routes.length).toBeGreaterThan(40);
    const notRefused: string[] = [];
    for (const { key, def } of routes) {
      const res = await ops.built.fetch(
        new Request(`http://ops.test${concrete(def.path)}`, { method: def.method }),
      );
      if (!(await isRefusal(res))) notRefused.push(key);
    }
    expect(notRefused).toEqual([]);
    const logged = log.lines.filter((l) => l['event'] === 'CLIENT_ADDRESS_REFUSED').map((l) => l['route']);
    expect([...new Set(logged)].sort()).toEqual(routes.map((r) => r.key).sort());
  });

  it('a request with one valid address gets past the guard to the route (no session: 401)', async () => {
    const res = await ops.built.fetch(
      new Request('http://ops.test/api/v1/admin/me', { headers: { [HEADER]: '203.0.113.9' } }),
    );
    expect([401, 404]).toContain(res.status);
    expect(res.status).not.toBe(503);
  });
});
