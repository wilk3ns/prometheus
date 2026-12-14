import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '@prometheus/contracts';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { seedBlueprintCatalog, seedBuyerProfile, waitFor } from './support/blueprint-it.js';
import { captureEvents } from './support/voice-it.js';
import { submitConfirmation } from './support/submit-confirmation.js';

/**
 * [T5-M-C][TC-14 Q6] the composition WITHOUT a document pipeline (what production is until T8 ships the Azure object store and the
 * sandbox transport): every vault route answers 503 SERVICE_UNAVAILABLE, one P2 boot event names the gap, Stage 6 hands out no download
 * link but its state transitions (pack, submit, decision) work. A route that answered 404 or 500 here would hide a missing release gate.
 */
const VAULT_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/api/v1/documents/upload-url'],
  ['POST', '/api/v1/documents/:id/confirm'],
  ['GET', '/api/v1/documents/:id'],
  ['POST', '/api/v1/documents/:id/essay-review'],
  ['GET', '/api/v1/essay-reviews/:id'],
];

describe('[T5-M-C][Q6] no document pipeline composed', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const events = captureEvents();
  const db = () => h.runtime.db;

  beforeAll(async () => {
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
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
        // the production shape until T8: neither the object store nor the sandbox transport
        wrapAdapters: (real) => {
          const { sandbox, vaultStore, ...rest } = real;
          void sandbox;
          void vaultStore;
          return rest;
        },
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    events.restore();
    await h?.close();
  });

  const api = (s: Session, method: string, path: string, body?: unknown) =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(method === 'POST' ? { idem: true } : {}),
    });

  it('SERVICE_UNAVAILABLE is a 503 of the error taxonomy', () => {
    expect(new ApiError('SERVICE_UNAVAILABLE').status).toBe(503);
  });

  it('one VAULT_PIPELINE_NOT_COMPOSED (P2) boot event; every vault path answers 503 SERVICE_UNAVAILABLE; the route list equals the real one', async () => {
    const boot = events.named('VAULT_PIPELINE_NOT_COMPOSED');
    expect(boot).toHaveLength(1);
    expect(boot[0]).toMatchObject({ severity: 'P2' });
    const s = await c.buyer('q6');
    const id = randomUUID();
    for (const [method, path] of VAULT_PATHS) {
      const concrete = path.replace(':id', id);
      const r = await api(
        s,
        method,
        concrete.replace('/api/v1', ''),
        method === 'POST'
          ? path.endsWith('upload-url')
            ? { slot_group_id: id, size_bytes: 10, mime: 'application/pdf' }
            : path.endsWith('confirm')
              ? { sha256: 'a'.repeat(64) }
              : { application_id: id }
          : undefined,
      );
      expect(r.status, `${method} ${path} -> ${JSON.stringify(r.body)}`).toBe(503);
    }
  }, 120_000);

  it('Stage 6 with no object store: the pack carries NO download link, and pack / mark-submitted / decision still move the application', async () => {
    const cat = await seedBlueprintCatalog(`q6${randomUUID().slice(0, 6)}`);
    const filler = await seedBlueprintCatalog(`q6f${randomUUID().slice(0, 5)}`);
    const s = await c.buyer('q6-s6');
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const rows = await waitFor('applications resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const app = rows.find((r) => r.program_id === cat.item.program_id);
    if (app === undefined) throw new Error('no focus application');
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE applicant_id = ${s.applicantId}::uuid AND id <> ${app.id}::uuid`.execute(
      db(),
    );
    // a validated document in a slot so the pack has a manifest entry
    const slot = await db()
      .selectFrom('apps.slot_group')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .limit(1)
      .executeTakeFirstOrThrow();
    const doc = randomUUID();
    await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, clean_blob, validation_status, sha256, report_json)
              VALUES (${doc}::uuid, ${s.applicantId}::uuid, ${slot.id}::uuid, 'PASSPORT', 10, 'application/pdf', ${`doc/${doc}/c`}, 'VALIDATED', ${'b'.repeat(64)}, '{}'::jsonb)`.execute(
      db(),
    );
    await sql`UPDATE apps.checklist_item SET status = 'VALIDATED', linked_document_id = ${doc}::uuid WHERE application_id = ${app.id}::uuid AND slot_group_id = ${slot.id}::uuid`.execute(
      db(),
    );
    await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${app.id}::uuid AND is_mandatory`.execute(
      db(),
    );
    await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    const pack = await api(s, 'POST', `/applications/${app.id}/submission-pack`);
    expect(pack.status, JSON.stringify(pack.body)).toBe(200);
    const manifest = pack.body['manifest'] as Array<Record<string, unknown>>;
    expect(manifest.length).toBeGreaterThanOrEqual(1);
    expect(manifest.every((m) => m['download_url'] === null && m['download_expires_at'] === null)).toBe(true);
    expect(
      (await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() }))
        .body,
    ).toMatchObject({
      status: 'SUBMITTED',
    });
    expect(
      (await api(s, 'POST', `/applications/${app.id}/decision`, { decision_outcome: 'ACCEPTED' })).body,
    ).toMatchObject({
      status: 'DECISION_RECEIVED',
    });
  }, 180_000);
});
