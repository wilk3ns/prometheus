import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocClass } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import { payloadSha256 } from '@prometheus/kernel';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { hex64 } from './support/money-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { restoreRolePermissions } from './support/step-up-it.js';
import { REQUIREMENT_REGISTRY } from '../src/modules/requirements/registry.js';
import {
  handlingOf,
  isAdminArt9Locked,
  isHealthLike,
} from '../src/modules/vault/domain/requirement-handling.js';

/**
 * [ENG-T8 P8a, ADR-S-T8-12 Article 9 lock, F-7][guardrails: GDPR Art. 9 special-category data is opened only by OPS_MANAGER / SUPER_ADMIN under a live 300 s DOCUMENT break-glass grant and an active
 * consent; the step-up signs exactly the decision, the document and the reason (WYSIWYS); fail closed on an unknown code]
 * `vault.api_override_document` (5 arguments) and `vault.is_art9_special_category`, over the REAL database. The definer is called two ways: through the admin route as `ops_api_server`
 * (the browser's way), and directly inside one transaction with a step-up row consumed in it (to reach the walls the route's own TS early answer would otherwise answer first).
 */
describe('[ENG-T8 P8a][Art. 9 lock] vault.api_override_document and the classifier', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const reason = 'the glance shows the page is readable and matches the slot';
  const override = (docId: string, decision: 'APPROVE' | 'REJECT' = 'APPROVE'): Record<string, unknown> => ({
    document_id: docId,
    decision,
    reason,
  });
  const openDoc = (id: string): Record<string, unknown> => ({
    document_id: id,
    reason: 'the student asked us to read the medical certificate on the call',
  });

  /** A student, a slot group of `code`, a parked document, one application with one mandatory item, and (optionally) the upload's Art. 9 consent. */
  const scenario = (code: string, consent: 'GRANTED' | 'NONE' = 'GRANTED') => {
    const s = fx.student();
    const group = fx.slotGroup(s.id, code);
    const doc = fx.document(s.id, group);
    const app = fx.application(s.id);
    const item = fx.checklistItem(app.id, group, { code });
    if (consent === 'GRANTED') recordConsent(s.id, doc, group, true, 60);
    return { s, group, doc, app, item };
  };
  /** An append-only consent row of the upload, `ageSeconds` old. */
  const recordConsent = (
    applicant: string,
    doc: string,
    group: string,
    granted: boolean,
    ageSeconds: number,
  ) =>
    q(
      `SET session_replication_role = replica;
       INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, created_at, document_id, slot_group_id)
       VALUES ('${randomUUID()}', '${applicant}', 'ART9_HEALTH_UPLOAD', ${granted}, 'it.synthetic.consent.copy', '${hex64()}', 'az', now() - interval '${ageSeconds} seconds', '${doc}', '${group}')`,
    );
  const openGrant = async (role: 'OPS_MANAGER' | 'SUPER_ADMIN', doc: string) => {
    const r = await h.signed(
      role,
      'POST',
      `${base}/documents/${doc}/break-glass`,
      'BREAK_GLASS_DOCUMENT',
      openDoc(doc),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  };
  const docRow = (id: string): string =>
    q(`SELECT validation_status || '|' || (clean_blob IS NOT NULL) FROM vault.document WHERE id = '${id}'`);
  const unconsumed = (adminId: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${adminId}' AND action_type = 'DOC_OVERRIDE' AND consumed_at IS NULL`,
      ),
    );

  /**
   * ONE transaction: a DOC_OVERRIDE step-up row consumed in it for `signedPayload`, then the definer called with `args`. Answers `OK` or `<SQLSTATE> <message>`; the definer's own writes
   * are kept only when it succeeds (the DO block's subtransaction).
   */
  const callOverride = (c: {
    readonly adminId: string;
    readonly doc: string;
    readonly decision?: string;
    readonly reason?: string;
    readonly signed?: { readonly decision: string; readonly document_id: string; readonly reason: string };
  }): string => {
    const decision = c.decision ?? 'APPROVE';
    const argReason = c.reason ?? reason;
    const signed = c.signed ?? { decision, document_id: c.doc, reason: argReason };
    const challenge = randomBytes(32).toString('hex');
    const hex = (t: string): string => Buffer.from(t, 'utf8').toString('hex');
    return q(
      `INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at)
         VALUES ('${challenge}', '${c.adminId}', 'STEP_UP', 'DOC_OVERRIDE', '${payloadSha256(signed)}', now() + interval '1 minute');
       UPDATE ops.admin_webauthn_challenge SET consumed_at = now() WHERE challenge_sha256 = '${challenge}';
       CREATE TEMP TABLE r (msg text);
       DO $x$ BEGIN
         PERFORM vault.api_override_document('${c.adminId}'::uuid, '${challenge}'::bpchar, '${c.doc}'::uuid, '${decision}',
                                             convert_from(decode('${hex(argReason)}', 'hex'), 'UTF8'));
         INSERT INTO r VALUES ('OK');
       EXCEPTION WHEN OTHERS THEN INSERT INTO r VALUES (SQLSTATE || ' ' || SQLERRM); END $x$;
       SELECT msg FROM r`,
    );
  };

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    retireStateSince(clock);
    await h?.close();
  });

  describe('vault.is_art9_special_category: the classifier equals the registry, and fails closed', () => {
    const classify = (code: string | null, cls: string | null): boolean =>
      q(
        `SELECT vault.is_art9_special_category(${code === null ? 'NULL' : `'${code}'`}, ${cls === null ? 'NULL' : `'${cls}'`})::text`,
      ) === 'true';

    it('every row of REQUIREMENT_REGISTRY: the SQL answer is the TS lock (a new row without a migration fails here)', () => {
      const codes = Object.keys(REQUIREMENT_REGISTRY);
      expect(codes.length).toBeGreaterThan(30);
      for (const code of codes)
        expect([code, classify(code, null)]).toEqual([code, isAdminArt9Locked(handlingOf(code))]);
      expect(codes.filter((c) => classify(c, null))).toEqual(
        codes.filter(
          (c) => REQUIREMENT_REGISTRY[c as keyof typeof REQUIREMENT_REGISTRY].kind === 'HEALTH_ART9',
        ),
      );
    });

    it('[M-1] the class can only ADD a lock: a class outside the DocClass list is locked, a NULL class (no model result) of a known non-health code is not', () => {
      expect(classify('PASSPORT', 'MEDICAL_FORM')).toBe(true);
      expect(classify('PASSPORT', null)).toBe(false);
    });

    it('[H-3] vault.art9_consent_required equals the TS isHealthLike: every registry row, one sample per health token, and the near misses; a NULL code requires consent (fail closed)', () => {
      const required = (code: string | null): boolean =>
        q(`SELECT vault.art9_consent_required(${code === null ? 'NULL' : `'${code}'`})::text`) === 'true';
      for (const code of Object.keys(REQUIREMENT_REGISTRY))
        expect([code, required(code)]).toEqual([code, isHealthLike(handlingOf(code))]);
      for (const token of [
        'MEDICAL',
        'HEALTH',
        'VACCINATION',
        'VACCINE',
        'HIV',
        'TB',
        'TUBERCULOSIS',
        'DISABILITY',
      ]) {
        for (const code of [`ZZ_${token}`, `${token}_ZZ`, `A_${token}_B`])
          expect([code, required(code)]).toEqual([code, isHealthLike(handlingOf(code))]);
        expect(required(`ZZ_${token}`)).toBe(true);
      }
      for (const code of ['ZZ_MEDICALX', 'ZZ_TBX', 'MEDICALZZ', 'zz_medical', 'ZZ_OTHER', ''])
        expect([code, required(code)]).toEqual([code, isHealthLike(handlingOf(code))]);
      expect(required(null)).toBe(true);
    });

    it('fails closed: an unknown, NULL or empty code, a health-like unknown code, and any class that is not a DocClass are locked; every DocClass of a known code is not', () => {
      for (const code of ['ZZ_UNREGISTERED_SAMPLE', 'MEDICAL_EXAM_X', '', 'passport'])
        expect([code, classify(code, null)]).toEqual([code, true]);
      expect(classify(null, null)).toBe(true);
      for (const cls of DocClass.options)
        expect([cls, classify('TRANSCRIPT_OF_RECORDS', cls)]).toEqual([cls, false]);
      for (const cls of ['HEALTH', 'MEDICAL', 'health', 'x'])
        expect([cls, classify('TRANSCRIPT_OF_RECORDS', cls)]).toEqual([cls, true]);
      // control: a health row stays locked whatever the class says
      expect(classify('MEDICAL_CERTIFICATE', 'LETTER')).toBe(true);
    });
  });

  describe('check 2: the SQL recomputes the signed payload hash (F-7), for every document', () => {
    const reasons: Readonly<Record<string, string>> = {
      cyrillic: 'документ читаем, соответствует слоту',
      azerbaijani: 'sənəd oxunaqlıdır: ƏəÖöÜüĞğİıŞşÇç',
      quotes: 'the "seal" is a \\ backslash and \'single\' quotes',
      newline: 'first line\nsecond line\ttabbed',
      control: 'bell \u0007 and unit separator \u001f inside',
      astral: 'checked the stamp 🔍 and the page',
    };

    for (const [name, text] of Object.entries(reasons))
      it(`parity: a ${name} reason hashes the same in SQL and in the kernel's canonical JSON (the call is accepted)`, () => {
        const { doc } = scenario('TRANSCRIPT_OF_RECORDS', 'NONE');
        expect(
          callOverride({ adminId: h.admin('STUDENT_SUPPORT').id, doc, decision: 'REJECT', reason: text }),
        ).toBe('OK');
        expect(docRow(doc)).toBe('REJECTED|false');
      });

    it('a signature over another reason, another decision or another document is OVERRIDE_PAYLOAD_MISMATCH (42501) and the document is unchanged', () => {
      const a = scenario('TRANSCRIPT_OF_RECORDS', 'NONE');
      const b = scenario('TRANSCRIPT_OF_RECORDS', 'NONE');
      const admin = h.admin('STUDENT_SUPPORT').id;
      const mismatches = [
        callOverride({
          adminId: admin,
          doc: a.doc,
          signed: { decision: 'APPROVE', document_id: a.doc, reason: 'another reason' },
        }),
        callOverride({
          adminId: admin,
          doc: a.doc,
          decision: 'REJECT',
          signed: { decision: 'APPROVE', document_id: a.doc, reason },
        }),
        callOverride({
          adminId: admin,
          doc: a.doc,
          signed: { decision: 'APPROVE', document_id: b.doc, reason },
        }),
      ];
      for (const m of mismatches) expect(m).toBe('42501 OVERRIDE_PAYLOAD_MISMATCH');
      expect(docRow(a.doc)).toBe('NEEDS_HUMAN_GLANCE|true');
      // control: the right signature passes
      expect(callOverride({ adminId: admin, doc: a.doc })).toBe('OK');
    });

    it('the step-up of check 1 comes first: no consumed challenge is 42501 STEP_UP_NOT_CONSUMED_IN_TX', () => {
      const { doc } = scenario('TRANSCRIPT_OF_RECORDS', 'NONE');
      const out = q(
        `CREATE TEMP TABLE r (msg text);
         DO $x$ BEGIN
           PERFORM vault.api_override_document('${h.admin('OPS_MANAGER').id}'::uuid, '${'a'.repeat(64)}'::bpchar, '${doc}'::uuid, 'APPROVE', 'a reason');
           INSERT INTO r VALUES ('OK');
         EXCEPTION WHEN OTHERS THEN INSERT INTO r VALUES (SQLSTATE || ' ' || SQLERRM); END $x$;
         SELECT msg FROM r`,
      );
      expect(out).toBe('42501 STEP_UP_NOT_CONSUMED_IN_TX');
    });
  });

  describe('checks 3 to 5, in order, for an Article 9 document (the definer called with a step-up consumed in the transaction)', () => {
    const ops = (): string => h.admin('OPS_MANAGER').id;

    it('[3] STUDENT_SUPPORT is ART9_ROLE_FORBIDDEN even holding a consent and a grant row of its own; WIKI/FINANCE never get here (capability)', () => {
      const { doc } = scenario('MEDICAL_CERTIFICATE');
      expect(callOverride({ adminId: h.admin('STUDENT_SUPPORT').id, doc })).toBe('42501 ART9_ROLE_FORBIDDEN');
      expect(docRow(doc)).toBe('NEEDS_HUMAN_GLANCE|true');
    });

    it("[4] without a live DOCUMENT grant of THIS admin on THIS document the override is ART9_BREAK_GLASS_REQUIRED: none, another admin's, another document's, expired", async () => {
      const mine = scenario('MEDICAL_CERTIFICATE');
      expect(callOverride({ adminId: ops(), doc: mine.doc })).toBe('42501 ART9_BREAK_GLASS_REQUIRED');
      // another admin's grant is not mine
      await openGrant('SUPER_ADMIN', mine.doc);
      expect(callOverride({ adminId: ops(), doc: mine.doc })).toBe('42501 ART9_BREAK_GLASS_REQUIRED');
      // a grant on another document is not this one
      const other = scenario('MEDICAL_CERTIFICATE');
      await openGrant('OPS_MANAGER', other.doc);
      expect(callOverride({ adminId: ops(), doc: mine.doc })).toBe('42501 ART9_BREAK_GLASS_REQUIRED');
      // control: the grant on THIS document passes the wall (and the override succeeds)
      expect(callOverride({ adminId: ops(), doc: other.doc })).toBe('OK');
      // an expired grant (301 s old) is no grant
      const late = scenario('MEDICAL_CERTIFICATE');
      await openGrant('OPS_MANAGER', late.doc);
      fx.ageGrants(ops(), 301);
      expect(callOverride({ adminId: ops(), doc: late.doc })).toBe('42501 ART9_BREAK_GLASS_REQUIRED');
    });

    it('[5] the consent must be the newest record of the upload and granted: none, withdrawn, applicant in deletion, clean object queued for erasure', async () => {
      const none = scenario('MEDICAL_CERTIFICATE', 'NONE');
      await openGrant('OPS_MANAGER', none.doc);
      expect(callOverride({ adminId: ops(), doc: none.doc })).toBe('42501 ART9_CONSENT_NOT_ACTIVE');

      const withdrawn = scenario('MEDICAL_CERTIFICATE');
      recordConsent(withdrawn.s.id, withdrawn.doc, withdrawn.group, false, 10);
      await openGrant('OPS_MANAGER', withdrawn.doc);
      expect(callOverride({ adminId: ops(), doc: withdrawn.doc })).toBe('42501 ART9_CONSENT_NOT_ACTIVE');

      const deleting = scenario('MEDICAL_CERTIFICATE');
      q(`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = '${deleting.s.id}'`);
      await openGrant('OPS_MANAGER', deleting.doc);
      expect(callOverride({ adminId: ops(), doc: deleting.doc })).toBe('42501 ART9_CONSENT_NOT_ACTIVE');

      const queued = scenario('MEDICAL_CERTIFICATE');
      q(
        `INSERT INTO vault.blob_erasure_queue (bucket, object_key) VALUES ('clean-vault', 'doc/${queued.doc}/c')`,
      );
      await openGrant('OPS_MANAGER', queued.doc);
      expect(callOverride({ adminId: ops(), doc: queued.doc })).toBe('42501 ART9_CONSENT_NOT_ACTIVE');
      for (const d of [none, withdrawn, deleting, queued])
        expect(docRow(d.doc)).toBe('NEEDS_HUMAN_GLANCE|true');

      // control: a grant, then a consent granted AFTER an older withdrawal (the newest record wins) passes
      const regranted = scenario('MEDICAL_CERTIFICATE', 'NONE');
      recordConsent(regranted.s.id, regranted.doc, regranted.group, true, 120);
      recordConsent(regranted.s.id, regranted.doc, regranted.group, false, 60);
      recordConsent(regranted.s.id, regranted.doc, regranted.group, true, 5);
      await openGrant('OPS_MANAGER', regranted.doc);
      expect(callOverride({ adminId: ops(), doc: regranted.doc })).toBe('OK');
      expect(docRow(regranted.doc)).toBe('VALIDATED|true');
    });

    it('an unclassified code is locked like health data: OPS_MANAGER without the three walls is refused (fail closed)', () => {
      const { doc } = scenario('ZZ_UNREGISTERED_SAMPLE', 'NONE');
      expect(callOverride({ adminId: ops(), doc })).toBe('42501 ART9_BREAK_GLASS_REQUIRED');
    });

    it('[H-3] an UNREGISTERED non-health code (no consent was ever collected) is decided under a grant: APPROVE and REJECT pass for OPS_MANAGER; a health-looking unregistered code still needs its consent to APPROVE, but its REJECT passes', async () => {
      const plainA = scenario('ZZ_UNREGISTERED_SAMPLE', 'NONE');
      await openGrant('OPS_MANAGER', plainA.doc);
      expect(callOverride({ adminId: ops(), doc: plainA.doc })).toBe('OK');
      expect(docRow(plainA.doc)).toBe('VALIDATED|true');
      const plainR = scenario('ZZ_UNREGISTERED_SAMPLE', 'NONE');
      await openGrant('OPS_MANAGER', plainR.doc);
      expect(callOverride({ adminId: ops(), doc: plainR.doc, decision: 'REJECT' })).toBe('OK');
      expect(docRow(plainR.doc)).toBe('REJECTED|false');
      // the walls that remain for a rejection too: role and grant
      const noGrant = scenario('ZZ_UNREGISTERED_SAMPLE', 'NONE');
      expect(callOverride({ adminId: ops(), doc: noGrant.doc, decision: 'REJECT' })).toBe(
        '42501 ART9_BREAK_GLASS_REQUIRED',
      );
      expect(
        callOverride({ adminId: h.admin('STUDENT_SUPPORT').id, doc: noGrant.doc, decision: 'REJECT' }),
      ).toBe('42501 ART9_ROLE_FORBIDDEN');
      // CONTROL: a health-looking unregistered code with no consent: APPROVE refused, REJECT passes
      const medA = scenario('ZZ_MEDICAL', 'NONE');
      await openGrant('OPS_MANAGER', medA.doc);
      expect(callOverride({ adminId: ops(), doc: medA.doc })).toBe('42501 ART9_CONSENT_NOT_ACTIVE');
      expect(docRow(medA.doc)).toBe('NEEDS_HUMAN_GLANCE|true');
      expect(callOverride({ adminId: ops(), doc: medA.doc, decision: 'REJECT' })).toBe('OK');
      // CONTROL: an unregistered code that DOES carry a consent record is held to it (withdrawn consent blocks the approval)
      const withdrawnPlain = scenario('ZZ_UNREGISTERED_SAMPLE', 'NONE');
      recordConsent(withdrawnPlain.s.id, withdrawnPlain.doc, withdrawnPlain.group, true, 30);
      recordConsent(withdrawnPlain.s.id, withdrawnPlain.doc, withdrawnPlain.group, false, 10);
      await openGrant('OPS_MANAGER', withdrawnPlain.doc);
      expect(callOverride({ adminId: ops(), doc: withdrawnPlain.doc })).toBe('42501 ART9_CONSENT_NOT_ACTIVE');
    });

    it('an unknown decision and an unknown document are refused by the definer itself (OVERRIDE_DECISION_INVALID 22023, DOCUMENT_NOT_FOUND P0002) after the signature is valid', () => {
      const { doc } = scenario('TRANSCRIPT_OF_RECORDS', 'NONE');
      expect(callOverride({ adminId: ops(), doc, decision: 'MAYBE' })).toBe(
        '22023 OVERRIDE_DECISION_INVALID',
      );
      expect(callOverride({ adminId: ops(), doc: randomUUID() })).toBe('P0002 DOCUMENT_NOT_FOUND');
      expect(docRow(doc)).toBe('NEEDS_HUMAN_GLANCE|true');
    });

    it('CONTROL: a document the classifier clears needs none of the three walls (STUDENT_SUPPORT, no grant, no consent)', () => {
      const { doc } = scenario('TRANSCRIPT_OF_RECORDS', 'NONE');
      expect(callOverride({ adminId: h.admin('STUDENT_SUPPORT').id, doc })).toBe('OK');
      expect(docRow(doc)).toBe('VALIDATED|true');
    });
  });

  describe("the admin route (the browser's way)", () => {
    it('OPS_MANAGER with a live grant and an active consent approves a medical document (200); without the grant it is 403 ART9_BREAK_GLASS_REQUIRED, nothing changes and the signature stays unconsumed', async () => {
      const refusedScenario = scenario('MEDICAL_CERTIFICATE');
      const before = unconsumed(h.admin('OPS_MANAGER').id);
      const refused = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${refusedScenario.doc}/override`,
        'DOC_OVERRIDE',
        override(refusedScenario.doc),
      );
      expect([refused.status, refused.body['detail']]).toEqual([403, 'ART9_BREAK_GLASS_REQUIRED']);
      expect(docRow(refusedScenario.doc)).toBe('NEEDS_HUMAN_GLANCE|true');
      expect(unconsumed(h.admin('OPS_MANAGER').id)).toBeGreaterThan(before);

      const ok = scenario('MEDICAL_CERTIFICATE');
      await openGrant('OPS_MANAGER', ok.doc);
      const res = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${ok.doc}/override`,
        'DOC_OVERRIDE',
        override(ok.doc),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ document_id: ok.doc, status: 'VALIDATED' });
      expect(docRow(ok.doc)).toBe('VALIDATED|true');
    });

    it('with a grant but no active consent the route is 403 ART9_CONSENT_NOT_ACTIVE; a SUPER_ADMIN is held to the same walls', async () => {
      const noConsent = scenario('MEDICAL_CERTIFICATE', 'NONE');
      await openGrant('SUPER_ADMIN', noConsent.doc);
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/documents/${noConsent.doc}/override`,
        'DOC_OVERRIDE',
        override(noConsent.doc, 'APPROVE'),
      );
      expect([res.status, res.body['detail']]).toEqual([403, 'ART9_CONSENT_NOT_ACTIVE']);
      expect(docRow(noConsent.doc)).toBe('NEEDS_HUMAN_GLANCE|true');
      // a REJECTION never needs the consent (it destroys, it never exposes): the same document, same grant
      const rejected = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/documents/${noConsent.doc}/override`,
        'DOC_OVERRIDE',
        override(noConsent.doc, 'REJECT'),
      );
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
      expect(docRow(noConsent.doc)).toBe('REJECTED|false');
    });
  });

  describe('grants', () => {
    it("the 5-argument definer is executable by ops_api only; the 4-argument one is gone; the classifier and the withdrawal are nobody's to call from the ops side", () => {
      const fn = (role: string, sig: string): string =>
        q(`SELECT has_function_privilege('${role}', to_regprocedure('${sig}'), 'EXECUTE')::text`);
      const five = 'vault.api_override_document(uuid, char, uuid, text, text)';
      expect(fn('ops_api_server', five)).toBe('true');
      for (const role of ['app_core', 'wiki_writer', 'telemetry_writer', 'public'])
        expect([role, fn(role, five)]).toEqual([role, 'false']);
      expect(
        q(`SELECT (to_regprocedure('vault.api_override_document(uuid, char, uuid, text)') IS NULL)::text`),
      ).toBe('true');
      expect(fn('ops_api_server', 'vault.withdraw_art9_upload(uuid, uuid, uuid)')).toBe('false');
      expect(fn('ops_api_server', 'vault.is_art9_special_category(text, text)')).toBe('false');
    });
  });
});
