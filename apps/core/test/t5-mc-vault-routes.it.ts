import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { seedBlueprintCatalog, seedBuyerProfile, waitFor } from './support/blueprint-it.js';

/**
 * [T5-M-C][gate 6][RT-03] the vault HTTP surface: ownership (a foreign slot or document is a 404, never a 403), the signed
 * upload slot (type and size are part of the signature, <= 5 minutes, into `quarantine`), the status read and its short-lived
 * `clean-vault` link, and the essay-review guards. Presigning is local computation: no object store is needed for these.
 */
describe('[T5-M-C][gate 6] vault routes', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;
  beforeAll(async () => {
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          stallAfterMs: 20_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
        },
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const api = (s: Session, method: string, path: string, body?: unknown, idem = false) =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(idem ? { idem: true } : {}),
    });

  async function owner(tag: string) {
    const cat = await seedBlueprintCatalog(`vr${tag}${randomUUID().slice(0, 4)}`);
    const filler = await seedBlueprintCatalog(`vrf${randomUUID().slice(0, 4)}`);
    const s = await c.buyer(`vr-${tag}`);
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const slots = await waitFor('slot groups', async () => {
      const r = await db()
        .selectFrom('apps.slot_group')
        .select(['id', 'requirement_code'])
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length > 0 ? r : undefined;
    });
    const app = await waitFor(
      'an application',
      async () =>
        await db()
          .selectFrom('apps.application')
          .selectAll()
          .where('applicant_id', '=', s.applicantId)
          .where('program_id', '=', cat.item.program_id)
          .executeTakeFirst(),
    );
    return { s, slot: (code: string) => slots.find((x) => x.requirement_code === code)?.id ?? '', app };
  }

  it('upload-url: a foreign or unknown slot group is a 404; an own one yields a SIGNED, 5 minute, quarantine-only PUT and a PENDING row typed by the SLOT (the client never names the type)', async () => {
    const a = await owner('up');
    const b = await owner('up2');
    expect(
      (
        await api(b.s, 'POST', '/documents/upload-url', {
          slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'),
          size_bytes: 1000,
          mime: 'application/pdf',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(a.s, 'POST', '/documents/upload-url', {
          slot_group_id: randomUUID(),
          size_bytes: 1000,
          mime: 'application/pdf',
        })
      ).status,
    ).toBe(404);
    const ok = await api(a.s, 'POST', '/documents/upload-url', {
      slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'),
      size_bytes: 123_456,
      mime: 'application/pdf',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const url = new URL(String(ok.body['upload_url']));
    const id = String(ok.body['document_id']);
    expect(url.pathname).toBe(`/quarantine/doc/${id}/q`);
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toMatch(/content-length/);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toMatch(/content-type/);
    expect(ok.body['method']).toBe('PUT');
    const row = await db()
      .selectFrom('vault.document')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      applicant_id: a.s.applicantId,
      document_type: 'TRANSCRIPT_OF_RECORDS',
      validation_status: 'PENDING',
      quarantine_blob: `doc/${id}/q`,
      mime: 'application/pdf',
      size_bytes: '123456',
    });
  }, 120_000);

  it('upload-url refuses what the pipeline never accepts: above 15 MiB, a non-document mime, unknown members (400)', async () => {
    const a = await owner('bad');
    for (const body of [
      { slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'), size_bytes: 15_728_641, mime: 'application/pdf' },
      { slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'), size_bytes: 0, mime: 'application/pdf' },
      { slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'), size_bytes: 10, mime: 'text/html' },
      {
        slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'),
        size_bytes: 10,
        mime: 'application/pdf',
        document_type: 'PASSPORT_BIO',
      },
    ])
      expect((await api(a.s, 'POST', '/documents/upload-url', body)).status).toBe(400);
  }, 90_000);

  it('GET /documents/:id: a foreign document is a 404; PENDING has no link; VALIDATED carries a clean-vault link of <= 5 minutes; a REJECTED document has none', async () => {
    const a = await owner('get');
    const b = await owner('get2');
    const made = await api(a.s, 'POST', '/documents/upload-url', {
      slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'),
      size_bytes: 50,
      mime: 'application/pdf',
    });
    const id = String(made.body['document_id']);
    expect((await api(b.s, 'GET', `/documents/${id}`)).status).toBe(404);
    const pending = await api(a.s, 'GET', `/documents/${id}`);
    expect(pending.body).toMatchObject({
      id,
      validation_status: 'PENDING',
      download_url: null,
      document_type: 'TRANSCRIPT_OF_RECORDS',
    });
    // a hash of its own: a fixed one is shared with every other file that seeds the same value (t5-vault-erasure's sibling-hash case counts the rows holding it)
    const outSha = (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64);
    await sql`UPDATE vault.document SET validation_status = 'VALIDATED', clean_blob = ${`doc/${id}/c`}, out_sha256 = ${outSha} WHERE id = ${id}::uuid`.execute(
      db(),
    );
    const done = await api(a.s, 'GET', `/documents/${id}`);
    const link = new URL(String(done.body['download_url']));
    expect(link.pathname).toBe(`/clean-vault/doc/${id}/c`);
    expect(Number(link.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);
    expect(done.body['out_sha256']).toBe(outSha);
    await sql`UPDATE vault.document SET validation_status = 'REJECTED' WHERE id = ${id}::uuid`.execute(db());
    expect((await api(a.s, 'GET', `/documents/${id}`)).body['download_url']).toBeNull();
  }, 90_000);

  it('confirm: a foreign document is a 404, a body with another member is 400, a hash that is not SHA-256 is 400', async () => {
    const a = await owner('conf');
    const b = await owner('conf2');
    const id = String(
      (
        await api(a.s, 'POST', '/documents/upload-url', {
          slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'),
          size_bytes: 50,
          mime: 'application/pdf',
        })
      ).body['document_id'],
    );
    expect(
      (await api(b.s, 'POST', `/documents/${id}/confirm`, { sha256: 'a'.repeat(64) }, true)).status,
    ).toBe(404);
    expect((await api(a.s, 'POST', `/documents/${id}/confirm`, { sha256: 'xyz' }, true)).status).toBe(400);
    expect(
      (await api(a.s, 'POST', `/documents/${id}/confirm`, { sha256: 'a'.repeat(64), extra: 1 }, true)).status,
    ).toBe(400);
  }, 90_000);

  it('essay-review: a foreign document / application is 404; a document that is not a validated essay is 409; GET of a foreign review is 404', async () => {
    const a = await owner('essay');
    const b = await owner('essay2');
    const id = String(
      (
        await api(a.s, 'POST', '/documents/upload-url', {
          slot_group_id: a.slot('TRANSCRIPT_OF_RECORDS'),
          size_bytes: 50,
          mime: 'application/pdf',
        })
      ).body['document_id'],
    );
    expect(
      (await api(b.s, 'POST', `/documents/${id}/essay-review`, { application_id: b.app.id }, true)).status,
    ).toBe(404);
    expect(
      (await api(a.s, 'POST', `/documents/${id}/essay-review`, { application_id: b.app.id }, true)).status,
    ).toBe(404);
    expect(
      (await api(a.s, 'POST', `/documents/${id}/essay-review`, { application_id: a.app.id }, true)).status,
    ).toBe(409);
    expect((await api(a.s, 'GET', `/essay-reviews/${randomUUID()}`)).status).toBe(404);
  }, 90_000);
});
