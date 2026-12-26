import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KyselyHandoverStore } from '../src/modules/vault/infra/kysely-handover-store.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { call, openHarness, type Harness } from './support/core-it.js';
import { testIds } from './support/ids.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { hex64 } from './support/money-fixtures.js';
import { vaultIt } from './support/vault-it.js';
import { holdWithdrawal } from './support/art9-withdrawal-hold.js';

/**
 * [ENG-T8 P8a, H-4, F-6][guardrails: GDPR Art. 9(3) and Art. 17: a withdrawn health document is never exported and erasure is evidenced without keeping the person]
 * the Clean Handover export after a withdrawal, and `compliance.erasure_ledger` (written by the two erasure definers, append-only, no grantee) over the REAL database.
 */
describe('[ENG-T8 P8a] Art. 9 withdrawal vs the handover export, and the erasure ledger', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let v: ReturnType<typeof vaultIt>;
  let startedAt = '';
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

  const buyer = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await h.runtime.db
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    return { s, app };
  };
  /** A VALIDATED document of `code` with a clean object name; `consent` records the Art. 9 consent of a health upload. */
  const doc = async (s: { applicantId: string }, appId: string, code: string, consent: boolean) => {
    const group = await v.addSlot(s.applicantId, appId, code, false, 'SUBMISSION');
    const id = randomUUID();
    q(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, clean_blob, size_bytes, mime, validation_status)
       VALUES ('${id}', '${s.applicantId}', '${group}', '${code}', 'doc/${id}/c', 10, 'application/pdf', 'VALIDATED')`,
    );
    if (consent)
      q(
        `SET session_replication_role = replica;
         INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
         VALUES ('${randomUUID()}', '${s.applicantId}', 'ART9_HEALTH_UPLOAD', true, 'it.synthetic.consent.copy', '${hex64()}', 'en', '${id}', '${group}')`,
      );
    return id;
  };
  const withdraw = (token: string, documentId: string) =>
    call(h, 'POST', '/api/v1/me/consents/art9-health/withdraw', { token, body: { document_id: documentId } });
  const ledger = (kind: string, id: string): number =>
    Number(
      q(`SELECT count(*) FROM compliance.erasure_ledger WHERE kind = '${kind}' AND subject_id = '${id}'`),
    );

  describe('the export', () => {
    it('an export built before the withdrawal is deleted with its object queued; the plan afterwards leaves the withdrawn document out and keeps the other (CONTROL)', async () => {
      const { s, app } = await buyer('x-plan');
      const medical = await doc(s, app.id, 'MEDICAL_CERTIFICATE', true);
      const transcript = await doc(s, app.id, 'TRANSCRIPT_OF_RECORDS', false);
      const store = new KyselyHandoverStore(h.runtime.db, testIds());
      const before = await store.plan(s.applicantId, new Date(0));
      expect(before.documents.map((d) => d.id).sort()).toEqual([medical, transcript].sort());
      const exportId = randomUUID();
      q(
        `INSERT INTO vault.handover_export (id, applicant_id, export_blob, size_bytes, expires_at)
         VALUES ('${exportId}', '${s.applicantId}', 'export/${exportId}/clean-handover.zip', 10, now() + interval '1 hour')`,
      );
      expect((await withdraw(s.accessToken, medical)).status).toBe(200);
      expect(q(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '0',
      );
      expect(
        q(
          `SELECT count(*) FROM vault.blob_erasure_queue WHERE bucket = 'exports' AND object_key = 'export/${exportId}/clean-handover.zip'`,
        ),
      ).toBe('1');
      const after = await store.plan(s.applicantId, new Date(0));
      expect(after.documents.map((d) => d.id)).toEqual([transcript]);
    });

    it('an export recorded after a withdrawal committed (the plan was read before) is refused DOCUMENT_WITHDRAWN and writes no row; the same insert for a live document is INSERTED (CONTROL)', async () => {
      const { s, app } = await buyer('x-insert');
      const medical = await doc(s, app.id, 'MEDICAL_CERTIFICATE', true);
      const transcript = await doc(s, app.id, 'TRANSCRIPT_OF_RECORDS', false);
      const store = new KyselyHandoverStore(h.runtime.db, testIds());
      const row = () => {
        const id = randomUUID();
        return {
          id,
          applicantId: s.applicantId,
          exportBlob: `export/${id}/clean-handover.zip`,
          sizeBytes: 10,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 3_600_000),
        };
      };
      expect(await store.insertExport(row(), [transcript])).toBe('INSERTED');
      expect((await withdraw(s.accessToken, medical)).status).toBe(200);
      const refused = row();
      expect(await store.insertExport(refused, [transcript, medical])).toBe('DOCUMENT_WITHDRAWN');
      expect(q(`SELECT count(*) FROM vault.handover_export WHERE id = '${refused.id}'`)).toBe('0');
    });
  });

  describe('[M-2] an export recorded while a withdrawal is in flight', () => {
    it('waits for the withdrawal and is refused DOCUMENT_WITHDRAWN: no export row survives that holds the erased document', async () => {
      const { s, app } = await buyer('x-race');
      const medical = await doc(s, app.id, 'MEDICAL_CERTIFICATE', true);
      const transcript = await doc(s, app.id, 'TRANSCRIPT_OF_RECORDS', false);
      const store = new KyselyHandoverStore(h.runtime.db, testIds());
      const held = holdWithdrawal(h.runtime.db, s.applicantId, medical);
      await held.ready;
      const id = randomUUID();
      let settled = false;
      const insert = store
        .insertExport(
          {
            id,
            applicantId: s.applicantId,
            exportBlob: `export/${id}/clean-handover.zip`,
            sizeBytes: 10,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3_600_000),
          },
          [medical, transcript],
        )
        .then((r) => ((settled = true), r));
      try {
        await new Promise((r) => setTimeout(r, 400));
        expect(settled, 'the insert must wait on the document the withdrawal holds').toBe(false);
      } finally {
        held.release();
        await held.done;
      }
      expect(await insert).toBe('DOCUMENT_WITHDRAWN');
      expect(q(`SELECT count(*) FROM vault.handover_export WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '0',
      );
    });
  });

  describe('compliance.erasure_ledger', () => {
    it('account deletion writes ACCOUNT once, only when an applicant row was deleted (a nonexistent id writes nothing), and a second call keeps the first erased_at', async () => {
      const { s } = await buyer('x-account');
      const ghost = randomUUID();
      await sql`SELECT identity.delete_account_cascade(${ghost}::uuid)`.execute(h.runtime.db);
      expect(ledger('ACCOUNT', ghost)).toBe(0);
      await sql`SELECT identity.delete_account_cascade(${s.applicantId}::uuid)`.execute(h.runtime.db);
      expect(ledger('ACCOUNT', s.applicantId)).toBe(1);
      const first = q(
        `SELECT erased_at::text FROM compliance.erasure_ledger WHERE kind = 'ACCOUNT' AND subject_id = '${s.applicantId}'`,
      );
      await sql`SELECT identity.delete_account_cascade(${s.applicantId}::uuid)`.execute(h.runtime.db);
      expect(ledger('ACCOUNT', s.applicantId)).toBe(1);
      expect(
        q(
          `SELECT erased_at::text FROM compliance.erasure_ledger WHERE kind = 'ACCOUNT' AND subject_id = '${s.applicantId}'`,
        ),
      ).toBe(first);
    });

    it('nobody but the owner and the superuser can read or write it: app_core, ops_api, ops_api_server, wiki_writer have no privilege; the table is append-only for every session that has not set the purge setting', () => {
      for (const role of ['app_core', 'ops_api', 'ops_api_server', 'wiki_writer', 'telemetry_writer'])
        for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
          expect([
            role,
            priv,
            q(`SELECT has_table_privilege('${role}', 'compliance.erasure_ledger', '${priv}')::text`),
          ]).toEqual([role, priv, 'false']);
      const id = randomUUID();
      q(`INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ART9_DOCUMENT', '${id}')`);
      expect(() =>
        q(`UPDATE compliance.erasure_ledger SET erased_at = now() WHERE subject_id = '${id}'`),
      ).toThrow(/ERASURE_LEDGER_APPEND_ONLY/);
      expect(() => q(`DELETE FROM compliance.erasure_ledger WHERE subject_id = '${id}'`)).toThrow(
        /ERASURE_LEDGER_APPEND_ONLY/,
      );
      expect(() => q(`TRUNCATE compliance.erasure_ledger`)).toThrow(/ERASURE_LEDGER_APPEND_ONLY/);
      expect(() =>
        q(`INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('OTHER', '${randomUUID()}')`),
      ).toThrow(/erasure_ledger_kind_check|violates check/);
      // ON CONFLICT DO NOTHING keeps the first row
      q(
        `INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ART9_DOCUMENT', '${id}') ON CONFLICT DO NOTHING`,
      );
      expect(ledger('ART9_DOCUMENT', id)).toBe(1);
    });

    it('the purge definer removes only rows older than retention + 5 days, is granted to no application role, and the app cannot call it', () => {
      const old = randomUUID();
      const fresh = randomUUID();
      q(
        `INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('ACCOUNT', '${old}', now() - interval '40 days'), ('ACCOUNT', '${fresh}', now() - interval '10 days')`,
      );
      for (const role of ['app_core', 'ops_api', 'ops_api_server', 'wiki_writer', 'telemetry_writer'])
        expect(
          q(
            `SELECT has_function_privilege('${role}', 'compliance.purge_erasure_ledger(integer)', 'EXECUTE')::text`,
          ),
        ).toBe('false');
      expect(Number(q(`SELECT compliance.purge_erasure_ledger(30)`))).toBeGreaterThanOrEqual(1);
      expect(ledger('ACCOUNT', old)).toBe(0);
      expect(ledger('ACCOUNT', fresh)).toBe(1);
    });

    it('[M-5] the purge boundary is retention + 5 days exactly, and an invalid retention (0, negative, NULL, over 3650) is refused 22023 before any row is touched', () => {
      const justOver = randomUUID();
      const justUnder = randomUUID();
      q(
        `INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('ACCOUNT', '${justOver}', now() - interval '35 days 1 minute'), ('ACCOUNT', '${justUnder}', now() - interval '34 days 23 hours')`,
      );
      expect(Number(q('SELECT compliance.purge_erasure_ledger(30)'))).toBeGreaterThanOrEqual(1);
      expect(ledger('ACCOUNT', justOver)).toBe(0);
      expect(ledger('ACCOUNT', justUnder)).toBe(1);
      for (const bad of ['0', '-1', 'NULL', '3651'])
        expect(() => q(`SELECT compliance.purge_erasure_ledger(${bad})`), bad).toThrow(
          /ERASURE_LEDGER_RETENTION_INVALID/,
        );
      expect(ledger('ACCOUNT', justUnder)).toBe(1);
      // CONTROL: the top of the range is accepted
      expect(Number(q('SELECT compliance.purge_erasure_ledger(3650)'))).toBeGreaterThanOrEqual(0);
    });

    it('[the function-coverage rule] the ledger is append-only for every ordinary statement, superuser statements included: UPDATE, DELETE and TRUNCATE are refused by trg_erasure_ledger_row / trg_erasure_ledger_truncate; only the purge definer removes rows', () => {
      const id = randomUUID();
      q(`INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ACCOUNT', '${id}')`);
      expect(() =>
        q(`UPDATE compliance.erasure_ledger SET erased_at = now() WHERE subject_id = '${id}'`),
      ).toThrow(/ERASURE_LEDGER_APPEND_ONLY/);
      expect(() => q(`DELETE FROM compliance.erasure_ledger WHERE subject_id = '${id}'`)).toThrow(
        /ERASURE_LEDGER_APPEND_ONLY/,
      );
      expect(() => q('TRUNCATE compliance.erasure_ledger')).toThrow(/ERASURE_LEDGER_APPEND_ONLY/);
      expect(ledger('ACCOUNT', id)).toBe(1);
      // CONTROL: a row old enough goes through the purge definer, the one path the guard allows (the setting is local to that transaction)
      q(
        `INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('ACCOUNT', '${randomUUID()}', now() - interval '4000 days')`,
      );
      expect(Number(q('SELECT compliance.purge_erasure_ledger(30)'))).toBeGreaterThanOrEqual(1);
      expect(ledger('ACCOUNT', id)).toBe(1);
      expect(() => q(`DELETE FROM compliance.erasure_ledger WHERE subject_id = '${id}'`)).toThrow(
        /ERASURE_LEDGER_APPEND_ONLY/,
      );
    });
  });
});
