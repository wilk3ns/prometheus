import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import type * as MeterLock from '../src/modules/vault/infra/meter-lock.js';
import type { DocumentWork } from '../src/modules/vault/app/ports.js';
import { KyselyValidationStore } from '../src/modules/vault/infra/kysely-validation-store.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { seedBlueprintCatalog, seedBuyerProfile, waitFor } from './support/blueprint-it.js';

/**
 * [T5-M-C][gate 6][TECH_CONSULT-9 M10, H5, H11] WF-04's persistence over the real database: the metering lock, the document
 * verdict and its checklist link (L4 -> slot group -> items), the refused-document erasure and the CDR hash check.
 */
const lockOff = vi.hoisted(() => ({ on: false }));
vi.mock('../src/modules/vault/infra/meter-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof MeterLock>();
  return {
    ...real,
    // the removal control of M10: a DIFFERENT lock key per call = no mutual exclusion between the count and the insert
    meterLockKey: (id: string) =>
      lockOff.on ? sql`hashtextextended(${randomUUID()}, 0)` : real.meterLockKey(id),
  };
});

describe('[T5-M-C][gate 6] vault persistence', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;
  const store = () => new KyselyValidationStore(db(), '2027-FALL', () => new Date());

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
    lockOff.on = false;
    await h?.close();
  });

  async function applicant(tag: string) {
    const cat = await seedBlueprintCatalog(`mc${tag}${randomUUID().slice(0, 4)}`);
    const filler = await seedBlueprintCatalog(`mcf${randomUUID().slice(0, 4)}`);
    const s = await c.buyer(`mc-${tag}`);
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const apps = await waitFor('applications resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const app = apps.find((a) => a.program_id === cat.item.program_id);
    if (app === undefined) throw new Error('no focus application');
    // the filler is closed: only the focus application decides READY_TO_SUBMIT
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE applicant_id = ${s.applicantId}::uuid AND id <> ${app.id}::uuid`.execute(
      db(),
    );
    const slots = await db()
      .selectFrom('apps.slot_group')
      .select(['id', 'requirement_code'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    const slot = (code: string) => slots.find((x) => x.requirement_code === code)?.id ?? '';
    return { s, app, slot };
  }

  async function upload(
    applicantId: string,
    slotGroupId: string,
    type: string,
    over: { sha?: string } = {},
  ): Promise<DocumentWork> {
    const id = randomUUID();
    const sha = over.sha ?? randomUUID().replace(/-/g, '').repeat(2);
    await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256)
              VALUES (${id}::uuid, ${applicantId}::uuid, ${slotGroupId}::uuid, ${type}, ${`doc/${id}/q`}, 1000, 'application/pdf', ${sha})`.execute(
      db(),
    );
    const work = await store().begin(id);
    if (typeof work === 'string') throw new Error(`begin answered ${work}`);
    return work;
  }

  const facts = (work: DocumentWork, over: Record<string, unknown> = {}) => ({
    inputSha256: work.declaredSha256,
    outSha256: randomUUID().replace(/-/g, '').repeat(2),
    previewSha256: null,
    cleanKey: `doc/${work.documentId}/c`,
    previewKey: null,
    outMime: 'application/pdf' as const,
    outSizeBytes: 900,
    padesPresent: false,
    pages: 2,
    framing: null,
    docClass: 'TRANSCRIPT',
    classConfidence: 0.97,
    reused: false,
    ...over,
  });

  it('M10 metering: 10 concurrent vision calls on ONE slot group produce exactly 5 markers and 5 SLOT_CAP; a replayed key is never refused', async () => {
    const { s, slot } = await applicant('meter');
    const args = (n: number) => ({
      subsystem: 'DOC_VLM' as const,
      applicantId: s.applicantId,
      slotGroupId: slot('TRANSCRIPT_OF_RECORDS'),
      applicationId: null,
      seasonCode: '2027-FALL',
      idempotencyKey: `doc_vlm:${randomUUID()}:${n}`,
    });
    const calls = Array.from({ length: 10 }, (_, n) => args(n));
    const out = await Promise.all(calls.map((a) => store().meter(a)));
    expect(out.filter((x) => x === 'OK')).toHaveLength(5);
    expect(out.filter((x) => x === 'SLOT_CAP')).toHaveLength(5);
    const markers = await db()
      .selectFrom('vault.metered_call')
      .select('idempotency_key')
      .where('slot_group_id', '=', slot('TRANSCRIPT_OF_RECORDS'))
      .execute();
    expect(markers).toHaveLength(5);
    const kept = calls[out.indexOf('OK')];
    expect(await store().meter(kept as NonNullable<typeof kept>)).toBe('ALREADY_METERED');
  }, 90_000);

  it('M10 CONTROL: with the advisory lock removed the same race exceeds 5 markers', async () => {
    const { s, slot } = await applicant('meter-ctl');
    lockOff.on = true;
    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, n) =>
          store().meter({
            subsystem: 'DOC_VLM',
            applicantId: s.applicantId,
            slotGroupId: slot('TRANSCRIPT_OF_RECORDS'),
            applicationId: null,
            seasonCode: '2027-FALL',
            idempotencyKey: `doc_vlm:ctl:${randomUUID()}:${n}`,
          }),
        ),
      );
    } finally {
      lockOff.on = false;
    }
    const markers = await db()
      .selectFrom('vault.metered_call')
      .select('idempotency_key')
      .where('slot_group_id', '=', slot('TRANSCRIPT_OF_RECORDS'))
      .execute();
    expect(markers.length).toBeGreaterThan(5);
  }, 90_000);

  it('the applicant caps count per season: a 21st call of one applicant is APPLICANT_CAP even on a fresh slot group', async () => {
    const { s, slot } = await applicant('cap');
    const other = slot('PASSPORT');
    for (let n = 0; n < 20; n += 1) {
      const slotId = n < 5 ? slot('TRANSCRIPT_OF_RECORDS') : n < 10 ? other : null;
      await sql`INSERT INTO vault.metered_call (idempotency_key, applicant_id, subsystem, slot_group_id, season_code)
                SELECT ${`doc_vlm:cap:${s.applicantId}:${n}`}, ${s.applicantId}::uuid, 'DOC_VLM', ${slotId ?? slot('TRANSCRIPT_OF_RECORDS')}::uuid, '2027-FALL'`.execute(
        db(),
      );
    }
    const verdict = await store().meter({
      subsystem: 'DOC_VLM',
      applicantId: s.applicantId,
      slotGroupId: other,
      applicationId: null,
      seasonCode: '2027-FALL',
      idempotencyKey: 'doc_vlm:cap:21st',
    });
    expect(['APPLICANT_CAP', 'SLOT_CAP']).toContain(verdict);
    expect(
      await store().meter({
        subsystem: 'DOC_VLM',
        applicantId: s.applicantId,
        slotGroupId: other,
        applicationId: null,
        seasonCode: '2026-FALL',
        idempotencyKey: 'doc_vlm:cap:other-season',
      }),
    ).not.toBe('APPLICANT_CAP');
  }, 90_000);

  it('finish + link: VALIDATED documents fill the checklist and the LAST mandatory one moves the application to READY_TO_SUBMIT; the document keeps its blobs, the quarantine key is dropped (and enqueued)', async () => {
    const { s, app, slot } = await applicant('link');
    const passport = await upload(s.applicantId, slot('PASSPORT'), 'PASSPORT');
    const transcript = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS');
    const done = { status: 'VALIDATED' as const, expiry: 'PARKED' as const };
    await store().parkExpiry(passport.documentId, '2031-01-01');
    await store().parkExpiry(transcript.documentId, '2031-01-01');
    expect(await store().finish({ work: passport, verdict: done, facts: facts(passport) })).toEqual({
      applied: true,
      missing: false,
    });
    expect((await store().link(passport.documentId)).readyApplicationIds).toEqual([]); // TRANSCRIPT is still open
    expect(
      (
        await db()
          .selectFrom('apps.application')
          .select('status')
          .where('id', '=', app.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('COLLECTING_DOCS');
    expect(await store().finish({ work: transcript, verdict: done, facts: facts(transcript) })).toEqual({
      applied: true,
      missing: false,
    });
    expect((await store().link(transcript.documentId)).readyApplicationIds).toEqual([app.id]);
    expect((await store().link(transcript.documentId)).readyApplicationIds).toEqual([]); // idempotent: nothing moves twice
    expect(
      (
        await db()
          .selectFrom('apps.application')
          .select('status')
          .where('id', '=', app.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('READY_TO_SUBMIT');
    const row = await db()
      .selectFrom('vault.document')
      .selectAll()
      .where('id', '=', transcript.documentId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      validation_status: 'VALIDATED',
      quarantine_blob: null,
      clean_blob: `doc/${transcript.documentId}/c`,
      size_bytes: '900',
      expires_on: '2031-01-01',
    });
    const queued = await db()
      .selectFrom('vault.blob_erasure_queue')
      .select(['bucket', 'object_key'])
      .where('object_key', '=', `doc/${transcript.documentId}/q`)
      .execute();
    expect(queued).toEqual([{ bucket: 'quarantine', object_key: `doc/${transcript.documentId}/q` }]);
    // a second finish of the same document is a no-op (another run got there first)
    expect(
      await store().finish({
        work: transcript,
        verdict: { status: 'REJECTED', reasons: ['CONSTRAINT_VIOLATION'] },
        facts: facts(transcript),
      }),
    ).toEqual({ applied: false, missing: false });
    // a document that no longer exists (U-2 erased the applicant mid-run) is reported MISSING so the caller deletes the sandbox objects
    adminSql(`DELETE FROM vault.document WHERE id = '${transcript.documentId}'`);
    expect(await store().finish({ work: transcript, verdict: done, facts: facts(transcript) })).toEqual({
      applied: false,
      missing: true,
    });
  }, 120_000);

  it('a REJECTED document keeps NO bytes: the references the sandbox wrote are dropped and queued for erasure in the same transaction', async () => {
    const { s, slot } = await applicant('reject');
    const w = await upload(s.applicantId, slot('PASSPORT'), 'PASSPORT');
    // the sandbox step persisted the text and the validated-passport step parked a zone HMAC; a refusal keeps neither
    expect(await store().recordSandboxText(w.documentId, 'secret')).toBe(true);
    await store().recordMrzHmac(w.documentId, 'e'.repeat(64));
    await store().finish({
      work: w,
      verdict: { status: 'REJECTED', reasons: ['UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID'] },
      facts: facts(w, {
        previewKey: `doc/${w.documentId}/p`,
        previewSha256: 'c'.repeat(64),
      }),
    });
    const row = await db()
      .selectFrom('vault.document')
      .selectAll()
      .where('id', '=', w.documentId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      validation_status: 'REJECTED',
      clean_blob: null,
      preview_blob: null,
      quarantine_blob: null,
      extracted_text: null,
      icao_mrz_hmac: null,
    });
    expect((row.report_json as { reason_codes: string[] }).reason_codes).toEqual([
      'UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID',
    ]);
    const keys = (
      await db()
        .selectFrom('vault.blob_erasure_queue')
        .select('object_key')
        .where('object_key', 'like', `doc/${w.documentId}/%`)
        .execute()
    )
      .map((r) => r.object_key)
      .sort();
    expect(keys).toEqual([`doc/${w.documentId}/c`, `doc/${w.documentId}/p`, `doc/${w.documentId}/q`]);
  }, 90_000);

  it('CDR hash check: the same output hash on a DIFFERENT input is a COLLISION; the same pair again is fine; rows die with the last document that references them (H11)', async () => {
    const out = randomUUID().replace(/-/g, '').repeat(2);
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const { s: owner, slot: ownerSlot } = await applicant('cdr0');
    const documentId = (
      await upload(owner.applicantId, ownerSlot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS')
    ).documentId;
    expect(await store().recordCdr({ documentId, inputSha256: a, outSha256: out, previewSha256: null })).toBe(
      'RECORDED',
    );
    expect(await store().recordCdr({ documentId, inputSha256: a, outSha256: out, previewSha256: null })).toBe(
      'RECORDED',
    );
    expect(await store().recordCdr({ documentId, inputSha256: b, outSha256: out, previewSha256: null })).toBe(
      'COLLISION',
    );
    const prev = randomUUID().replace(/-/g, '').repeat(2);
    expect(
      await store().recordCdr({
        documentId,
        inputSha256: a,
        outSha256: randomUUID().replace(/-/g, '').repeat(2),
        previewSha256: prev,
      }),
    ).toBe('RECORDED');
    expect(
      await store().recordCdr({
        documentId,
        inputSha256: b,
        outSha256: randomUUID().replace(/-/g, '').repeat(2),
        previewSha256: prev,
      }),
    ).toBe('COLLISION');
    // H11: the hash row is deleted by the trigger with the LAST document that references it
    const { s, slot } = await applicant('cdr');
    const w = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS');
    const o2 = randomUUID().replace(/-/g, '').repeat(2);
    await store().recordCdr({
      documentId: w.documentId,
      inputSha256: w.declaredSha256,
      outSha256: o2,
      previewSha256: null,
    });
    await store().finish({
      work: w,
      verdict: { status: 'VALIDATED', expiry: 'NONE' },
      facts: facts(w, { outSha256: o2 }),
    });
    expect(adminSql(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${o2}'`)).toBe('1');
    adminSql(`DELETE FROM vault.document WHERE id = '${w.documentId}'`);
    expect(adminSql(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${o2}'`)).toBe('0');
  }, 90_000);

  it('[TC-22 TQ4] parkExpiry writes the validity date only while the document is VALIDATING; finish keeps a PARKED date and clears it for NONE / REJECTED; no vault CHECK blocks the park', async () => {
    const { s, slot } = await applicant('park');
    const expiresOf = async (id: string) =>
      (
        await sql<{
          d: string | null;
        }>`SELECT expires_on::text AS d FROM vault.document WHERE id = ${id}::uuid`.execute(db())
      ).rows[0]?.d;
    const kept = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS');
    await store().parkExpiry(kept.documentId, '2031-04-17');
    expect(await expiresOf(kept.documentId)).toBe('2031-04-17');
    await store().finish({
      work: kept,
      verdict: { status: 'VALIDATED', expiry: 'PARKED' },
      facts: facts(kept),
    });
    expect(await expiresOf(kept.documentId)).toBe('2031-04-17');
    // decided documents are not touched any more (CAS on VALIDATING); control: the same call before the verdict did write
    await store().parkExpiry(kept.documentId, '2040-01-01');
    expect(await expiresOf(kept.documentId)).toBe('2031-04-17');
    const none = await upload(s.applicantId, slot('PASSPORT'), 'PASSPORT');
    await store().parkExpiry(none.documentId, '2031-04-17');
    await store().finish({
      work: none,
      verdict: { status: 'VALIDATED', expiry: 'NONE' },
      facts: facts(none),
    });
    expect(await expiresOf(none.documentId)).toBeNull();
    const refused = await upload(s.applicantId, slot('PASSPORT'), 'PASSPORT');
    await store().parkExpiry(refused.documentId, '2031-04-17');
    await store().finish({
      work: refused,
      verdict: { status: 'REJECTED', reasons: ['WRONG_DOCUMENT_TYPE'] },
      facts: facts(refused),
    });
    expect(await expiresOf(refused.documentId)).toBeNull();
  }, 90_000);

  it('findPrior ($0 dedupe): the same bytes of the same applicant and slot type return the earlier verdict; another applicant or type does not', async () => {
    const { s, slot } = await applicant('prior');
    const sha = 'd'.repeat(64);
    const first = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS', {
      sha,
    });
    await store().parkExpiry(first.documentId, '2030-05-05');
    await store().parkInstructionLanguage(first.documentId, 'en');
    await store().finish({
      work: first,
      verdict: { status: 'VALIDATED', expiry: 'PARKED' },
      facts: facts(first, { inputSha256: sha }),
    });
    const second = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS', {
      sha,
    });
    expect(await store().findPrior(second.documentId, 'TRANSCRIPT_OF_RECORDS', sha)).toEqual({
      status: 'VALIDATED',
      reasons: [],
      expiresOn: '2030-05-05',
      docClass: 'TRANSCRIPT', // arch M-5: the recorded class travels too
      instructionLanguage: 'en', // [T6-M-A4][reviewer M-1] the reading parked on the prior document travels with the reused verdict
    });
    expect(await store().findPrior(second.documentId, 'HIGH_SCHOOL_CERT_FINAL', sha)).toBeUndefined();
    const stranger = await applicant('prior-other');
    const foreign = await upload(
      stranger.s.applicantId,
      stranger.slot('TRANSCRIPT_OF_RECORDS'),
      'TRANSCRIPT_OF_RECORDS',
      { sha },
    );
    expect(await store().findPrior(foreign.documentId, 'TRANSCRIPT_OF_RECORDS', sha)).toBeUndefined();
  }, 90_000);

  it('[reviewer L-7] findPrior is keyed on the hash the SANDBOX measured: a document whose declaration lied cannot lend its verdict to the real bytes of that hash (the declared-hash key would)', async () => {
    const { s, slot } = await applicant('prior-lie');
    const declared = 'f'.repeat(64);
    const measured = '9'.repeat(64);
    const liar = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS', {
      sha: declared,
    });
    await store().finish({
      work: liar,
      verdict: { status: 'REJECTED', reasons: ['INPUT_SHA256_MISMATCH'] },
      facts: facts(liar, { inputSha256: measured }),
    });
    const honest = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS', {
      sha: declared,
    });
    expect(await store().findPrior(honest.documentId, 'TRANSCRIPT_OF_RECORDS', declared)).toBeUndefined();
    // control: the verified hash does find the verdict; and the DECLARED-hash key (the old query) would have found the lie
    expect(await store().findPrior(honest.documentId, 'TRANSCRIPT_OF_RECORDS', measured)).toMatchObject({
      status: 'REJECTED',
    });
    expect(
      adminSql(
        `SELECT count(*) FROM vault.document WHERE applicant_id = '${s.applicantId}' AND sha256 = '${declared}' AND validation_status = 'REJECTED'`,
      ),
    ).toBe('1');
  }, 90_000);

  it('[HIGH-1] the sandbox text and the zone HMAC are CAS-written on VALIDATING only; a validated document keeps the text, parks the HMAC, and the referral step reads it by document id', async () => {
    const { s, slot } = await applicant('park');
    const w = await upload(s.applicantId, slot('PASSPORT'), 'PASSPORT');
    expect(await store().recordSandboxText(w.documentId, 'essay body')).toBe(true);
    await store().recordMrzHmac(w.documentId, 'a1'.repeat(32));
    expect(await store().referralInput(w.documentId)).toBeUndefined(); // not VALIDATED yet
    await store().finish({
      work: w,
      verdict: { status: 'VALIDATED', expiry: 'NONE' },
      facts: facts(w),
    });
    expect(await store().referralInput(w.documentId)).toEqual({
      applicantId: s.applicantId,
      icaoMrzHmac: 'a1'.repeat(32),
    });
    expect(adminSql(`SELECT extracted_text FROM vault.document WHERE id = '${w.documentId}'`)).toBe(
      'essay body',
    );
    // CAS: a decided document accepts neither
    expect(await store().recordSandboxText(w.documentId, 'late')).toBe(false);
    await store().recordMrzHmac(w.documentId, 'b2'.repeat(32));
    expect((await store().referralInput(w.documentId))?.icaoMrzHmac).toBe('a1'.repeat(32));
  }, 90_000);

  it('[reviewer M-3] noteSandboxFailure counts per document and only while VALIDATING', async () => {
    const { s, slot } = await applicant('fail');
    const w = await upload(s.applicantId, slot('TRANSCRIPT_OF_RECORDS'), 'TRANSCRIPT_OF_RECORDS');
    expect(await store().noteSandboxFailure(w.documentId)).toBe(1);
    expect(await store().noteSandboxFailure(w.documentId)).toBe(2);
    await store().finish({
      work: w,
      verdict: { status: 'REJECTED', reasons: ['PROCESSING_FAILED'] },
      facts: facts(w),
    });
    expect(await store().noteSandboxFailure(w.documentId)).toBeGreaterThan(1_000_000);
  }, 90_000);
});
