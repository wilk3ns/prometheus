import { randomUUID } from 'node:crypto';
import { runTx } from '@prometheus/db';
import { sql } from 'kysely';
import { S3BlobEraserAdapter, S3BlobStoreAdapter } from '@prometheus/infra-adapters/local';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { replayRestoredErasures } from '../src/composition/restore-replay.js';
import { FieldDigester } from '../src/modules/compliance/index.js';
import { KyselyArt9WithdrawalStore } from '../src/modules/vault/infra/kysely-art9-withdrawal-store.js';
import { KyselyHandoverStore } from '../src/modules/vault/infra/kysely-handover-store.js';
import { BlobErasureDrainer } from '../src/modules/vault/infra/blob-erasure-drainer.js';
import { KyselyValidationStore } from '../src/modules/vault/infra/kysely-validation-store.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { testIds } from './support/ids.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { hex64 } from './support/money-fixtures.js';
import { restoreWindows } from './support/restore-window-it.js';
import { art9Consent, vaultIt } from './support/vault-it.js';
import { appendHealthUploadConsentIn } from '../src/modules/identity/index.js';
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

    it('[N-2] a document of a NON-health code without a consent record is a 404 to the single withdrawal and nothing is erased (CONTROL of the health case below)', async () => {
      const b = await buyer('w-noconsent');
      const { doc } = await document(b, { code: 'TRANSCRIPT_OF_RECORDS', consent: false });
      expect((await withdraw(b.s, doc)).status).toBe(404);
      expect(docState(doc).startsWith('VALIDATED|')).toBe(true);
      expect(ledger('ART9_DOCUMENT', doc)).toBe(0);
    });

    it('[N-2] a document of a HEALTH code filed WITHOUT a consent record is erased by the single withdrawal: ledger row, objects queued, NO consent row written, a replay answers the same instant', async () => {
      const b = await buyer('w-health-norecord');
      const { doc, group } = await document(b, { consent: false });
      const res = await withdraw(b.s, doc);
      expect([res.status, res.body['withdrawn_count']], JSON.stringify(res.body)).toEqual([200, 1]);
      expect(docState(doc)).toBe(ERASED);
      expect(ledger('ART9_DOCUMENT', doc)).toBe(1);
      expect(consentRows(doc)).toBe('');
      expect(queued(doc)).toBe(`clean-vault:doc/${doc}/c,clean-vault:doc/${doc}/p,quarantine:doc/${doc}/q`);
      expect(itemOf(b.app.id, group)).toBe('MISSING|-');
      const again = await withdraw(b.s, doc);
      expect([again.status, again.body['withdrawn_at']]).toEqual([200, res.body['withdrawn_at']]);
      expect(consentRows(doc)).toBe('');
      expect(ledger('ART9_DOCUMENT', doc)).toBe(1);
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

  describe('[R2 H-2] the restore replay (the entry `selfhost:restore` runs in the core image)', () => {
    const AT = '2026-12-20 10:00:00.123456+00';
    const windows = restoreWindows(adminSql);
    afterEach(() => windows.closeAll());
    const replay = async (request: { accounts: string[]; documents: string[] }) => {
      const digester = new FieldDigester(await h.runtime.adapters.secrets.getSecret('compliance_digest_key'));
      const emitted: Record<string, unknown>[] = [];
      windows.open('2026-12-19T00:00:00Z');
      const verified = await replayRestoredErasures(
        { db: db(), ids: testIds(), digester, emit: (line) => emitted.push(line) },
        {
          ledger: [
            ...request.accounts.map((id) => ({ kind: 'ACCOUNT' as const, subjectId: id, erasedAt: AT })),
            ...request.documents.map((id) => ({
              kind: 'ART9_DOCUMENT' as const,
              subjectId: id,
              erasedAt: AT,
            })),
          ],
          pending: [],
        },
        true,
      );
      return { verified, emitted };
    };
    const instantOf = (id: string): string =>
      q(
        `SELECT to_char(erased_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' FROM compliance.erasure_ledger WHERE subject_id = '${id}'`,
      );

    it('a withdrawn document of a SUBMITTED application: the item reopens, the P2 ticket is raised, its three files are queued (CONTROL: before the replay none of it)', async () => {
      const b = await buyer('r-withdrawn');
      const { doc, group } = await document(b);
      q(`UPDATE apps.application SET status = 'SUBMITTED', submitted_at = now() WHERE id = '${b.app.id}'`);
      expect([itemOf(b.app.id, group), tickets(doc), queued(doc)]).toEqual([`VALIDATED|${doc}`, '', '']);
      const out = await replay({ accounts: [], documents: [doc] });
      expect(out.verified).toBe(true);
      expect(docState(doc)).toBe(ERASED);
      expect(instantOf(doc)).toBe(AT);
      expect(itemOf(b.app.id, group)).toBe('MISSING|-');
      expect(tickets(doc)).toBe(`SUBMITTED_DOCUMENT_ERASED|P2|${doc}`);
      expect(queued(doc)).toBe(`clean-vault:doc/${doc}/c,clean-vault:doc/${doc}/p,quarantine:doc/${doc}/q`);
    });

    it('an erased account: the applicant goes and ALL three keys of each document are queued, also the ones the restored row did not name', async () => {
      const b = await buyer('r-account');
      const { doc } = await document(b);
      // as a backup taken during a sandbox write restores it: the row names one object only
      q(`UPDATE vault.document SET quarantine_blob = NULL, preview_blob = NULL WHERE id = '${doc}'`);
      q(`DELETE FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/${doc}/%'`);
      const out = await replay({ accounts: [b.s.applicantId], documents: [] });
      expect(out.verified).toBe(true);
      expect(q(`SELECT count(*) FROM identity.applicant WHERE id = '${b.s.applicantId}'`)).toBe('0');
      expect(queued(doc)).toBe(`clean-vault:doc/${doc}/c,clean-vault:doc/${doc}/p,quarantine:doc/${doc}/q`);
      expect(instantOf(b.s.applicantId)).toBe(AT);
    });

    it('a document the database refuses to withdraw ends the replay with an error, the window still open', async () => {
      const b = await buyer('r-refused');
      // no health code and no consent record: the withdrawal finds nothing it may erase
      const { doc } = await document(b, { code: 'TRANSCRIPT_OF_RECORDS', consent: false });
      await expect(replay({ accounts: [], documents: [doc] })).rejects.toThrow(/refused/);
      expect(windows.rows()).toBe('false|false');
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

    it('[N-2] withdraw-all takes the health document WITHOUT a consent record too (no consent row for it), the one WITH a record, and leaves the non-health one; a replay answers the same', async () => {
      const b = await buyer('w-all-norecord');
      const bare = await document(b, { consent: false });
      const withRecord = await document(b, { code: 'VACCINATION_RECORD' });
      const plain = await document(b, { code: 'TRANSCRIPT_OF_RECORDS', consent: false });
      const res = await withdraw(b.s);
      expect([res.status, res.body['withdrawn_count']], JSON.stringify(res.body)).toEqual([200, 2]);
      for (const d of [bare, withRecord]) {
        expect(docState(d.doc)).toBe(ERASED);
        expect(ledger('ART9_DOCUMENT', d.doc)).toBe(1);
      }
      expect(consentRows(bare.doc)).toBe('');
      expect(consentRows(withRecord.doc)).toBe('true|ru,false|ru');
      expect(docState(plain.doc).startsWith('VALIDATED|')).toBe(true);
      expect(ledger('ART9_DOCUMENT', plain.doc)).toBe(0);
      const again = await withdraw(b.s);
      expect([again.body['withdrawn_at'], again.body['withdrawn_count']]).toEqual([
        res.body['withdrawn_at'],
        2,
      ]);
      expect(consentRows(bare.doc)).toBe('');
    });

    it('[N-2] a handover export planned BEFORE the withdrawal of a health document without a consent record is refused at insert (DOCUMENT_WITHDRAWN): no archive holds the erased document', async () => {
      const b = await buyer('w-export-norecord');
      const { doc } = await document(b, { consent: false });
      const store = new KyselyHandoverStore(db(), testIds());
      const plan = await store.plan(b.s.applicantId, new Date(Date.now() + 86_400_000));
      expect(plan.documents.map((d) => d.id)).toEqual([doc]);
      expect((await withdraw(b.s, doc)).status).toBe(200);
      const row = {
        id: randomUUID(),
        applicantId: b.s.applicantId,
        exportBlob: `exports/${randomUUID()}`,
        sizeBytes: 10,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 86_400_000),
      };
      expect(await store.insertExport(row, [doc])).toBe('DOCUMENT_WITHDRAWN');
      expect(q(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${b.s.applicantId}'`)).toBe(
        '0',
      );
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

  describe('[H-1] a validation run that is still going when the student withdraws', () => {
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

  describe('[late CDR] the hash rows of a run that records them after, or before, the withdrawal', () => {
    const cdrRows = (out: string, prev: string): string =>
      q(
        `SELECT (SELECT count(*) FROM vault.cdr_output WHERE out_sha256 = '${out}') || '|' || (SELECT count(*) FROM vault.cdr_preview WHERE preview_sha256 = '${prev}')`,
      );
    const run = async (tag: string) => {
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
      return { b, doc, store, work, out: hex64(), prev: hex64(), input: hex64() };
    };
    type Run = Awaited<ReturnType<typeof run>>;
    const record = (r: Run) =>
      r.store.recordCdr({ documentId: r.doc, inputSha256: r.input, outSha256: r.out, previewSha256: r.prev });
    const failureFacts = (r: Run) => ({
      inputSha256: r.input,
      outSha256: null,
      previewSha256: null,
      cleanKey: null,
      previewKey: null,
      outMime: null,
      outSizeBytes: null,
      padesPresent: false,
      pages: null,
      framing: null,
      docClass: null,
      classConfidence: null,
      reused: false,
    });

    it('T1: recorded AFTER the withdrawal: GONE and not one row in either CDR table (CONTROL: the VALIDATING condition removed)', async () => {
      const r = await run('lc-after');
      expect((await withdraw(r.b.s, r.doc)).status).toBe(200);
      expect(await record(r)).toBe('GONE');
      expect(cdrRows(r.out, r.prev)).toBe('0|0');
    });

    it('T2: recorded BEFORE the withdrawal: the withdrawal erases the rows, the late settle loses ({applied: false, missing: true}) and the hashes stay NULL (CONTROL: the hash written by finish only)', async () => {
      const r = await run('lc-before');
      expect(await record(r)).toBe('RECORDED');
      expect(cdrRows(r.out, r.prev)).toBe('1|1');
      expect(
        q(
          `SELECT out_sha256 = '${r.out}' AND preview_sha256 = '${r.prev}' FROM vault.document WHERE id = '${r.doc}'`,
        ),
      ).toBe('t');
      expect((await withdraw(r.b.s, r.doc)).status).toBe(200);
      expect(cdrRows(r.out, r.prev)).toBe('0|0');
      const late = await r.store.finish({
        work: r.work,
        verdict: { status: 'VALIDATED', expiry: 'NONE' },
        facts: { ...facts(r.doc), inputSha256: r.input, outSha256: r.out, previewSha256: r.prev },
      });
      expect(late).toEqual({ applied: false, missing: true });
      expect(docState(r.doc)).toBe(ERASED);
      expect(cdrRows(r.out, r.prev)).toBe('0|0');
    });

    it('T3: a FAILURE verdict (no hashes in its facts) keeps the hashes recordCdr wrote, so a later withdrawal still erases the CDR rows (CONTROL: the unconditional NULL write)', async () => {
      const r = await run('lc-failure');
      expect(await record(r)).toBe('RECORDED');
      expect(
        await r.store.finish({
          work: r.work,
          verdict: { status: 'REJECTED', reasons: ['PROCESSING_FAILED'] },
          facts: failureFacts(r),
        }),
      ).toEqual({ applied: true, missing: false });
      expect(
        q(
          `SELECT out_sha256 = '${r.out}' AND preview_sha256 = '${r.prev}' FROM vault.document WHERE id = '${r.doc}'`,
        ),
      ).toBe('t');
      expect((await withdraw(r.b.s, r.doc)).status).toBe(200);
      expect(cdrRows(r.out, r.prev)).toBe('0|0');
    });

    it('T4: two VALIDATING documents that recorded the SAME hashes: withdrawing one leaves the rows, withdrawing the other removes them (CONTROL: the NOT EXISTS removed)', async () => {
      const first = await run('lc-two-a');
      const second = await run('lc-two-b');
      const shared = { ...second, out: first.out, prev: first.prev, input: first.input };
      expect(await record(first)).toBe('RECORDED');
      expect(await record(shared)).toBe('RECORDED');
      expect((await withdraw(first.b.s, first.doc)).status).toBe(200);
      expect(cdrRows(first.out, first.prev)).toBe('1|1');
      expect((await withdraw(second.b.s, second.doc)).status).toBe(200);
      expect(cdrRows(first.out, first.prev)).toBe('0|0');
    });

    it('document view: out_sha256 is null while the document is VALIDATING (a hash recordCdr wrote is not shown), and shown once decided (CONTROL: the condition removed)', async () => {
      const r = await run('lc-view');
      expect(await record(r)).toBe('RECORDED');
      const view = async () =>
        (await call(h, 'GET', `/api/v1/documents/${r.doc}`, { token: r.b.s.accessToken })).body;
      expect((await view())['validation_status']).toBe('VALIDATING');
      expect((await view())['out_sha256']).toBeNull();
      await r.store.finish({
        work: r.work,
        verdict: { status: 'VALIDATED', expiry: 'NONE' },
        facts: { ...facts(r.doc), inputSha256: r.input, outSha256: r.out, previewSha256: r.prev },
      });
      expect((await view())['out_sha256']).toBe(r.out);
    });
  });

  describe('[N-5] an upload with its consent racing the withdrawal of every health document', () => {
    /**
     * The upload is ONE transaction (document row + its consent record, `createUpload`) and takes no application lock; the withdrawal reads the set of health documents in ONE statement after its locks.
     * So exactly two orderings exist (READ COMMITTED, no phantom between the read and the erasure of the same set):
     *  1. the upload COMMITS BEFORE the read: the document is in the set and is erased (document REJECTED CONSENT_WITHDRAWN, ledger row, consent granted then withdrawn);
     *  2. the upload commits AFTER the read (or is still open at it): the document is NOT in the set and stays a normal PENDING upload with its granted consent and no ledger row; it is an upload made after the withdrawal.
     * Impossible: an erased document without ledger, a granted newest consent on an erased document, a document without its consent record (one transaction, and a CHECK ties the record to the document).
     */
    const uploadInTx = (applicantId: string, slotGroupId: string, hold: Promise<void>) => {
      const doc = randomUUID();
      let inserted: () => void = () => undefined;
      const wrote = new Promise<void>((r) => (inserted = r));
      const done = runTx(db(), 'DEFAULT', async (trx) => {
        await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime)
                  VALUES (${doc}::uuid, ${applicantId}::uuid, ${slotGroupId}::uuid, 'MEDICAL_CERTIFICATE', ${`doc/${doc}/q`}, 10, 'application/pdf')`.execute(
          trx,
        );
        await appendHealthUploadConsentIn(trx, () => randomUUID(), {
          applicantId,
          documentId: doc,
          slotGroupId,
          copyKey: art9Consent().copy_key,
          copySha256: art9Consent().copy_sha256,
          locale: 'en',
        });
        inserted();
        await hold;
      });
      return { doc, wrote, done };
    };
    const outcome = (doc: string): string =>
      `${q(`SELECT validation_status FROM vault.document WHERE id = '${doc}'`)}|${consentRows(doc).replace(/\|en/g, '')}|ledger ${ledger('ART9_DOCUMENT', doc)}`;

    it('ordering 1: committed before the withdrawal reads: it is erased with the others; ordering 2: still OPEN when it reads: the withdrawal does not wait for it and the upload survives untouched', async () => {
      const b = await buyer('n5-held');
      const first = await document(b);
      const group = await v.addSlot(b.s.applicantId, b.app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      // ordering 2 first: the upload's transaction is open (inserted, not committed) while the withdrawal runs
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      const open = uploadInTx(b.s.applicantId, group, gate);
      let res: Awaited<ReturnType<typeof withdraw>>;
      try {
        await open.wrote;
        res = await withdraw(b.s);
      } finally {
        release();
        await open.done;
      }
      expect([res.status, res.body['withdrawn_count']], JSON.stringify(res.body)).toEqual([200, 1]);
      expect(docState(first.doc)).toBe(ERASED);
      expect(outcome(open.doc)).toBe('PENDING|true|ledger 0');
      // ordering 1: the same shape, but the upload commits first
      const done = uploadInTx(b.s.applicantId, group, Promise.resolve());
      await done.done;
      const second = await withdraw(b.s);
      expect([second.status, second.body['withdrawn_count']], JSON.stringify(second.body)).toEqual([200, 3]); // the replayed one counts again
      expect(outcome(done.doc)).toBe('REJECTED|true,false|ledger 1');
      expect(outcome(open.doc)).toBe('REJECTED|true,false|ledger 1');
    });

    it('free-running: six uploads (the real route) each racing a withdraw-all end in exactly one of the two states, never in a third', async () => {
      const b = await buyer('n5-free');
      const group = await v.addSlot(b.s.applicantId, b.app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      const seen = new Set<string>();
      for (let i = 0; i < 6; i += 1) {
        const [up] = await Promise.all([
          v.api(b.s, 'POST', '/documents/upload-url', {
            slot_group_id: group,
            size_bytes: 10,
            mime: 'application/pdf',
            art9_consent: art9Consent(),
          }),
          withdraw(b.s),
        ]);
        expect(up.status, JSON.stringify(up.body)).toBe(201);
        const state = outcome(String(up.body['document_id']));
        expect(['PENDING|true|ledger 0', 'REJECTED|true,false|ledger 1'], state).toContain(state);
        seen.add(state);
        // the next round starts from a clean slate: whatever survived is withdrawn by a final call
        await withdraw(b.s);
      }
      expect(
        q(
          `SELECT count(*) FROM vault.document d WHERE d.applicant_id = '${b.s.applicantId}' AND d.validation_status <> 'REJECTED'`,
        ),
      ).toBe('0');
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
