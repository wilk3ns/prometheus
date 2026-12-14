import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stripeFaultDevRoutes } from '../src/composition/dev-routes.js';
import { buildApp } from '../src/http/app.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T7-M-R] LOCAL-ONLY `POST /api/v1/dev/stripe/fail-next-creates {count, kind}`: an out-of-process journey scripts the fake's next creates. `unknown` leaves the order open
 * CONFIRMING (H-1), `refused` closes it. Absent without `devEndpoints` and from the production composition (only server.ts imports dev-routes).
 */
describe('[T7-M-R] dev route: script the next PaymentIntent creates', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const app = (dev: boolean) =>
    buildApp({
      ...h.runtime,
      devEndpoints: dev,
      devRoutes: stripeFaultDevRoutes(h.runtime.adapters.stripeFake),
    }).app;
  const script = (dev: boolean, body: unknown) =>
    app(dev).request('/api/v1/dev/stripe/fail-next-creates', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('unknown: the next create leaves the order open CONFIRMING; refused: the next create closes it; with nothing scripted the order is READY (control)', async () => {
    const s = await c.buyer('dev-faults');
    expect((await script(true, { count: 1, kind: 'unknown' })).status).toBe(200);
    const unknown = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(unknown.body['intent_state']).toBe('CONFIRMING');
    expect((await c.orderRow(unknown.orderId)).status).toBe('PENDING_PAYMENT');
    // refused: a definite 4xx closes the order (the helper's 201 assertion throws: the route answers 503)
    const t = await c.buyer('dev-faults-refused');
    expect((await script(true, { count: 1, kind: 'refused' })).status).toBe(200);
    const quote = await c.quoteOk(t, [cat.t1, cat.t2]);
    const refused = await c.order(t, quote['quote_id']);
    expect(refused.status).toBe(503);
    // control: nothing scripted any more
    const u = await c.buyer('dev-faults-clean');
    expect((await c.placeOrder(u, [cat.t1, cat.t2])).body['intent_state']).toBe('READY');
  });

  it('refuses a malformed script (400), is absent without devEndpoints (404, nothing scripted) and from the production composition', async () => {
    for (const bad of [
      { count: 0, kind: 'unknown' },
      { count: 1, kind: 'nope' },
      { count: 1 },
      { count: 1, kind: 'unknown', x: 1 },
    ])
      expect((await script(true, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await script(false, { count: 1, kind: 'unknown' })).status).toBe(404);
    const s = await c.buyer('dev-faults-prod');
    expect((await c.placeOrder(s, [cat.t1, cat.t2])).body['intent_state']).toBe('READY');
    const read = (f: string): string => readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const file of ['../src/composition/prod.ts', '../src/bootstrap.ts', '../src/http/app.ts'])
      expect(read(file), file).not.toContain('dev-routes');
    expect(read('../src/server.ts')).toContain('stripeFaultDevRoutes(');
  });
});
