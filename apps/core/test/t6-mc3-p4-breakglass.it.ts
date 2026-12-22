import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReadLinkRequest, VaultBlobReaderPort } from '@prometheus/infra-ports';
import { adminSql } from '@prometheus/db/testing';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { M3_EMAIL_LOCAL, M3_NAME, M3Fixtures } from './support/m3-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/**
 * [T6-M-C3][P4 item 1][ENG-T6 section 6 M3, docs/08 sections 2 and 4, architect RBAC-CONFIGURABLE IT 8][guardrails: G8 300 s break-glass, lock L3 (S and O only), zero-PII audit
 * rows, masked default, step-up bound to its target]
 * the student 360 view (masked unless a live grant), the two break-glass openings and the document read over the REAL database as `ops_api_server`.
 */
describe('[T6-M-C3][M3] GET /applicants/:id/360, POST /applicants/:id/pii-reveal, POST|GET /documents/:docId/break-glass', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const links: ReadLinkRequest[] = [];
  const vaultReader: VaultBlobReaderPort = {
    readLink: (request) => {
      links.push(request);
      return Promise.resolve(`https://blob.it.example.eu/${request.key}?ttl=${request.ttlSeconds}`);
    },
  };
  const reason = 'the student asked us to read the passport page aloud on the call';
  const reveal = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    applicant_id: id,
    reason,
    ...over,
  });
  const openDoc = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    document_id: id,
    reason,
    ...over,
  });
  const grantCount = (adminId: string, kind: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.break_glass_grant WHERE admin_user_id = '${adminId}' AND target_kind = '${kind}'`,
      ),
    );
  const unconsumed = (adminId: string, action: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${adminId}' AND action_type = '${action}' AND consumed_at IS NULL`,
      ),
    );
  const view = async (role: 'SUPER_ADMIN' | 'OPS_MANAGER' | 'STUDENT_SUPPORT', id: string) =>
    h.get(role, `${base}/applicants/${id}/360`);
  const identityOf = (body: Record<string, unknown>): Record<string, string | null> =>
    body['identity'] as Record<string, string | null>;

  beforeAll(async () => {
    clock = fileClock();
    h = await openRouteHarness({ vaultReader });
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterAll(async () => {
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    retireStateSince(clock);
    await h?.close();
  });

  describe('GET /applicants/:applicantId/360', () => {
    it('is MASKED by default for SUPER_ADMIN, OPS_MANAGER and STUDENT_SUPPORT: the response and its audit row hold no name, e-mail, phone or birth date', async () => {
      const s = fx.student();
      for (const role of ['SUPER_ADMIN', 'OPS_MANAGER', 'STUDENT_SUPPORT'] as const) {
        const res = await view(role, s.id);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body['masked']).toBe(true);
        const raw = JSON.stringify(res.body);
        for (const pii of [M3_NAME, 'Mammadov', M3_EMAIL_LOCAL, '+994501234567', '501234567', '2006-05-17'])
          expect(raw, `${role} sees ${pii}`).not.toContain(pii);
        expect(identityOf(res.body)).toEqual({
          full_name: 'E**** M*******',
          email: expect.stringMatching(/^e\*\*\*@e\*{6}\.test$/),
          phone: '+**********67',
          date_of_birth: '2006-**-**',
        });
      }
      const audit = auditText('APPLICANT_360_VIEWED', s.id);
      expect(audit).toContain('"unmasked": false');
      for (const pii of [M3_NAME, M3_EMAIL_LOCAL, '2006']) expect(audit).not.toContain(pii);
      expect(auditCountOf('APPLICANT_360_VIEWED', s.id)).toBe(3);
    });

    it('[C-18 / R7 M-2] the MASKED profile carries the minor-notice acknowledgement (so a minor correction can be re-sent) and telegram_linked, never the chat id', async () => {
      const s = fx.student();
      const before = (await view('STUDENT_SUPPORT', s.id)).body['profile'] as Record<string, unknown>;
      expect(before).toMatchObject({
        minor_notice_ack_at: null,
        minor_notice_copy_sha256: null,
        telegram_linked: false,
      });
      q(
        `UPDATE identity.applicant SET minor_notice_ack_at = '2026-12-01T10:00:00Z', minor_notice_copy_sha256 = repeat('c', 64), telegram_chat_id = 424242, telegram_linked_at = now() WHERE id = '${s.id}'`,
      );
      const res = await view('STUDENT_SUPPORT', s.id);
      expect(res.body['masked']).toBe(true);
      expect(res.body['profile']).toMatchObject({
        minor_notice_ack_at: '2026-12-01T10:00:00.000Z',
        minor_notice_copy_sha256: 'c'.repeat(64),
        telegram_linked: true,
      });
      expect(JSON.stringify(res.body)).not.toContain('424242');
    });

    it('WIKI_EDITOR and FINANCE_ANALYST are 403 with no audit row; an unknown applicant is 404', async () => {
      const s = fx.student();
      for (const role of ['WIKI_EDITOR', 'FINANCE_ANALYST'] as const) {
        const res = await h.get(role, `${base}/applicants/${s.id}/360`);
        expect([res.status, res.body['code']]).toEqual([403, 'FORBIDDEN']);
      }
      expect(auditCountOf('APPLICANT_360_VIEWED', s.id)).toBe(0);
      expect((await view('OPS_MANAGER', randomUUID())).status).toBe(404);
    });

    it('lists the applications, their checklist, the documents (facts only) and the thread', async () => {
      const s = fx.student();
      const group = fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS');
      const doc = fx.document(s.id, group);
      const app = fx.application(s.id);
      const item = fx.checklistItem(app.id, group);
      fx.thread(s.id, true);
      const res = await view('STUDENT_SUPPORT', s.id);
      const apps = res.body['applications'] as Array<Record<string, unknown>>;
      expect(apps.map((a) => a['id'])).toEqual([app.id]);
      expect((apps[0]?.['checklist'] as Array<Record<string, unknown>>).map((c) => c['id'])).toEqual([item]);
      const docs = res.body['documents'] as Array<Record<string, unknown>>;
      expect(docs.map((d) => d['id'])).toEqual([doc]);
      expect(Object.keys(docs[0] ?? {}).sort()).toEqual(
        [
          'art9',
          'created_at',
          'document_type',
          'id',
          'mime',
          'reason_codes',
          'size_bytes',
          'validation_status',
        ].sort(),
      );
      expect((res.body['thread'] as Record<string, unknown>)['human_takeover_active']).toBe(true);
      // R7 N-7: the Art. 9 flag is the registry's: a transcript is not health data (CONTROL), a medical certificate is
      expect(docs[0]?.['art9']).toBe(false);
      const medical = fx.document(s.id, fx.slotGroup(s.id, 'MEDICAL_CERTIFICATE'), {
        type: 'MEDICAL_CERTIFICATE',
      });
      const again = (await view('STUDENT_SUPPORT', s.id)).body['documents'] as Array<Record<string, unknown>>;
      expect(again.find((d) => d['id'] === medical)?.['art9']).toBe(true);
      expect(again.find((d) => d['id'] === doc)?.['art9']).toBe(false);
    });
  });

  describe('POST /applicants/:applicantId/pii-reveal (BREAK_GLASS_APPLICANT_PII)', () => {
    it('OPS_MANAGER: a 300 s grant (201) lifts the mask of ITS OWN next 360 view, and the audit rows hold no student data', async () => {
      const s = fx.student();
      const res = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/applicants/${s.id}/pii-reveal`,
        'BREAK_GLASS_APPLICANT_PII',
        reveal(s.id),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body['ttl_seconds']).toBe(300);
      const o = h.admin('OPS_MANAGER');
      expect(
        q(
          `SELECT (expires_at - granted_at <= interval '300 seconds' AND expires_at > now())::text FROM ops.break_glass_grant WHERE id = '${String(res.body['grant_id'])}'`,
        ),
      ).toBe('true');
      const seen = await view('OPS_MANAGER', s.id);
      expect(seen.body['masked']).toBe(false);
      // R7 M-14: the live grant says how long it has left (by the server's clock, within its 300 s); a masked view carries none
      const left = Number(seen.body['grant_remaining_ms']);
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThanOrEqual(300_000);
      expect(identityOf(seen.body)).toEqual({
        full_name: M3_NAME,
        email: s.email,
        phone: '+994501234567',
        date_of_birth: '2006-05-17',
      });
      // another admin's grant is not mine: SUPER_ADMIN, with no grant of its own, still sees the mask
      const without = await view('SUPER_ADMIN', s.id);
      expect(without.body['masked']).toBe(true);
      expect(without.body).not.toHaveProperty('grant_remaining_ms');
      expect(auditText('APPLICANT_360_VIEWED', s.id)).toContain('"unmasked": true');
      const grantAudit = auditText('BREAK_GLASS_APPLICANT_PII', s.id);
      for (const pii of [M3_NAME, M3_EMAIL_LOCAL, '+9945', '2006-05']) expect(grantAudit).not.toContain(pii);
      expect(grantAudit).toContain(String(res.body['grant_id']));
      expect(grantCount(o.id, 'APPLICANT_PII')).toBe(1);
    });

    it('a grant older than 300 s lifts nothing: the 360 view is masked again (the database clock decides)', async () => {
      const s = fx.student();
      expect(
        (
          await h.signed(
            'OPS_MANAGER',
            'POST',
            `${base}/applicants/${s.id}/pii-reveal`,
            'BREAK_GLASS_APPLICANT_PII',
            reveal(s.id),
          )
        ).status,
      ).toBe(201);
      expect((await view('OPS_MANAGER', s.id)).body['masked']).toBe(false);
      fx.ageGrants(h.admin('OPS_MANAGER').id, 301);
      expect((await view('OPS_MANAGER', s.id)).body['masked']).toBe(true);
    });

    it('STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST cannot ask for a reveal (the role gate; STUDENT_SUPPORT can never hold a grant: lock L3)', async () => {
      const s = fx.student();
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const) {
        const res = await h.signed(
          role,
          'POST',
          `${base}/applicants/${s.id}/pii-reveal`,
          'BREAK_GLASS_APPLICANT_PII',
          reveal(s.id),
        );
        expect(res.status, role).toBe(403);
        expect(grantCount(h.admin(role).id, 'APPLICANT_PII')).toBe(0);
      }
    });

    it('control: a signature for ONE applicant sent for ANOTHER is refused (403/400), leaves no grant and the challenge unconsumed', async () => {
      const a = fx.student();
      const b = fx.student();
      const before = grantCount(h.admin('SUPER_ADMIN').id, 'APPLICANT_PII');
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${b.id}/pii-reveal`,
        'BREAK_GLASS_APPLICANT_PII',
        reveal(a.id),
      );
      expect([400, 403]).toContain(res.status);
      expect(grantCount(h.admin('SUPER_ADMIN').id, 'APPLICANT_PII')).toBe(before);
      expect(unconsumed(h.admin('SUPER_ADMIN').id, 'BREAK_GLASS_APPLICANT_PII')).toBeGreaterThan(0);
      // the same body signed for a payload that is not the one sent: the assertion hash differs
      const tampered = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${a.id}/pii-reveal`,
        'BREAK_GLASS_APPLICANT_PII',
        reveal(a.id),
        reveal(a.id, { reason: `${reason} (edited after signing)` }),
      );
      expect(tampered.status).toBe(403);
      expect(grantCount(h.admin('SUPER_ADMIN').id, 'APPLICANT_PII')).toBe(before);
    });

    it('an unknown applicant is 404 and a reason under 20 characters never reaches a challenge', async () => {
      const ghost = randomUUID();
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${ghost}/pii-reveal`,
        'BREAK_GLASS_APPLICANT_PII',
        reveal(ghost),
      );
      expect(res.status).toBe(404);
      const s = fx.student();
      const short = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${s.id}/pii-reveal`,
        'BREAK_GLASS_APPLICANT_PII',
        reveal(s.id, { reason: 'too short' }),
      );
      expect(short.status).toBe(422);
    });
  });

  describe('[RBAC IT 8 route half] narrowing the break-glass capability revokes the live grant and the 360 view is masked again', () => {
    it('OPS_MANAGER holds a grant and reads unmasked; SUPER_ADMIN removes OPS_MANAGER from BREAK_GLASS_APPLICANT_PII; the grant is revoked in the database and the next 360 view of OPS_MANAGER is masked', async () => {
      const s = fx.student();
      const o = h.admin('OPS_MANAGER');
      expect(
        (
          await h.signed(
            'OPS_MANAGER',
            'POST',
            `${base}/applicants/${s.id}/pii-reveal`,
            'BREAK_GLASS_APPLICANT_PII',
            reveal(s.id),
          )
        ).status,
      ).toBe(201);
      expect((await view('OPS_MANAGER', s.id)).body['masked']).toBe(false);
      const version = Number(
        q(`SELECT version FROM ops.role_permission WHERE capability = 'BREAK_GLASS_APPLICANT_PII'`),
      );
      const narrow = await h.signed(
        'SUPER_ADMIN',
        'PUT',
        `${base}/role-permissions/BREAK_GLASS_APPLICANT_PII`,
        'ROLE_PERMISSION_SET',
        {
          capability: 'BREAK_GLASS_APPLICANT_PII',
          roles: ['SUPER_ADMIN'],
          expected_version: version,
          reason: 'only the founders may unmask a student for now',
        },
      );
      expect(narrow.status, JSON.stringify(narrow.body)).toBe(200);
      expect(
        q(
          `SELECT count(*) FROM ops.break_glass_grant WHERE admin_user_id = '${o.id}' AND revoked_at IS NULL AND applicant_id = '${s.id}'`,
        ),
      ).toBe('0');
      const masked = await view('OPS_MANAGER', s.id);
      expect(masked.status).toBe(200);
      expect(masked.body['masked']).toBe(true);
      expect(JSON.stringify(masked.body)).not.toContain(M3_NAME);
      const again = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/applicants/${s.id}/pii-reveal`,
        'BREAK_GLASS_APPLICANT_PII',
        reveal(s.id),
      );
      expect(again.status).toBe(403);
      restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    });
  });

  describe('POST|GET /documents/:docId/break-glass (BREAK_GLASS_DOCUMENT, DOCUMENT_BREAK_GLASS_READ)', () => {
    const setup = (code: string): { applicant: string; doc: string } => {
      const s = fx.student();
      const group = fx.slotGroup(s.id, code);
      return { applicant: s.id, doc: fx.document(s.id, group) };
    };

    it('without a grant the read is 403 BREAK_GLASS_REQUIRED (even for a document that does not exist: nothing leaks); with one it returns the facts and a link that outlives neither the grant nor 60 s', async () => {
      const { doc } = setup('TRANSCRIPT_OF_RECORDS');
      const none = await h.get('OPS_MANAGER', `${base}/documents/${doc}/break-glass`);
      expect([none.status, none.body['code']]).toEqual([403, 'BREAK_GLASS_REQUIRED']);
      expect((await h.get('OPS_MANAGER', `${base}/documents/${randomUUID()}/break-glass`)).body['code']).toBe(
        'BREAK_GLASS_REQUIRED',
      );
      const opened = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${doc}/break-glass`,
        'BREAK_GLASS_DOCUMENT',
        openDoc(doc),
      );
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      links.length = 0;
      const read = await h.get('OPS_MANAGER', `${base}/documents/${doc}/break-glass`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      expect(read.body).toMatchObject({
        document_id: doc,
        validation_status: 'NEEDS_HUMAN_GLANCE',
        art9: false,
      });
      expect(String(read.body['download_url'])).toContain(`doc/${doc}/c`);
      expect(links).toHaveLength(1);
      expect(links[0]).toMatchObject({
        key: `doc/${doc}/c`,
        mime: 'application/pdf',
        filename: `document-${doc}.pdf`,
      });
      // the grant has its full 300 s left, so the link is capped at 60
      expect(links[0]?.ttlSeconds).toBe(60);
      // the audit rows say that a document was read, never what it holds nor where it lives
      const audit = auditText('BREAK_GLASS_DOCUMENT_READ', doc);
      expect(audit).toContain('"link_issued": true');
      expect(audit).not.toContain(`doc/${doc}`);
    });

    it("a grant at 301 s is BREAK_GLASS_REQUIRED again, and another admin's grant is not mine", async () => {
      const { doc } = setup('TRANSCRIPT_OF_RECORDS');
      expect(
        (
          await h.signed(
            'OPS_MANAGER',
            'POST',
            `${base}/documents/${doc}/break-glass`,
            'BREAK_GLASS_DOCUMENT',
            openDoc(doc),
          )
        ).status,
      ).toBe(201);
      expect((await h.get('OPS_MANAGER', `${base}/documents/${doc}/break-glass`)).status).toBe(200);
      expect((await h.get('SUPER_ADMIN', `${base}/documents/${doc}/break-glass`)).body['code']).toBe(
        'BREAK_GLASS_REQUIRED',
      );
      fx.ageGrants(h.admin('OPS_MANAGER').id, 301);
      const late = await h.get('OPS_MANAGER', `${base}/documents/${doc}/break-glass`);
      expect([late.status, late.body['code']]).toEqual([403, 'BREAK_GLASS_REQUIRED']);
    });

    it('a grant with 30 s left gives a link of at most 30 s; with less than 5 s left no link is issued and the read is 403 BREAK_GLASS_REQUIRED', async () => {
      const { doc } = setup('TRANSCRIPT_OF_RECORDS');
      expect(
        (
          await h.signed(
            'OPS_MANAGER',
            'POST',
            `${base}/documents/${doc}/break-glass`,
            'BREAK_GLASS_DOCUMENT',
            openDoc(doc),
          )
        ).status,
      ).toBe(201);
      fx.ageGrants(h.admin('OPS_MANAGER').id, 270);
      links.length = 0;
      expect((await h.get('OPS_MANAGER', `${base}/documents/${doc}/break-glass`)).status).toBe(200);
      expect(links[0]?.ttlSeconds).toBeGreaterThanOrEqual(5);
      expect(links[0]?.ttlSeconds).toBeLessThanOrEqual(30);
      fx.ageGrants(h.admin('OPS_MANAGER').id, 27);
      links.length = 0;
      const late = await h.get('OPS_MANAGER', `${base}/documents/${doc}/break-glass`);
      expect([late.status, late.body['code']]).toEqual([403, 'BREAK_GLASS_REQUIRED']);
      expect(links).toHaveLength(0);
    });

    it('a GDPR Art. 9 document is readable under a grant by OPS_MANAGER and SUPER_ADMIN (lock L3), flagged art9', async () => {
      const { doc } = setup('MEDICAL_CERTIFICATE');
      for (const role of ['OPS_MANAGER', 'SUPER_ADMIN'] as const) {
        expect(
          (
            await h.signed(
              role,
              'POST',
              `${base}/documents/${doc}/break-glass`,
              'BREAK_GLASS_DOCUMENT',
              openDoc(doc),
            )
          ).status,
        ).toBe(201);
        const read = await h.get(role, `${base}/documents/${doc}/break-glass`);
        expect(read.status).toBe(200);
        expect(read.body['art9']).toBe(true);
      }
    });

    it('STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST may neither open nor read a document grant (role gate)', async () => {
      const { doc } = setup('MEDICAL_CERTIFICATE');
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const) {
        const open = await h.signed(
          role,
          'POST',
          `${base}/documents/${doc}/break-glass`,
          'BREAK_GLASS_DOCUMENT',
          openDoc(doc),
        );
        expect(open.status, role).toBe(403);
        expect((await h.get(role, `${base}/documents/${doc}/break-glass`)).status, role).toBe(403);
        expect(grantCount(h.admin(role).id, 'DOCUMENT')).toBe(0);
      }
    });

    it('control: a signature for ONE document sent for ANOTHER is refused and leaves no grant; an unknown document is 404', async () => {
      const a = setup('TRANSCRIPT_OF_RECORDS');
      const b = setup('TRANSCRIPT_OF_RECORDS');
      const before = grantCount(h.admin('SUPER_ADMIN').id, 'DOCUMENT');
      const res = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/documents/${b.doc}/break-glass`,
        'BREAK_GLASS_DOCUMENT',
        openDoc(a.doc),
      );
      expect([400, 403]).toContain(res.status);
      const tampered = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/documents/${a.doc}/break-glass`,
        'BREAK_GLASS_DOCUMENT',
        openDoc(a.doc),
        openDoc(a.doc, { reason: `${reason} (edited)` }),
      );
      expect(tampered.status).toBe(403);
      expect(grantCount(h.admin('SUPER_ADMIN').id, 'DOCUMENT')).toBe(before);
      const ghost = randomUUID();
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/documents/${ghost}/break-glass`,
            'BREAK_GLASS_DOCUMENT',
            openDoc(ghost),
          )
        ).status,
      ).toBe(404);
    });
  });
});
