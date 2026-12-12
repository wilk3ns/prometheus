import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTx } from '@prometheus/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cassetteKey, cassetteMaterialFor, writeCassette } from '@prometheus/ai';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  type BlueprintCatalog,
} from './support/blueprint-it.js';
import { ScriptedSandbox, sha } from './support/scripted-sandbox.js';
import { applyTranslationWaiverIn } from '../src/modules/apps/index.js';

/**
 * [T6-M-A4][HUMAN-4][architect PR-review C2 M-5] a $0 verdict reuse carries the prior document's recorded class, so a re-uploaded identical
 * diploma waives the translation again (the waiver reads `report_json.doc_class = DIPLOMA`). Real durable runtime, real router (replay).
 */
const TRANSLATION = 'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT';
const DIPLOMA = 'BACHELOR_DIPLOMA_OR_ENROLLMENT';
const RASTER = {
  DIPLOMA: Buffer.from(`preview-reuse-diploma-${randomUUID()}`),
  LETTER: Buffer.from(`preview-reuse-letter-${randomUUID()}`),
} as const;

describe('[T6-M-A4][HUMAN-4] verdict reuse keeps the class the translation waiver reads', () => {
  const sandbox = new ScriptedSandbox();
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let cat: BlueprintCatalog;
  let filler: BlueprintCatalog;
  const db = () => h.runtime.db;

  beforeAll(async () => {
    cat = await seedBlueprintCatalog(`rw${randomUUID().slice(0, 6)}`, {
      documentStages: {
        stage_1: [
          { code: DIPLOMA, mandatory: true },
          { code: TRANSLATION, mandatory: true },
        ],
      },
      acceptedLanguagesWithoutTranslation: ['it', 'en', 'fr', 'es'],
    });
    filler = await seedBlueprintCatalog(`rwf${randomUUID().slice(0, 5)}`);
    const dir = mkdtempSync(join(tmpdir(), 'reuse-waiver-cassettes-'));
    for (const docClass of ['DIPLOMA', 'LETTER'] as const) {
      const material = cassetteMaterialFor(
        {
          route: 'RTE-doc.vlm',
          vars: { declared_class: DIPLOMA, slot: DIPLOMA },
          images: [
            {
              mime: 'image/jpeg' as const,
              base64: RASTER[docClass].toString('base64'),
              sha256: sha(RASTER[docClass]),
            },
          ],
        },
        'gg.flash',
      );
      writeCassette(dir, {
        key: cassetteKey(material),
        material,
        note: `reuse-waiver ${docClass} that states English as the language of instruction`,
        response: {
          kind: 'GENERATE',
          text: JSON.stringify({
            doc_class: docClass,
            confidence: 0.97,
            tamper_flags: [],
            mrz_lines: null,
            printed_name_latin: null,
            expiry_date: null,
            instruction_language: 'en',
          }),
          inputTokens: 1_800,
          outputTokens: 260,
        },
      });
    }
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false', AI_CASSETTE_DIR: dir },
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
        wrapAdapters: (real) => ({ ...real, sandbox }),
        vaultWorkflow: {
          retry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          sandboxRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
        },
      },
    );
    sandbox.store = h.runtime.adapters.vaultStore;
    c = commerceIt(() => h);
  }, 180_000);
  afterAll(async () => {
    await h?.close();
  });

  const api = (s: Session, method: string, path: string, body?: unknown) =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(method === 'POST' ? { idem: true } : {}),
    });

  async function owner(tag: string) {
    const s = await c.buyer(`rw-${tag}`);
    await seedBuyerProfile(h, s.applicantId, { priorLanguage: 'en' });
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await waitFor('the application resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .select(['id', 'status'])
        .where('applicant_id', '=', s.applicantId)
        .where('program_id', '=', cat.item.program_id)
        .executeTakeFirst();
      return r?.status === 'COLLECTING_DOCS' ? r : undefined;
    });
    const slot = await db()
      .selectFrom('apps.slot_group')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('requirement_code', '=', DIPLOMA)
      .executeTakeFirstOrThrow();
    return { s, appId: app.id, slotId: slot.id };
  }

  async function upload(s: Session, slotId: string, bytes: Buffer) {
    const r = await api(s, 'POST', '/documents/upload-url', {
      slot_group_id: slotId,
      size_bytes: bytes.length,
      mime: 'application/pdf',
    });
    if (r.status !== 201) throw new Error(`upload-url answered ${r.status}: ${JSON.stringify(r.body)}`);
    const put = await fetch(String(r.body['upload_url']), {
      method: 'PUT',
      headers: r.body['headers'] as Record<string, string>,
      body: new Uint8Array(bytes),
    });
    expect(put.status).toBe(200);
    return { id: String(r.body['document_id']), sha: sha(bytes) };
  }
  const validate = async (s: Session, d: { id: string; sha: string }, raster: Buffer) => {
    sandbox.scripts.set(d.id, { rasterBytes: raster });
    expect((await api(s, 'POST', `/documents/${d.id}/confirm`, { sha256: d.sha })).status).toBe(202);
    return waitFor(
      `document ${d.id} final`,
      async () => {
        const r = await api(s, 'GET', `/documents/${d.id}`);
        return ['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE'].includes(String(r.body['validation_status']))
          ? r.body
          : undefined;
      },
      90_000,
    );
  };
  const translation = async (appId: string) =>
    db()
      .selectFrom('apps.checklist_item')
      .select(['status', 'waiver_reason'])
      .where('application_id', '=', appId)
      .where('requirement_code', '=', TRANSLATION)
      .executeTakeFirstOrThrow();
  const translationIs = (appId: string, status: string) =>
    waitFor(
      `translation ${status}`,
      async () => ((await translation(appId)).status === status ? true : undefined),
      30_000,
    );
  const reportOf = (documentId: string) =>
    JSON.parse(adminSql(`SELECT report_json FROM vault.document WHERE id = '${documentId}'`)) as Record<
      string,
      unknown
    >;

  /** The prior document goes (the vault's own erasure is out of scope here) and the waiver is re-evaluated, as the next recompute would. */
  const erase = async (appId: string, documentId: string) => {
    adminSql(
      `UPDATE apps.checklist_item SET linked_document_id = NULL WHERE linked_document_id = '${documentId}'`,
    );
    adminSql(`DELETE FROM vault.document WHERE id = '${documentId}'`);
    await runTx(db(), 'DEFAULT', (trx) => applyTranslationWaiverIn(trx, [appId]));
  };

  it('[M-5] a VALIDATED English diploma waives the translation; an identical re-upload is a REUSED verdict that keeps doc_class DIPLOMA, so once the prior document is gone the reused one alone still waives', async () => {
    const { s, appId, slotId } = await owner('ok');
    const bytes = Buffer.from(`diploma-bytes-${randomUUID()}`);
    const first = await upload(s, slotId, bytes);
    expect((await validate(s, first, RASTER.DIPLOMA))['validation_status']).toBe('VALIDATED');
    await translationIs(appId, 'WAIVED');
    const again = await upload(s, slotId, bytes);
    expect((await validate(s, again, RASTER.DIPLOMA))['validation_status']).toBe('VALIDATED');
    expect(reportOf(again.id)).toMatchObject({
      reused_verdict: true,
      doc_class: 'DIPLOMA',
      instruction_language: 'en',
    });
    await erase(appId, first.id);
    expect(await translation(appId)).toMatchObject({
      status: 'WAIVED',
      waiver_reason: 'INSTRUCTION_LANGUAGE_ACCEPTED',
    });
  }, 240_000);

  it('CONTROL: a prior VALIDATED in the same slot as class LETTER is reused as a LETTER: the reused document keeps doc_class LETTER and, once the prior is gone, the translation is not waived', async () => {
    const { s, appId, slotId } = await owner('letter');
    const bytes = Buffer.from(`letter-bytes-${randomUUID()}`);
    const first = await upload(s, slotId, bytes);
    expect((await validate(s, first, RASTER.LETTER))['validation_status']).toBe('VALIDATED');
    const again = await upload(s, slotId, bytes);
    expect((await validate(s, again, RASTER.LETTER))['validation_status']).toBe('VALIDATED');
    expect(reportOf(again.id)).toMatchObject({ reused_verdict: true, doc_class: 'LETTER' });
    await erase(appId, first.id);
    expect((await translation(appId)).status).toBe('MISSING');
  }, 240_000);
});
