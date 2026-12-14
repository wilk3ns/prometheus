import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { quoteDevRoutes } from '../src/composition/dev-routes.js';
import { buildApp } from '../src/http/app.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T7-M-R][VANTA R-?: the QUOTE_EXPIRED browser journey] a quote lives 15 minutes and nothing in the browser can wait for that. The LOCAL-ONLY route
 * `POST /api/v1/dev/quotes/:id/expire` moves one quote's `expires_at` into the past, and the ordinary checkout refuses it through the real clock comparison.
 * It is registered by `server.ts` only (`devRoutes`), and only answers with `devEndpoints`; the production composition does not import it.
 */
describe('[T7-M-R] test-only quote expiry (local profile only)', () => {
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
    buildApp({ ...h.runtime, devEndpoints: dev, devRoutes: quoteDevRoutes(h.runtime.db) }).app;
  const expire = (dev: boolean, id: string) =>
    app(dev).request(`/api/v1/dev/quotes/${id}/expire`, { method: 'POST' });

  it('an expired quote is refused QUOTE_EXPIRED by the real checkout; a fresh quote of the same cart still buys (control)', async () => {
    const s = await c.buyer('qexp');
    const fresh = await c.quoteOk(s, [cat.t1, cat.t2]);
    const stale = await c.quoteOk(s, [cat.t1, cat.t2]);
    const id = String(stale['quote_id']);
    expect((await expire(true, id)).status).toBe(200);
    expect(adminSql(`SELECT expires_at < now() FROM commerce.quote WHERE id = '${id}'`)).toBe('t');
    // just past, not the epoch: the settlement sweep deletes quotes expired more than an hour ago, so the quote still exists to answer QUOTE_EXPIRED
    expect(
      adminSql(`SELECT expires_at > now() - interval '5 minutes' FROM commerce.quote WHERE id = '${id}'`),
    ).toBe('t');
    const refused = await c.order(s, id);
    expect([refused.status, refused.body['code']]).toEqual([409, 'QUOTE_EXPIRED']);
    // control: the other quote was not touched and still buys
    expect((await c.order(s, fresh['quote_id'])).status).toBe(201);
  });

  it('a malformed or unknown id is 404 and touches nothing', async () => {
    expect((await expire(true, 'not-a-uuid')).status).toBe(404);
    expect((await expire(true, randomUUID())).status).toBe(404);
  });

  it('absent without devEndpoints (404 and the quote is unchanged), absent from the default harness app, and only server.ts imports dev-routes', async () => {
    const s = await c.buyer('qexp-prod');
    const q = String((await c.quoteOk(s, [cat.t1, cat.t2]))['quote_id']);
    expect((await expire(false, q)).status).toBe(404);
    expect(adminSql(`SELECT expires_at > now() FROM commerce.quote WHERE id = '${q}'`)).toBe('t');
    expect((await h.app.request(`/api/v1/dev/quotes/${q}/expire`, { method: 'POST' })).status).toBe(404);
    const read = (f: string): string => readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const file of ['../src/composition/prod.ts', '../src/bootstrap.ts', '../src/http/app.ts'])
      expect(read(file), file).not.toContain('dev-routes');
    expect(read('../src/server.ts')).toContain('quoteDevRoutes(');
  });
});
