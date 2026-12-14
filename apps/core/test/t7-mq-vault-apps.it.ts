import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApplicationsResponse, ART9_CONSENT_COPY_KEY } from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { mintVaultToken } from './support/mint-vault-token.js';
import { art9Consent, vaultIt } from './support/vault-it.js';
import { submitConfirmation } from './support/submit-confirmation.js';

/**
 * [T7 M-Q A, B, D][guardrails: GDPR Art. 9(2)(a) explicit consent for health data, verbatim COPY-U1 text bound by hash; docs/11 no client-mirrored classification] the server records the Art. 9 consent of a health
 * upload as evidence (who, when, text hash, locale, which document and slot), refuses a health upload without it, tells the client each line's handling class, and `GET /applications` answers names, phases, and the
 * latest document of each slot in any state. A test helper mints a REAL vault deep-link token.
 */
describe('[T7-M-Q][A/B/D] Art. 9 consent evidence, the applications read, the vault token helper', () => {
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

  /** A buyer with a paid cart: two applications, and the slots the test adds to the first. */
  const owner = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    // the Blueprint resolution is not under test: the application is collecting documents, so its slots take uploads
    adminSql(
      `UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE applicant_id = '${s.applicantId}'`,
    );
    const app = await h.runtime.db
      .selectFrom('apps.application')
      .selectAll()
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    return { s, app };
  };
  const uploadUrl = (s: Session, slot: string, extra: Record<string, unknown> = {}) =>
    v.api(s, 'POST', '/documents/upload-url', {
      slot_group_id: slot,
      size_bytes: 10,
      mime: 'application/pdf',
      ...extra,
    });
  const consentRows = (applicantId: string): string =>
    adminSql(
      `SELECT coalesce(string_agg(consent_kind || '|' || granted || '|' || copy_key || '|' || copy_sha256 || '|' || locale || '|' || document_id || '|' || slot_group_id, ';'), '') FROM identity.consent_record WHERE applicant_id = '${applicantId}' AND consent_kind = 'ART9_HEALTH_UPLOAD'`,
    );
  const documentCount = (applicantId: string): number =>
    Number(adminSql(`SELECT count(*) FROM vault.document WHERE applicant_id = '${applicantId}'`));

  describe('A: the Art. 9 consent of a health upload is recorded server-side', () => {
    it('a health slot is refused without the consent (422 ART9_CONSENT_REQUIRED) and with a consent that is not the shown text (422 CONSENT_INVALID): no document, no consent row', async () => {
      const { s, app } = await owner('mq-art9-refuse');
      const slot = await v.addSlot(s.applicantId, app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      const none = await uploadUrl(s, slot);
      expect([none.status, none.body['code']]).toEqual([422, 'ART9_CONSENT_REQUIRED']);
      // the hash of another locale's text, the hash of another key's text and a made-up hash are not the text the student saw
      const otherLocale = await uploadUrl(s, slot, {
        art9_consent: { ...art9Consent('en'), copy_sha256: copySha256('az', ART9_CONSENT_COPY_KEY) },
      });
      expect([otherLocale.status, otherLocale.body['code']]).toEqual([422, 'CONSENT_INVALID']);
      const madeUp = await uploadUrl(s, slot, {
        art9_consent: { ...art9Consent('ru'), copy_sha256: 'a'.repeat(64) },
      });
      expect([madeUp.status, madeUp.body['code']]).toEqual([422, 'CONSENT_INVALID']);
      const otherKey = await uploadUrl(s, slot, {
        art9_consent: { ...art9Consent('en'), copy_key: 'vault.consent.other' },
      });
      expect(otherKey.status, 'a consent key that is not the Art. 9 key is not a valid request').toBe(400);
      expect(documentCount(s.applicantId)).toBe(0);
      expect(consentRows(s.applicantId)).toBe('');
    });

    it('with the consent bound to the exact text in the stated locale the upload slot opens and ONE evidence row is written with the document: who, when, text hash, locale, document and slot', async () => {
      const { s, app } = await owner('mq-art9-ok');
      const slot = await v.addSlot(s.applicantId, app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      for (const locale of ['az', 'ru', 'en'] as const) {
        const ok = await uploadUrl(s, slot, { art9_consent: art9Consent(locale) });
        expect(ok.status, JSON.stringify(ok.body)).toBe(201);
        const documentId = String(ok.body['document_id']);
        expect(consentRows(s.applicantId).split(';')).toContain(
          `ART9_HEALTH_UPLOAD|true|${ART9_CONSENT_COPY_KEY}|${copySha256(locale, ART9_CONSENT_COPY_KEY)}|${locale}|${documentId}|${slot}`,
        );
      }
      expect(consentRows(s.applicantId).split(';')).toHaveLength(3);
      expect(documentCount(s.applicantId)).toBe(3);
      expect(
        Number(
          adminSql(
            `SELECT count(*) FROM identity.consent_record WHERE applicant_id = '${s.applicantId}' AND created_at > now() - interval '5 minutes' AND consent_kind = 'ART9_HEALTH_UPLOAD'`,
          ),
        ),
      ).toBe(3);
      // append-only: the ledger refuses an edit
      expect(() =>
        adminSql(
          `UPDATE identity.consent_record SET granted = false WHERE applicant_id = '${s.applicantId}' AND consent_kind = 'ART9_HEALTH_UPLOAD'`,
        ),
      ).toThrow();
    });

    it('CONTROL: a normal slot needs no consent and records none, even when one is sent; an in-person-only health slot stays refused with 409 whatever is sent', async () => {
      const { s, app } = await owner('mq-art9-normal');
      const normal = await v.addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER', false, 'SUBMISSION');
      expect((await uploadUrl(s, normal)).status).toBe(201);
      expect((await uploadUrl(s, normal, { art9_consent: art9Consent('en') })).status).toBe(201);
      expect(consentRows(s.applicantId)).toBe('');
      const inPerson = await v.addSlot(
        s.applicantId,
        app.id,
        'OCCUPATIONAL_MEDICAL_EXAM',
        true,
        'ON_ARRIVAL',
      );
      for (const extra of [{}, { art9_consent: art9Consent('en') }]) {
        const refused = await uploadUrl(s, inPerson, extra);
        expect(refused.status).toBe(409);
      }
      expect(consentRows(s.applicantId)).toBe('');
    });
  });

  describe('B: GET /applications', () => {
    it('answers the programme and university names, each line phase and handling class, and the NEWEST document of each slot in any state, in the declared schema', async () => {
      const { s, app } = await owner('mq-apps');
      const health = await v.addSlot(s.applicantId, app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      await v.addSlot(s.applicantId, app.id, 'OCCUPATIONAL_MEDICAL_EXAM', true, 'ON_ARRIVAL');
      const normal = await v.addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER', true, 'POST_ADMISSION');
      const doc = (slot: string, status: string, reasons: string[], at: string): void => {
        adminSql(
          `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, validation_status, report_json, created_at)
           VALUES ('${randomUUID()}', '${s.applicantId}', '${slot}', 'X', 1234, 'application/pdf', '${status}', '${JSON.stringify({ reason_codes: reasons })}'::jsonb, '${at}')`,
        );
      };
      doc(normal, 'REJECTED', ['PIXEL_LIMIT'], '2026-12-01T10:00:00Z');
      doc(health, 'NEEDS_HUMAN_GLANCE', ['PREVIEW_WITHHELD_SENSITIVE'], '2026-12-01T10:00:00Z');
      const res = await v.api(s, 'GET', '/applications');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const read = ApplicationsResponse.parse(res.body);
      const a = read.applications.find((x) => x.id === app.id);
      expect(a).toMatchObject({
        program_id: cat.t1.program_id,
        program_name: expect.stringContaining('BSc') as string,
        university_name: expect.stringContaining('Commerce IT University') as string,
      });
      const line = (code: string) => {
        const l = a?.checklist.find((x) => x.requirement_code === code);
        if (l === undefined) throw new Error(`no line ${code}`);
        return l;
      };
      expect(line('MEDICAL_CERTIFICATE')).toMatchObject({ phase: 'SUBMISSION', handling: 'HEALTH' });
      expect(line('OCCUPATIONAL_MEDICAL_EXAM')).toMatchObject({
        phase: 'ON_ARRIVAL',
        handling: 'IN_PERSON',
        latest_document: null,
      });
      expect(line('MOTIVATION_LETTER')).toMatchObject({ phase: 'POST_ADMISSION', handling: 'NORMAL' });
      // a refused and a parked document are still there after a reload (the linked, validated `document` stays null)
      expect(line('MOTIVATION_LETTER')).toMatchObject({
        document: null,
        latest_document: {
          validation_status: 'REJECTED',
          reason_codes: ['PIXEL_LIMIT'],
          mime: 'application/pdf',
          size_bytes: 1234,
        },
      });
      expect(line('MEDICAL_CERTIFICATE').latest_document).toMatchObject({
        validation_status: 'NEEDS_HUMAN_GLANCE',
        reason_codes: ['PREVIEW_WITHHELD_SENSITIVE'],
      });
      // the NEWEST one wins: a later upload to the slot replaces the refusal as the line's latest
      doc(normal, 'VALIDATING', [], '2026-12-02T10:00:00Z');
      const again = ApplicationsResponse.parse((await v.api(s, 'GET', '/applications')).body);
      expect(
        again.applications
          .find((x) => x.id === app.id)
          ?.checklist.find((x) => x.requirement_code === 'MOTIVATION_LETTER')?.latest_document,
      ).toMatchObject({
        validation_status: 'VALIDATING',
        reason_codes: [],
      });
      // the single-application read is the same shape
      const one = await v.api(s, 'GET', `/applications/${app.id}`);
      expect(one.status).toBe(200);
      expect(ApplicationsResponse.shape.applications.element.parse(one.body).id).toBe(app.id);
      // CONTROL: another applicant never sees these documents or this application
      const other = await c.buyer('mq-apps-other');
      expect(
        ApplicationsResponse.parse((await v.api(other, 'GET', '/applications')).body).applications,
      ).toEqual([]);
      expect((await v.api(other, 'GET', `/applications/${app.id}`)).status).toBe(404);
    });

    it("[R1b N-Z] a health slot shared by two applications is judged over EVERY line of the slot, by the read and by the upload gate alike: mixed phases are HEALTH (consent asked), all ON_ARRIVAL is IN_PERSON (refused); control: judged over one application's lines the two would disagree", async () => {
      const { s, app } = await owner('mq-nz');
      const second = await h.runtime.db
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .where('program_id', '=', cat.t2.program_id)
        .executeTakeFirstOrThrow();
      const slot = await v.addSlot(s.applicantId, app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      expect(await v.addSlot(s.applicantId, second.id, 'MEDICAL_CERTIFICATE', false, 'ON_ARRIVAL')).toBe(
        slot,
      );
      const handlingOf = async (appId: string): Promise<string | undefined> => {
        const res = await v.api(s, 'GET', '/applications');
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return ApplicationsResponse.parse(res.body)
          .applications.find((x) => x.id === appId)
          ?.checklist.find((l) => l.requirement_code === 'MEDICAL_CERTIFICATE')?.handling;
      };
      // mixed phases: the second application's line alone is ON_ARRIVAL (a one-application read would say IN_PERSON), the slot is not in-person-only
      expect(await handlingOf(app.id)).toBe('HEALTH');
      expect(await handlingOf(second.id)).toBe('HEALTH');
      const ask = await uploadUrl(s, slot);
      expect([ask.status, ask.body['code']]).toEqual([422, 'ART9_CONSENT_REQUIRED']);
      // every line ON_ARRIVAL: both reads agree with the gate
      adminSql(`UPDATE apps.checklist_item SET phase = 'ON_ARRIVAL' WHERE slot_group_id = '${slot}'`);
      expect(await handlingOf(app.id)).toBe('IN_PERSON');
      expect(await handlingOf(second.id)).toBe('IN_PERSON');
      expect((await uploadUrl(s, slot, { art9_consent: art9Consent('en') })).status).toBe(409);
    });
  });

  describe('6b: mark-submitted records the legal checkbox', () => {
    it('is refused without the confirmation (422) or with a hash that is not the shown text (422 CONSENT_INVALID); with it, the WORM attestation carries the text hash and locale', async () => {
      const { s, app } = await owner('mq-submit');
      const submit = (body: Record<string, unknown>) =>
        v.api(s, 'POST', `/applications/${app.id}/mark-submitted`, body);
      const none = await submit({});
      expect([none.status, none.body['code']]).toEqual([422, 'SUBMISSION_CONFIRMATION_REQUIRED']);
      const bad = await submit({
        confirmation: { ...submitConfirmation('en'), copy_sha256: 'b'.repeat(64) },
      });
      expect([bad.status, bad.body['code']]).toEqual([422, 'CONSENT_INVALID']);
      expect(adminSql(`SELECT status FROM apps.application WHERE id = '${app.id}'`)).toBe('COLLECTING_DOCS');
      expect(
        adminSql(
          `SELECT count(*) FROM compliance.checkout_attestation_log WHERE order_id = '${app.order_id}' AND kind = 'STAGE6_SUBMITTED'`,
        ),
      ).toBe('0');
      const ok = await submit({ confirmation: submitConfirmation('ru') });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const row = adminSql(
        `SELECT locale || '|' || (items_json->0->>'confirmation_copy_key') || '|' || (items_json->0->>'confirmation_text_sha256') FROM compliance.checkout_attestation_log WHERE order_id = '${app.order_id}' AND kind = 'STAGE6_SUBMITTED'`,
      );
      expect(row).toBe(`ru|${submitConfirmation('ru').copy_key}|${submitConfirmation('ru').copy_sha256}`);
    });
  });

  describe('D: the test helper mints a real #t= vault token', () => {
    it('the token redeems once for its own applicant over the real route; another applicant, a replay and an unknown applicant are refused', async () => {
      const a = await c.buyer('mq-token-a');
      const b = await c.buyer('mq-token-b');
      const token = mintVaultToken(a.applicantId);
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const foreign = await v.api(b, 'POST', '/vault/upload-links/redeem', { token }, false);
      expect(foreign.status, 'a foreign token is not found').toBe(404);
      const ok = await v.api(a, 'POST', '/vault/upload-links/redeem', { token }, false);
      expect([ok.status, ok.body['route']]).toEqual([200, 'VAULT_UPLOAD']);
      const replay = await v.api(a, 'POST', '/vault/upload-links/redeem', { token }, false);
      expect([replay.status, replay.body['code']]).toEqual([410, 'LINK_GONE']);
      expect(() => mintVaultToken(randomUUID())).toThrow(/no such applicant/);
      expect(() => mintVaultToken("x'; DROP TABLE y; --")).toThrow(/lower-case uuid/);
      // the helper writes the same row the Telegram reply does: hash only, 15 minutes
      expect(
        Number(
          adminSql(
            `SELECT count(*) FROM msg.vault_upload_deeplink WHERE applicant_id = '${a.applicantId}' AND expires_at <= created_at + interval '15 minutes'`,
          ),
        ),
      ).toBe(1);
    });
  });
});
