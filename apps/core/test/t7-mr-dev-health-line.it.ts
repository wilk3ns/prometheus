import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requirementLineDevRoutes } from '../src/composition/dev-routes.js';
import { buildApp } from '../src/http/app.js';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { art9Consent, vaultIt } from './support/vault-it.js';

/**
 * [T7-M-R] LOCAL-ONLY `POST /api/v1/dev/applications/:id/health-line`: no golden fixture has a pre-arrival health line, so a browser journey could not reach the Art. 9 consent upload.
 * The route adds a `MEDICAL_CERTIFICATE` line (HEALTH_ART9, phase SUBMISSION) through the blueprint's own tables; the upload gate and the consent binding then run UNCHANGED.
 */
describe('[T7-M-R] dev seed: an uploadable pre-arrival HEALTH line', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let v: ReturnType<typeof vaultIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
      STRIPE_WEBHOOK_AWAIT_MS: '15000',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    v = vaultIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const app = (dev: boolean) =>
    buildApp({ ...h.runtime, devEndpoints: dev, devRoutes: requirementLineDevRoutes(h.runtime.db) }).app;
  const seed = (dev: boolean, id: string) =>
    app(dev).request(`/api/v1/dev/applications/${id}/health-line`, { method: 'POST' });
  const uploadUrl = (s: Session, slot: string, extra: Record<string, unknown> = {}) =>
    v.api(s, 'POST', '/documents/upload-url', {
      slot_group_id: slot,
      size_bytes: 10,
      mime: 'application/pdf',
      ...extra,
    });

  it('the seeded line is a HEALTH slot: the upload is refused without the Art. 9 consent and opens with it; the seed is idempotent', async () => {
    const s = await c.buyer('dev-health');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    adminSql(
      `UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE applicant_id = '${s.applicantId}'`,
    );
    const application = adminSql(
      `SELECT id FROM apps.application WHERE applicant_id = '${s.applicantId}' ORDER BY created_at LIMIT 1`,
    );
    const first = await seed(true, application);
    expect(first.status).toBe(200);
    const body = (await first.json()) as Record<string, string>;
    expect(body).toMatchObject({
      requirement_code: 'MEDICAL_CERTIFICATE',
      phase: 'SUBMISSION',
      status: 'MISSING',
    });
    const again = (await (await seed(true, application)).json()) as Record<string, string>;
    expect(again['checklist_item_id']).toBe(body['checklist_item_id']);
    expect(
      adminSql(
        `SELECT count(*) FROM apps.checklist_item WHERE application_id = '${application}' AND requirement_code = 'MEDICAL_CERTIFICATE'`,
      ),
    ).toBe('1');
    // the gate runs unchanged: no consent -> 422 ART9_CONSENT_REQUIRED; the exact shown text -> 201
    const none = await uploadUrl(s, String(body['slot_group_id']));
    expect([none.status, none.body['code']]).toEqual([422, 'ART9_CONSENT_REQUIRED']);
    const ok = await uploadUrl(s, String(body['slot_group_id']), { art9_consent: art9Consent('en') });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('the essay line: a MOTIVATION_LETTER (TEXT) slot is seeded on the same application, idempotently, and is not a health slot (no consent asked)', async () => {
    const s = await c.buyer('dev-essay');
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    adminSql(
      `UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE applicant_id = '${s.applicantId}'`,
    );
    const application = adminSql(
      `SELECT id FROM apps.application WHERE applicant_id = '${s.applicantId}' ORDER BY created_at LIMIT 1`,
    );
    const post = () =>
      app(true).request(`/api/v1/dev/applications/${application}/essay-line`, { method: 'POST' });
    const first = (await (await post()).json()) as Record<string, string>;
    expect(first).toMatchObject({
      requirement_code: 'MOTIVATION_LETTER',
      phase: 'SUBMISSION',
      status: 'MISSING',
    });
    expect(((await (await post()).json()) as Record<string, string>)['checklist_item_id']).toBe(
      first['checklist_item_id'],
    );
    // CONTROL: unlike the health line this slot takes an upload without the Art. 9 consent
    const ok = await uploadUrl(s, String(first['slot_group_id']));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('an unknown or malformed application is 404; absent without devEndpoints (404, no row) and from the production composition', async () => {
    expect((await seed(true, randomUUID())).status).toBe(404);
    expect((await seed(true, 'not-a-uuid')).status).toBe(404);
    expect((await seed(false, randomUUID())).status).toBe(404);
    const read = (f: string): string => readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const file of ['../src/composition/prod.ts', '../src/bootstrap.ts', '../src/http/app.ts'])
      expect(read(file), file).not.toContain('dev-routes');
    expect(read('../src/server.ts')).toContain('requirementLineDevRoutes(');
  });
});
