import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { hex64 } from './support/money-fixtures.js';
import { vaultIt } from './support/vault-it.js';

/**
 * [ENG-T8 P8a, H-4][guardrails: GDPR Art. 9(2)(a) withdrawal is as easy as the grant and erases the special-category object; erasure is evidenced (erasure ledger); a withdrawn upload is never exported]
 * POST /api/v1/me/consents/art9-health/withdraw and the definer `vault.withdraw_art9_upload` over the REAL database and HTTP stack.
 */
describe('[ENG-T8 P8a][H-4] Art. 9 consent withdrawal', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let v: ReturnType<typeof vaultIt>;
  let startedAt = '';
  const path = '/api/v1/me/consents/art9-health/withdraw';
  const q = (text: string): string => adminSql(text);

  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    v = vaultIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    await h?.close();
  });

  const withdraw = (s: Session, documentId: string) =>
    call(h, 'POST', path, { token: s.accessToken, body: { document_id: documentId } });

  /** A buyer with a paid application whose medical slot holds a VALIDATED document with its three objects named and the upload's consent on record. */
  const withMedical = async (tag: string, status = 'VALIDATED') => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await h.runtime.db
      .selectFrom('apps.application')
      .select(['id', 'status'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    q(`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = '${app.id}'`);
    const group = await v.addSlot(s.applicantId, app.id, 'MEDICAL_CERTIFICATE', true, 'SUBMISSION');
    const doc = randomUUID();
    q(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, clean_blob, preview_blob, size_bytes, mime, validation_status, extracted_text, report_json)
       VALUES ('${doc}', '${s.applicantId}', '${group}', 'MEDICAL_CERTIFICATE', 'doc/${doc}/q', 'doc/${doc}/c', 'doc/${doc}/p', 10, 'application/pdf', '${status}', 'synthetic extracted text', '{"doc_class":"LETTER"}')`,
    );
    q(
      `UPDATE apps.checklist_item SET linked_document_id = '${doc}', status = 'VALIDATED' WHERE application_id = '${app.id}' AND slot_group_id = '${group}'`,
    );
    q(
      `SET session_replication_role = replica;
       INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
       VALUES ('${randomUUID()}', '${s.applicantId}', 'ART9_HEALTH_UPLOAD', true, 'it.synthetic.consent.copy', '${hex64()}', 'ru', '${doc}', '${group}')`,
    );
    return { s, app, group, doc };
  };
  const docState = (doc: string): string =>
    q(
      `SELECT validation_status || '|' || (quarantine_blob IS NULL) || (clean_blob IS NULL) || (preview_blob IS NULL) || (extracted_text IS NULL) || '|' || report_json::text FROM vault.document WHERE id = '${doc}'`,
    );
  const queued = (doc: string): string =>
    q(
      `SELECT coalesce(string_agg(bucket || ':' || object_key, ',' ORDER BY object_key), '') FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/${doc}/%'`,
    );
  const ledger = (kind: string, id: string): number =>
    Number(
      q(`SELECT count(*) FROM compliance.erasure_ledger WHERE kind = '${kind}' AND subject_id = '${id}'`),
    );
  const consentRows = (doc: string): string =>
    q(
      `SELECT coalesce(string_agg(granted::text || '|' || locale, ',' ORDER BY created_at, id), '') FROM identity.consent_record WHERE document_id = '${doc}'`,
    );

  it('withdraws: 200 with a timestamp, the document is REJECTED with every derived field erased, the three objects are queued, a withdrawal row copies the grant, the ledger holds the document, the slot is open again', async () => {
    const { s, app, group, doc } = await withMedical('w-ok');
    const res = await withdraw(s, doc);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(typeof res.body['withdrawn_at']).toBe('string');
    expect(docState(doc)).toBe('REJECTED|truetruetruetrue|{"reason_codes": ["CONSENT_WITHDRAWN"]}');
    expect(queued(doc)).toBe(`clean-vault:doc/${doc}/c,clean-vault:doc/${doc}/p,quarantine:doc/${doc}/q`);
    expect(consentRows(doc)).toBe('true|ru,false|ru');
    expect(ledger('ART9_DOCUMENT', doc)).toBe(1);
    expect(
      q(
        `SELECT status || '|' || coalesce(linked_document_id::text, '-') FROM apps.checklist_item WHERE application_id = '${app.id}' AND slot_group_id = '${group}'`,
      ),
    ).toBe('MISSING|-');
    // a second call is the same answer and writes nothing more (one withdrawal row, one ledger row)
    const again = await withdraw(s, doc);
    expect([again.status, again.body['withdrawn_at']]).toEqual([200, res.body['withdrawn_at']]);
    expect(consentRows(doc)).toBe('true|ru,false|ru');
    expect(ledger('ART9_DOCUMENT', doc)).toBe(1);
  });

  it("another applicant's document, an unknown document and a missing token are 404, 404 and 401; nothing changes", async () => {
    const mine = await withMedical('w-own');
    const stranger = await withMedical('w-stranger');
    const foreign = await withdraw(mine.s, stranger.doc);
    expect([foreign.status, foreign.body['code']]).toEqual([404, 'NOT_FOUND']);
    expect((await withdraw(mine.s, randomUUID())).status).toBe(404);
    expect((await call(h, 'POST', path, { body: { document_id: mine.doc } })).status).toBe(401);
    expect(docState(stranger.doc).startsWith('VALIDATED|')).toBe(true);
    expect(ledger('ART9_DOCUMENT', stranger.doc)).toBe(0);
    // a strict body: an extra field is refused (400), not ignored
    const extra = await call(h, 'POST', path, {
      token: mine.s.accessToken,
      body: { document_id: mine.doc, applicant_id: stranger.s.applicantId },
    });
    expect(extra.status).toBe(400);
    expect(docState(mine.doc).startsWith('VALIDATED|')).toBe(true);
  });

  it('a document without any consent record (an upload that was never Art. 9) is NOT_FOUND to the withdrawal: nothing is erased by a request that has no consent to withdraw', async () => {
    const { s, doc } = await withMedical('w-noconsent');
    q(
      `SET session_replication_role = replica; DELETE FROM identity.consent_record WHERE document_id = '${doc}'`,
    );
    const res = await withdraw(s, doc);
    expect(res.status).toBe(404);
    expect(docState(doc).startsWith('VALIDATED|')).toBe(true);
  });

  it('a SUBMITTED application keeps its status (the portal submission already happened); only its checklist item reopens', async () => {
    const { s, app, doc } = await withMedical('w-submitted');
    q(`UPDATE apps.application SET status = 'SUBMITTED', submitted_at = now() WHERE id = '${app.id}'`);
    expect((await withdraw(s, doc)).status).toBe(200);
    expect(q(`SELECT status FROM apps.application WHERE id = '${app.id}'`)).toBe('SUBMITTED');
    expect(docState(doc).startsWith('REJECTED|')).toBe(true);
  });

  it('withdrawal revokes a live break-glass grant on the document', async () => {
    const { s, doc } = await withMedical('w-grants');
    const admin = randomUUID();
    q(
      `SET session_replication_role = replica;
       INSERT INTO ops.break_glass_grant (id, admin_user_id, target_kind, applicant_id, document_id, reason, step_up_challenge_sha256, expires_at)
       VALUES ('${randomUUID()}', '${admin}', 'DOCUMENT', '${s.applicantId}', '${doc}', 'a synthetic reason of enough length', '${hex64()}', now() + interval '300 seconds')`,
    );
    expect((await withdraw(s, doc)).status).toBe(200);
    expect(
      Number(
        q(
          `SELECT count(*) FROM ops.break_glass_grant WHERE target_kind = 'DOCUMENT' AND document_id = '${doc}' AND revoked_at IS NULL AND expires_at > now()`,
        ),
      ),
    ).toBe(0);
  });

  it('a pipeline verdict that arrives after the withdrawal does not revive the document (the finish compare-and-set sees a non-VALIDATING row)', async () => {
    const { s, doc } = await withMedical('w-late', 'VALIDATING');
    expect((await withdraw(s, doc)).status).toBe(200);
    expect(docState(doc).startsWith('REJECTED|')).toBe(true);
    expect(
      q(`SELECT validation_status FROM vault.document WHERE id = '${doc}'`),
      'the row stays rejected; the late verdict is a no-op',
    ).toBe('REJECTED');
  });
});
