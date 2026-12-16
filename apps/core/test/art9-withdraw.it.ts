import { randomUUID } from 'node:crypto';
import { S3BlobEraserAdapter, S3BlobStoreAdapter } from '@prometheus/infra-adapters/local';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KyselyArt9WithdrawalStore } from '../src/modules/vault/infra/kysely-art9-withdrawal-store.js';
import { BlobErasureDrainer } from '../src/modules/vault/infra/blob-erasure-drainer.js';
import { KyselyValidationStore } from '../src/modules/vault/infra/kysely-validation-store.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { testIds } from './support/ids.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { hex64 } from './support/money-fixtures.js';
import { vaultIt } from './support/vault-it.js';
import { holdWithdrawal } from './support/art9-withdrawal-hold.js';

/**
 * [ENG-T8 P8a, H-4, reviewer H-1, M-3, M-4][guardrails: GDPR Art. 9(2)(a) withdrawal is as easy as the grant and erases the special-category object and everything derived from it; erasure is
 * evidenced (erasure ledger); the student's withdrawal is one click for ALL health files (legal/03), or one file]
 * POST /api/v1/me/consents/art9-health/withdraw and the definer `vault.withdraw_art9_upload` over the REAL database, HTTP stack and object store.
 */
describe('[ENG-T8 P8a][H-4] Art. 9 consent withdrawal', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let v: ReturnType<typeof vaultIt>;
  let startedAt = '';
  let cleanVault: S3BlobStoreAdapter;
  let eraser: S3BlobEraserAdapter;
  const path = '/api/v1/me/consents/art9-health/withdraw';
  const q = (text: string): string => adminSql(text);

  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    v = vaultIt(() => h);
    const options = {
      endpoint: process.env['S3_ENDPOINT'] ?? 'http://localhost:9000',
      region: process.env['S3_REGION'] ?? 'eu-central-1',
      accessKeyId: process.env['S3_ACCESS_KEY_ID'] ?? 'minio-dev',
      secretAccessKey: await h.runtime.adapters.secrets.getSecret('s3_secret_access_key'),
      bucket: 'clean-vault',
    };
    cleanVault = new S3BlobStoreAdapter(options);
    eraser = new S3BlobEraserAdapter(options);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    cleanVault?.destroy();
    eraser?.destroy();
    await h?.close();
  });

  const withdraw = (s: Session, documentId?: string) =>
    call(h, 'POST', path, {
      token: s.accessToken,
      body: documentId === undefined ? {} : { document_id: documentId },
    });
  const db = () => h.runtime.db;

  const buyer = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select(['id', 'status'])
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    q(`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = '${app.id}'`);
    return { s, app };
  };
  type Buyer = Awaited<ReturnType<typeof buyer>>;

  /** A document of `code` in the buyer's slot, with its three objects named, hashes set, linked to a VALIDATED mandatory item; `consent` records the upload's Art. 9 consent. */
  const document = async (
    b: Buyer,
    over: { code?: string; status?: string; consent?: boolean; hashes?: boolean; item?: boolean } = {},
  ) => {
    const code = over.code ?? 'MEDICAL_CERTIFICATE';
    const group = await v.addSlot(b.s.applicantId, b.app.id, code, true, 'SUBMISSION');
    const doc = randomUUID();
    const hashes = over.hashes !== false;
    q(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, clean_blob, preview_blob, size_bytes, mime, validation_status, extracted_text, report_json, sha256, out_sha256, preview_sha256)
       VALUES ('${doc}', '${b.s.applicantId}', '${group}', '${code}', 'doc/${doc}/q', 'doc/${doc}/c', 'doc/${doc}/p', 10, 'application/pdf', '${over.status ?? 'VALIDATED'}', 'synthetic extracted text', '{"doc_class":"LETTER","input_sha256":"${hex64()}"}',
              ${hashes ? `'${hex64()}', '${hex64()}', '${hex64()}'` : 'NULL, NULL, NULL'})`,
    );
    if (over.item !== false)
      q(
        `UPDATE apps.checklist_item SET linked_document_id = '${doc}', status = 'VALIDATED' WHERE application_id = '${b.app.id}' AND slot_group_id = '${group}'`,
      );
    if (over.consent !== false)
      q(
        `SET session_replication_role = replica;
         INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
         VALUES ('${randomUUID()}', '${b.s.applicantId}', 'ART9_HEALTH_UPLOAD', true, 'it.synthetic.consent.copy', '${hex64()}', 'ru', '${doc}', '${group}')`,
      );
    return { doc, group };
  };
  const docState = (doc: string): string =>
    q(
      `SELECT validation_status || '|' || (quarantine_blob IS NULL) || (clean_blob IS NULL) || (preview_blob IS NULL) || (extracted_text IS NULL) || '|' || (sha256 IS NULL) || (out_sha256 IS NULL) || (preview_sha256 IS NULL) || '|' || report_json::text FROM vault.document WHERE id = '${doc}'`,
    );
  const ERASED = 'REJECTED|truetruetruetrue|truetruetrue|{"reason_codes": ["CONSENT_WITHDRAWN"]}';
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
  const itemOf = (appId: string, group: string): string =>
    q(
      `SELECT status || '|' || coalesce(linked_document_id::text, '-') FROM apps.checklist_item WHERE application_id = '${appId}' AND slot_group_id = '${group}'`,
    );
  const tickets = (doc: string): string =>
    q(
      `SELECT coalesce(string_agg(category || '|' || priority || '|' || (summary_struct->>'documentId'), ','), '') FROM ops.discrepancy_ticket WHERE dedupe_key = 'doc-erased:${doc}'`,
    );

  describe('one document', () => {
    it('withdraws: 200 with a timestamp and a count of 1, the document is REJECTED with every derived field and all three hashes erased, the objects are queued, the withdrawal row copies the grant, the ledger holds the document, the slot is open again', async () => {
      const b = await buyer('w-ok');
      const { doc, group } = await document(b);
      const res = await withdraw(b.s, doc);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(typeof res.body['withdrawn_at']).toBe('string');
      expect(res.body['withdrawn_count']).toBe(1);
      expect(docState(doc)).toBe(ERASED);
      expect(queued(doc)).toBe(`clean-vault:doc/${doc}/c,clean-vault:doc/${doc}/p,quarantine:doc/${doc}/q`);
      expect(consentRows(doc)).toBe('true|ru,false|ru');
      expect(ledger('ART9_DOCUMENT', doc)).toBe(1);
      expect(itemOf(b.app.id, group)).toBe('MISSING|-');
      // a second call is the same answer and writes nothing more
      const again = await withdraw(b.s, doc);
      expect([again.status, again.body['withdrawn_at'], again.body['withdrawn_count']]).toEqual([
        200,
        res.body['withdrawn_at'],
        1,
      ]);
      expect(consentRows(doc)).toBe('true|ru,false|ru');
      expect(ledger('ART9_DOCUMENT', doc)).toBe(1);
    });

    it('[M-4] the CDR hash rows of the erased document go with it, while a CDR row another document still holds stays (CONTROL)', async () => {
      const b = await buyer('w-cdr');
      const a = await document(b);
      const outA = q(`SELECT out_sha256 FROM vault.document WHERE id = '${a.doc}'`);
      const prevA = q(`SELECT preview_sha256 FROM vault.document WHERE id = '${a.doc}'`);
      const other = await document(b, { code: 'VACCINATION_RECORD' });
      const outOther = q(`SELECT out_sha256 FROM vault.document WHERE id = '${other.doc}'`);
      q(
        `INSERT INTO vault.cdr_output (out_sha256, input_sha256) VALUES ('${outA}', '${hex64()}'), ('${outOther}', '${hex64()}');
         INSERT INTO vault.cdr_preview (preview_sha256, input_sha256) VALUES ('${prevA}', '${hex64()}')`,
      );
      expect((await withdraw(b.s, a.doc)).status).toBe(200);
      expect(q(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${outA}'`)).toBe('0');
      expect(q(`SELECT count(*) FROM vault.cdr_preview WHERE preview_sha256 = '${prevA}'`)).toBe('0');
      expect(q(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${outOther}'`)).toBe('1');
      // the SAME hash held by a second document that is not erased: its CDR row stays
      const b2 = await buyer('w-cdr2');
      const x = await document(b2);
      const y = await document(b2, { code: 'VACCINATION_RECORD' });
      const shared = hex64();
      q(`UPDATE vault.document SET out_sha256 = '${shared}' WHERE id IN ('${x.doc}', '${y.doc}')`);
      q(`INSERT INTO vault.cdr_output (out_sha256, input_sha256) VALUES ('${shared}', '${hex64()}')`);
      expect((await withdraw(b2.s, x.doc)).status).toBe(200);
      expect(q(`SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${shared}'`)).toBe('1');
    });

    it("another applicant's document, an unknown document and a missing token are 404, 404 and 401; nothing changes; an extra field is refused", async () => {
      const mine = await buyer('w-own');
      const stranger = await buyer('w-stranger');
      const theirs = await document(stranger);
      const own = await document(mine);
      const foreign = await withdraw(mine.s, theirs.doc);
      expect([foreign.status, foreign.body['code']]).toEqual([404, 'NOT_FOUND']);
      expect((await withdraw(mine.s, randomUUID())).status).toBe(404);
      expect((await call(h, 'POST', path, { body: { document_id: own.doc } })).status).toBe(401);
      expect(docState(theirs.doc).startsWith('VALIDATED|')).toBe(true);
      expect(ledger('ART9_DOCUMENT', theirs.doc)).toBe(0);
      const extra = await call(h, 'POST', path, {
        token: mine.s.accessToken,
        body: { document_id: own.doc, applicant_id: stranger.s.applicantId },
      });
      expect(extra.status).toBe(400);
      expect(docState(own.doc).startsWith('VALIDATED|')).toBe(true);
    });

    it('a document without any consent record is a 404 to the single withdrawal: nothing is erased by a request that has no consent to withdraw', async () => {
      const b = await buyer('w-noconsent');
      const { doc } = await document(b, { consent: false });
      expect((await withdraw(b.s, doc)).status).toBe(404);
      expect(docState(doc).startsWith('VALIDATED|')).toBe(true);
    });

    it('withdrawal revokes a live break-glass grant on the document', async () => {
      const b = await buyer('w-grants');
      const { doc } = await document(b);
      q(
        `SET session_replication_role = replica;
         INSERT INTO ops.break_glass_grant (id, admin_user_id, target_kind, applicant_id, document_id, reason, step_up_challenge_sha256, expires_at)
         VALUES ('${randomUUID()}', '${randomUUID()}', 'DOCUMENT', '${b.s.applicantId}', '${doc}', 'a synthetic reason of enough length', '${hex64()}', now() + interval '300 seconds')`,
      );
      expect((await withdraw(b.s, doc)).status).toBe(200);
      expect(
        q(
          `SELECT count(*) FROM ops.break_glass_grant WHERE target_kind = 'DOCUMENT' AND document_id = '${doc}' AND revoked_at IS NULL AND expires_at > now()`,
        ),
      ).toBe('0');
    });
  });

  describe('[M-4] an application that was already SUBMITTED', () => {
    it('keeps its status, its item is MISSING and unlinked, and ONE P2 SUBMITTED_DOCUMENT_ERASED ticket tells the back office; an unsubmitted application raises none (CONTROL)', async () => {
      const b = await buyer('w-submitted');
      const { doc, group } = await document(b);
      q(`UPDATE apps.application SET status = 'SUBMITTED', submitted_at = now() WHERE id = '${b.app.id}'`);
      expect((await withdraw(b.s, doc)).status).toBe(200);
      expect(q(`SELECT status FROM apps.application WHERE id = '${b.app.id}'`)).toBe('SUBMITTED');
      expect(itemOf(b.app.id, group)).toBe('MISSING|-');
      expect(tickets(doc)).toBe(`SUBMITTED_DOCUMENT_ERASED|P2|${doc}`);
      expect(
        q(`SELECT summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = 'doc-erased:${doc}'`),
      ).toBe(
        JSON.stringify({ documentId: doc, applicationIds: [b.app.id] })
          .replace(/":/g, '": ')
          .replace(/,"/g, ', "'),
      );
      // the repeat adds no ticket
      expect((await withdraw(b.s, doc)).status).toBe(200);
      expect(q(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'doc-erased:${doc}'`)).toBe(
        '1',
      );
      // CONTROL: a COLLECTING_DOCS application reopens the item and raises nothing
      const open = await buyer('w-open');
      const d2 = await document(open);
      expect((await withdraw(open.s, d2.doc)).status).toBe(200);
      expect(tickets(d2.doc)).toBe('');
    });
  });

  describe('every health document of the student (no document_id)', () => {
    it('withdraws the two health documents and leaves the ordinary one: count 2, two ledger rows, one consent withdrawal each, the ordinary document and its item untouched; a repeat answers the same', async () => {
      const b = await buyer('w-all');
      const m = await document(b);
      const vacc = await document(b, { code: 'VACCINATION_RECORD' });
      const plain = await document(b, { code: 'TRANSCRIPT_OF_RECORDS', consent: false });
      const res = await withdraw(b.s);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body['withdrawn_count']).toBe(2);
      expect(typeof res.body['withdrawn_at']).toBe('string');
      for (const d of [m, vacc]) {
        expect(docState(d.doc)).toBe(ERASED);
        expect(ledger('ART9_DOCUMENT', d.doc)).toBe(1);
        expect(itemOf(b.app.id, d.group)).toBe('MISSING|-');
        expect(consentRows(d.doc)).toBe('true|ru,false|ru');
      }
      expect(docState(plain.doc).startsWith('VALIDATED|')).toBe(true);
      expect(ledger('ART9_DOCUMENT', plain.doc)).toBe(0);
      expect(itemOf(b.app.id, plain.group)).toBe(`VALIDATED|${plain.doc}`);
      // ids ascending: the withdrawal rows were inserted in document id order
      const order = q(
        `SELECT string_agg(document_id::text, ',' ORDER BY ctid) FROM identity.consent_record WHERE applicant_id = '${b.s.applicantId}' AND NOT granted`,
      );
      expect(order).toBe([m.doc, vacc.doc].sort().join(','));
      const again = await withdraw(b.s);
      expect([again.status, again.body['withdrawn_at'], again.body['withdrawn_count']]).toEqual([
        200,
        res.body['withdrawn_at'],
        2,
      ]);
      expect(
        q(
          `SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${b.s.applicantId}' AND NOT granted`,
        ),
      ).toBe('2');
    });

    it("a student with no health document gets 200 {withdrawn_at: null, withdrawn_count: 0} and nothing is written; another student's health documents are never touched", async () => {
      const none = await buyer('w-none');
      await document(none, { code: 'TRANSCRIPT_OF_RECORDS', consent: false });
      const other = await buyer('w-none-other');
      const theirs = await document(other);
      const res = await withdraw(none.s);
      expect([res.status, res.body]).toEqual([200, { withdrawn_at: null, withdrawn_count: 0 }]);
      expect(
        q(
          `SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${none.s.applicantId}' AND NOT granted`,
        ),
      ).toBe('0');
      expect(docState(theirs.doc).startsWith('VALIDATED|')).toBe(true);
    });

    it('all or nothing: a failure on the SECOND document rolls the first back completely (document, consent row, ledger, item); with distinct ids both go (CONTROL)', async () => {
      const b = await buyer('w-atomic');
      const first = await document(b);
      const second = await document(b, { code: 'VACCINATION_RECORD' });
      const store = new KyselyArt9WithdrawalStore(db(), new TicketIncidentSink(db(), testIds()));
      const reused = randomUUID();
      await expect(
        store.withdraw({ applicantId: b.s.applicantId, documentId: undefined, newConsentId: () => reused }),
      ).rejects.toMatchObject({ code: '23505' });
      for (const d of [first, second]) {
        expect(docState(d.doc).startsWith('VALIDATED|')).toBe(true);
        expect(consentRows(d.doc)).toBe('true|ru');
        expect(ledger('ART9_DOCUMENT', d.doc)).toBe(0);
        expect(itemOf(b.app.id, d.group)).toBe(`VALIDATED|${d.doc}`);
        expect(queued(d.doc)).toBe('');
      }
      const ok = await store.withdraw({
        applicantId: b.s.applicantId,
        documentId: undefined,
        newConsentId: () => randomUUID(),
      });
      expect(ok).toMatchObject({ kind: 'WITHDRAWN', count: 2 });
      for (const d of [first, second]) expect(docState(d.doc)).toBe(ERASED);
    });
  });

  describe('[H-1] a validation run that is still going when the student withdraws', () => {
    const facts = (documentId: string) => ({
      inputSha256: hex64(),
      outSha256: hex64(),
      previewSha256: hex64(),
      cleanKey: `doc/${documentId}/c`,
      previewKey: `doc/${documentId}/p`,
      outMime: 'application/pdf' as const,
      outSizeBytes: 900,
      padesPresent: false,
      pages: 2,
      framing: null,
      docClass: 'LETTER',
      classConfidence: 0.9,
      reused: false,
    });
    const validating = async (tag: string) => {
      const b = await buyer(tag);
      const group = await v.addSlot(b.s.applicantId, b.app.id, 'MEDICAL_CERTIFICATE', true, 'SUBMISSION');
      const doc = randomUUID();
      q(
        `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status)
         VALUES ('${doc}', '${b.s.applicantId}', '${group}', 'MEDICAL_CERTIFICATE', 'doc/${doc}/q', 10, 'application/pdf', '${hex64()}', 'PENDING')`,
      );
      q(
        `SET session_replication_role = replica;
         INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
         VALUES ('${randomUUID()}', '${b.s.applicantId}', 'ART9_HEALTH_UPLOAD', true, 'it.synthetic.consent.copy', '${hex64()}', 'en', '${doc}', '${group}')`,
      );
      const store = new KyselyValidationStore(db(), '2027-FALL', () => new Date());
      const work = await store.begin(doc);
      if (typeof work === 'string') throw new Error(`begin answered ${work}`);
      return { b, doc, group, store, work };
    };
    const exists = async (key: string): Promise<boolean> => (await cleanVault.get(key)) !== undefined;
    const drain = () => new BlobErasureDrainer(db(), h.runtime.adapters.vaultBlobs, () => undefined).drain();

    it('the late verdict does not revive the row: finish answers {applied: false, missing: true} and the row stays REJECTED with nothing written back (CONTROL: an unwithdrawn run applies)', async () => {
      const run = await validating('w-late');
      expect((await withdraw(run.b.s, run.doc)).status).toBe(200);
      const late = await run.store.finish({
        work: run.work,
        verdict: { status: 'VALIDATED', expiry: 'PARKED' },
        facts: facts(run.doc),
      });
      expect(late).toEqual({ applied: false, missing: true });
      expect(docState(run.doc)).toBe(ERASED);
      // CONTROL: the same run without a withdrawal applies and keeps its objects
      const live = await validating('w-live');
      expect(
        await live.store.finish({
          work: live.work,
          verdict: { status: 'VALIDATED', expiry: 'PARKED' },
          facts: facts(live.doc),
        }),
      ).toEqual({ applied: true, missing: false });
    });

    it('a row refused by a DIFFERENT path while it still names its objects is {applied: false, missing: false}: the objects are not deleted from under it (CONTROL of the missing flag)', async () => {
      const run = await validating('w-other');
      q(
        `UPDATE vault.document SET validation_status = 'NEEDS_HUMAN_GLANCE', clean_blob = 'doc/${run.doc}/c' WHERE id = '${run.doc}'`,
      );
      expect(
        await run.store.finish({
          work: run.work,
          verdict: { status: 'VALIDATED', expiry: 'PARKED' },
          facts: facts(run.doc),
        }),
      ).toEqual({ applied: false, missing: false });
    });

    it('a sandbox PUT BEFORE the drain is erased by the drain; a PUT AFTER the drain is erased by the cleanup that the missing flag triggers: no object survives either way', async () => {
      const early = await validating('w-put-before');
      await cleanVault.putIfAbsent(`doc/${early.doc}/c`, Buffer.from('synthetic'), 'application/pdf');
      await cleanVault.putIfAbsent(`doc/${early.doc}/p`, Buffer.from('synthetic'), 'image/png');
      expect((await withdraw(early.b.s, early.doc)).status).toBe(200);
      await drain();
      expect([await exists(`doc/${early.doc}/c`), await exists(`doc/${early.doc}/p`)]).toEqual([
        false,
        false,
      ]);

      const late = await validating('w-put-after');
      expect((await withdraw(late.b.s, late.doc)).status).toBe(200);
      await drain();
      // the sandbox, still running, writes its objects AFTER the drain emptied the queue
      await cleanVault.putIfAbsent(`doc/${late.doc}/c`, Buffer.from('synthetic'), 'application/pdf');
      await cleanVault.putIfAbsent(`doc/${late.doc}/p`, Buffer.from('synthetic'), 'image/png');
      expect(await exists(`doc/${late.doc}/c`)).toBe(true);
      const out = await late.store.finish({
        work: late.work,
        verdict: { status: 'VALIDATED', expiry: 'PARKED' },
        facts: facts(late.doc),
      });
      expect(out).toEqual({ applied: false, missing: true });
      // the workflow's `cleanup` step deletes exactly these keys when `missing` is set (t5-mc-wf04 proves the step); here the same deletes against the real store
      if (out.missing) {
        await eraser.deleteObject(`doc/${late.doc}/c`);
        await eraser.deleteObject(`doc/${late.doc}/p`);
      }
      expect([await exists(`doc/${late.doc}/c`), await exists(`doc/${late.doc}/p`)]).toEqual([false, false]);
    });
  });

  describe('[M-3] the pipeline link against a withdrawal in flight', () => {
    it('a link that starts while the withdrawal holds the locks waits, then finds the document REJECTED: no VALIDATED item points at the erased document', async () => {
      const b = await buyer('w-link');
      const { doc, group } = await document(b, { item: false });
      q(
        `UPDATE apps.checklist_item SET status = 'MISSING', linked_document_id = NULL WHERE application_id = '${b.app.id}' AND slot_group_id = '${group}'`,
      );
      const held = holdWithdrawal(db(), b.s.applicantId, doc);
      await held.ready;
      const store = new KyselyValidationStore(db(), '2027-FALL', () => new Date());
      let settled = false;
      const link = store.link(doc).then((r) => ((settled = true), r));
      try {
        await new Promise((r) => setTimeout(r, 400));
        expect(settled, "the link must wait for the applicant's application locks").toBe(false);
      } finally {
        held.release();
        await held.done;
      }
      expect((await link).readyApplicationIds).toEqual([]);
      expect(itemOf(b.app.id, group)).toBe('MISSING|-');
      expect(q(`SELECT status FROM apps.application WHERE id = '${b.app.id}'`)).toBe('COLLECTING_DOCS');
    });
  });
});
