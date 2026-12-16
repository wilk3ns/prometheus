import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { adminSql } from '@prometheus/db/testing';
import { auditCountOf, auditText, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { M3_EMAIL_LOCAL, M3_NAME, M3Fixtures } from './support/m3-fixtures.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { restoreRolePermissions } from './support/step-up-it.js';
import { IT_RECIPIENT_HASHER } from './support/ops-api-it.js';
import { RefusalCounters } from '../src/modules/admin/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';

/**
 * [T6-M-C3][P4 item 1][ENG-T6 section 6 M3, docs/08 Module 3, architect RBAC-MATRIX 2c][guardrails: G8 doc override and profile correction are step-ups bound to their target, lock L3
 * (Art. 9: S and O only; a Student Support attempt is a 403 and a metric), a staff message exists only inside a takeover, zero-PII audit rows]
 * the manual document override, the staff message and the profile correction over the REAL database as `ops_api_server`.
 */
describe('[T6-M-C3][M3] POST /documents/:docId/override, /applicants/:id/messages, /applicants/:id/profile-correction', () => {
  let h: RouteHarness;
  let clock: string;
  const fx = new M3Fixtures();
  const base = '/api/v1/admin';
  const q = (text: string): string => adminSql(text);
  const reason = 'the glance shows a clean transcript: the model withheld it on framing alone';

  const override = (docId: string, decision: 'APPROVE' | 'REJECT' = 'APPROVE'): Record<string, unknown> => ({
    document_id: docId,
    decision,
    reason,
  });
  const docRow = (id: string): string =>
    q(
      `SELECT validation_status || '|' || (clean_blob IS NOT NULL) || '|' || coalesce(report_json ->> 'ops_override', '-') || '|' || coalesce(report_json -> 'reason_codes' ->> 0, '-') FROM vault.document WHERE id = '${id}'`,
    );
  const unconsumed = (adminId: string, action: string): number =>
    Number(
      q(
        `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE admin_user_id = '${adminId}' AND action_type = '${action}' AND consumed_at IS NULL`,
      ),
    );
  /** A student with one application whose only mandatory item waits for the document. */
  const scenario = (code = 'TRANSCRIPT_OF_RECORDS') => {
    const s = fx.student();
    const group = fx.slotGroup(s.id, code);
    const doc = fx.document(s.id, group);
    const app = fx.application(s.id);
    const item = fx.checklistItem(app.id, group, { code });
    return { s, group, doc, app, item };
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

  describe('POST /documents/:docId/override (DOC_OVERRIDE, row policy ART9_MEDICAL_SUPER_OPS)', () => {
    it('STUDENT_SUPPORT approves a document the pipeline parked: it is VALIDATED, its checklist item VALIDATED, the application READY_TO_SUBMIT; the audit row holds no student data', async () => {
      const { s, doc, app, item } = scenario();
      const res = await h.signed(
        'STUDENT_SUPPORT',
        'POST',
        `${base}/documents/${doc}/override`,
        'DOC_OVERRIDE',
        override(doc),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ document_id: doc, status: 'VALIDATED', checklist_validated: 1 });
      expect(docRow(doc)).toBe('VALIDATED|true|APPROVED|-');
      expect(
        q(`SELECT status || '|' || linked_document_id FROM apps.checklist_item WHERE id = '${item}'`),
      ).toBe(`VALIDATED|${doc}`);
      expect(q(`SELECT status FROM apps.application WHERE id = '${app.id}'`)).toBe('READY_TO_SUBMIT');
      const audit = auditText('DOC_OVERRIDE_APPROVED', doc);
      for (const pii of [M3_NAME, M3_EMAIL_LOCAL, s.id, `doc/${doc}`]) expect(audit).not.toContain(pii);
      expect(audit).toContain('"validation_status": "VALIDATED"');
      expect(
        q(
          `SELECT (a.step_up_challenge_sha256 IS NOT NULL)::text FROM ops.admin_audit_log a WHERE a.action = 'DOC_OVERRIDE_APPROVED' AND a.target_id = '${doc}'`,
        ),
      ).toBe('true');
    });

    it('OPS_MANAGER rejects one: REJECTED, no object left behind, the checklist stays open', async () => {
      const { doc, app, item } = scenario();
      const res = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${doc}/override`,
        'DOC_OVERRIDE',
        override(doc, 'REJECT'),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body['status']).toBe('REJECTED');
      expect(docRow(doc)).toBe('REJECTED|false|REJECTED|PREVIEW_WITHHELD_FRAMING');
      expect(q(`SELECT status FROM apps.checklist_item WHERE id = '${item}'`)).toBe('MISSING');
      expect(q(`SELECT status FROM apps.application WHERE id = '${app.id}'`)).toBe('COLLECTING_DOCS');
    });

    it('[M-8][Art. 9 fails closed] a document whose requirement code the registry cannot classify is locked like health data: STUDENT_SUPPORT is 403 ART9_MEDICAL_LOCK, OPS_MANAGER 200 (the failing control is a classified, non-medical code, which STUDENT_SUPPORT may override)', async () => {
      const unknown = scenario('ZZ_UNREGISTERED_SAMPLE');
      const refused = await h.signed(
        'STUDENT_SUPPORT',
        'POST',
        `${base}/documents/${unknown.doc}/override`,
        'DOC_OVERRIDE',
        override(unknown.doc),
      );
      expect([refused.status, refused.body['detail']]).toEqual([403, 'ART9_MEDICAL_LOCK']);
      expect(docRow(unknown.doc)).toBe('NEEDS_HUMAN_GLANCE|true|-|PREVIEW_WITHHELD_FRAMING');
      const plain = scenario();
      expect(
        (
          await h.signed(
            'STUDENT_SUPPORT',
            'POST',
            `${base}/documents/${plain.doc}/override`,
            'DOC_OVERRIDE',
            override(plain.doc),
          )
        ).status,
      ).toBe(200);
      // T8 P8a (0035): OPS_MANAGER used to be 200 here. The database now holds the same lock: an unclassified code is Art. 9 until classified, so even OPS_MANAGER needs the live break-glass
      // grant (and an active consent, which a non-health upload never records). The refusal is 403 with its own code, the document is unchanged and the signature stays unconsumed.
      const stillLocked = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${unknown.doc}/override`,
        'DOC_OVERRIDE',
        override(unknown.doc),
      );
      expect([stillLocked.status, stillLocked.body['detail']]).toEqual([403, 'ART9_BREAK_GLASS_REQUIRED']);
      expect(docRow(unknown.doc)).toBe('NEEDS_HUMAN_GLANCE|true|-|PREVIEW_WITHHELD_FRAMING');
    });

    it('[Art. 9] STUDENT_SUPPORT on a medical document is 403 ART9_MEDICAL_LOCK, counted as BREAK_GLASS_ART9_DENIED, changes nothing and leaves the signature unconsumed; OPS_MANAGER on the same document is 200', async () => {
      const { doc } = scenario('MEDICAL_CERTIFICATE');
      const denied = h.it$.events.filter((e) => e.kind === 'BREAK_GLASS_ART9_DENIED').length;
      const ss = h.admin('STUDENT_SUPPORT');
      const refused = await h.signed(
        'STUDENT_SUPPORT',
        'POST',
        `${base}/documents/${doc}/override`,
        'DOC_OVERRIDE',
        override(doc),
      );
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body['detail']).toBe('ART9_MEDICAL_LOCK');
      const art9 = h.it$.events.filter((e) => e.kind === 'BREAK_GLASS_ART9_DENIED');
      expect(art9).toHaveLength(denied + 1);
      // the event is the one the A-9 / L-5 counter counts: fed to it, it stands at one and raises no spike
      const counters = new RefusalCounters(
        { record: () => undefined },
        new TicketIncidentSink(h.it$.db, createUuidV7Generator(systemClock)),
        () => Date.now(),
        () => undefined,
      );
      for (const e of art9.slice(-1)) counters.record(e);
      expect(counters.snapshot().BREAK_GLASS_ART9_DENIED).toBe(1);
      expect(docRow(doc)).toBe('NEEDS_HUMAN_GLANCE|true|-|PREVIEW_WITHHELD_FRAMING');
      expect(unconsumed(ss.id, 'DOC_OVERRIDE')).toBeGreaterThan(0);
      expect(auditCountOf('DOC_OVERRIDE_APPROVED', doc)).toBe(0);
      // T8 P8a (0035): OPS_MANAGER used to be 200 here on the role alone. The database now also demands a live DOCUMENT break-glass grant and an active consent (art9-lock.it.ts proves each wall);
      // here the happy path is the full set: the consent of the upload, then the grant, then the override.
      const { applicantId, groupId } = {
        applicantId: q(`SELECT applicant_id FROM vault.document WHERE id = '${doc}'`),
        groupId: q(`SELECT slot_group_id FROM vault.document WHERE id = '${doc}'`),
      };
      q(
        `SET session_replication_role = replica;
         INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
         VALUES ('${randomUUID()}', '${applicantId}', 'ART9_HEALTH_UPLOAD', true, 'it.synthetic.consent.copy', '${'c'.repeat(64)}', 'az', '${doc}', '${groupId}')`,
      );
      const bare = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${doc}/override`,
        'DOC_OVERRIDE',
        override(doc),
      );
      expect([bare.status, bare.body['detail']]).toEqual([403, 'ART9_BREAK_GLASS_REQUIRED']);
      const opened = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${doc}/break-glass`,
        'BREAK_GLASS_DOCUMENT',
        { document_id: doc, reason: 'the student asked us to read the medical certificate on the call' },
      );
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const ok = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${doc}/override`,
        'DOC_OVERRIDE',
        override(doc),
      );
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(h.it$.events.filter((e) => e.kind === 'BREAK_GLASS_ART9_DENIED')).toHaveLength(denied + 1);
      // control: the same refusal is NOT raised for a document that is not Art. 9
      const plain = scenario();
      expect(
        (
          await h.signed(
            'STUDENT_SUPPORT',
            'POST',
            `${base}/documents/${plain.doc}/override`,
            'DOC_OVERRIDE',
            override(plain.doc),
          )
        ).status,
      ).toBe(200);
    });

    it('WIKI_EDITOR and FINANCE_ANALYST are 403; an unknown document is 404; a document that is not parked (VALIDATED) or has no sanitised object is 409 and unchanged', async () => {
      const { doc, s, group } = scenario();
      for (const role of ['WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect(
          (await h.signed(role, 'POST', `${base}/documents/${doc}/override`, 'DOC_OVERRIDE', override(doc)))
            .status,
        ).toBe(403);
      const ghost = randomUUID();
      expect(
        (
          await h.signed(
            'OPS_MANAGER',
            'POST',
            `${base}/documents/${ghost}/override`,
            'DOC_OVERRIDE',
            override(ghost),
          )
        ).status,
      ).toBe(404);
      const done = fx.document(s.id, group, { status: 'VALIDATED' });
      const second = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${done}/override`,
        'DOC_OVERRIDE',
        override(done, 'REJECT'),
      );
      expect(second.status).toBe(409);
      expect(docRow(done)).toBe('VALIDATED|true|-|PREVIEW_WITHHELD_FRAMING');
      const bare = fx.document(s.id, group, { clean: false });
      const noObject = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${bare}/override`,
        'DOC_OVERRIDE',
        override(bare),
      );
      expect(noObject.status).toBe(409);
      expect(docRow(bare)).toBe('NEEDS_HUMAN_GLANCE|false|-|PREVIEW_WITHHELD_FRAMING');
    });

    it('control: a signature for ONE document or ONE decision sent as another is refused (403/400), the document is unchanged and the challenge is unconsumed', async () => {
      const a = scenario();
      const b = scenario();
      const wrongDoc = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${b.doc}/override`,
        'DOC_OVERRIDE',
        override(a.doc),
      );
      expect([400, 403]).toContain(wrongDoc.status);
      const flipped = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/documents/${a.doc}/override`,
        'DOC_OVERRIDE',
        override(a.doc, 'REJECT'),
        override(a.doc, 'APPROVE'),
      );
      expect(flipped.status).toBe(403);
      expect(docRow(a.doc)).toBe('NEEDS_HUMAN_GLANCE|true|-|PREVIEW_WITHHELD_FRAMING');
      expect(docRow(b.doc)).toBe('NEEDS_HUMAN_GLANCE|true|-|PREVIEW_WITHHELD_FRAMING');
      expect(unconsumed(h.admin('OPS_MANAGER').id, 'DOC_OVERRIDE')).toBeGreaterThan(0);
    });

    it('the database definer is the second wall: called without a step-up consumed in the transaction it raises 42501, and nothing moves', async () => {
      const { doc } = scenario();
      const error =
        await sql`SELECT vault.api_override_document(${h.admin('SUPER_ADMIN').id}::uuid, ${'a'.repeat(64)}::bpchar, ${doc}::uuid, 'APPROVE', 'a reason')`
          .execute(h.it$.db)
          .then(
            () => undefined,
            (e: unknown) => e,
          );
      expect(pgErrorCode(error)).toBe('42501');
      expect(docRow(doc)).toBe('NEEDS_HUMAN_GLANCE|true|-|PREVIEW_WITHHELD_FRAMING');
      // and the ops-api login holds no way around it: a plain UPDATE of the parked document is not what the route does, but the privilege is app_core's (the pipeline); the definer
      // is the only function of this family the ops_api role may execute
      expect(
        q(
          `SELECT has_function_privilege('ops_api', 'vault.api_override_document(uuid, char, uuid, text, text)'::regprocedure, 'EXECUTE')::text`,
        ),
      ).toBe('true');
      expect(
        q(
          `SELECT has_function_privilege('wiki_writer', 'vault.api_override_document(uuid, char, uuid, text, text)'::regprocedure, 'EXECUTE')::text`,
        ),
      ).toBe('false');
    });
  });

  describe('POST /applicants/:applicantId/messages (APPLICANT_MESSAGE_SEND)', () => {
    const send = (
      role: 'STUDENT_SUPPORT' | 'OPS_MANAGER' | 'SUPER_ADMIN' | 'WIKI_EDITOR' | 'FINANCE_ANALYST',
      id: string,
      body: Record<string, unknown>,
    ) => h.post(role, `${base}/applicants/${id}/messages`, body);
    const rows = (id: string): string =>
      q(
        `SELECT coalesce(string_agg(direction || '|' || channel || '|' || content_scrubbed, ';' ORDER BY created_at), 'none') FROM msg.conversation_message WHERE applicant_id = '${id}'`,
      );

    it('while the takeover is ACTIVE a staff reply is stored (201), scrubbed of an IBAN, shown in the 360 timeline and audited without its content; the same client id again is the same message (200)', async () => {
      const s = fx.student();
      fx.thread(s.id, true);
      const clientId = randomUUID();
      const body = {
        client_message_id: clientId,
        content: 'Please send the transcript, not to AZ21NABZ00000000137010001944.',
      };
      const res = await send('STUDENT_SUPPORT', s.id, body);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body['replay']).toBe(false);
      expect(rows(s.id)).toBe('OUTBOUND_HUMAN|OPS_CONSOLE|Please send the transcript, not to [IBAN].');
      const again = await send('STUDENT_SUPPORT', s.id, body);
      expect([again.status, again.body['replay'], again.body['message_id']]).toEqual([
        200,
        true,
        res.body['message_id'],
      ]);
      expect(Number(q(`SELECT count(*) FROM msg.conversation_message WHERE applicant_id = '${s.id}'`))).toBe(
        1,
      );
      const timeline = await h.get('OPS_MANAGER', `${base}/applicants/${s.id}/360`);
      const messages = (
        timeline.body['thread'] as { messages: Array<{ content: string; direction: string }> }
      ).messages;
      expect(messages.map((m) => m.direction)).toEqual(['OUTBOUND_HUMAN']);
      const audit = auditText('APPLICANT_MESSAGE_SENT', s.id);
      for (const leak of ['transcript', 'IBAN', 'AZ21']) expect(audit).not.toContain(leak);
      expect(auditCountOf('APPLICANT_MESSAGE_REPLAY', s.id)).toBe(1);
    });

    it('without a takeover (an inactive thread, or no thread at all) a message is 409 and nothing is written; an unknown applicant is 404', async () => {
      const off = fx.student();
      fx.thread(off.id, false);
      const none = fx.student();
      for (const id of [off.id, none.id]) {
        const res = await send('OPS_MANAGER', id, { client_message_id: randomUUID(), content: 'hello' });
        expect([res.status, res.body['code']], id).toEqual([409, 'STATE_CONFLICT']);
        expect(rows(id)).toBe('none');
      }
      expect(
        (await send('OPS_MANAGER', randomUUID(), { client_message_id: randomUUID(), content: 'hello' }))
          .status,
      ).toBe(404);
    });

    it('the row is the second wall: a direct INSERT of a human message into a thread with no takeover, as the ops-api login, is 42501', async () => {
      const s = fx.student();
      const thread = fx.thread(s.id, false);
      const error =
        await sql`INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
          VALUES (${randomUUID()}::uuid, ${thread}::uuid, ${s.id}::uuid, 'OPS_CONSOLE', 'OUTBOUND_HUMAN', 'x', ${h.admin('OPS_MANAGER').id}::uuid, ${`ops:${randomUUID()}`})`
          .execute(h.it$.db)
          .then(
            () => undefined,
            (e: unknown) => e,
          );
      expect(pgErrorCode(error)).toBe('42501');
      expect(rows(s.id)).toBe('none');
      // control: the same insert while the takeover is active is allowed
      adminSql(
        `UPDATE msg.conversation_thread SET human_takeover_active = true, takeover_started_at = now() WHERE id = '${thread}'`,
      );
      await sql`INSERT INTO msg.conversation_message (id, thread_id, applicant_id, channel, direction, content_scrubbed, admin_user_id, idempotency_key)
          VALUES (${randomUUID()}::uuid, ${thread}::uuid, ${s.id}::uuid, 'OPS_CONSOLE', 'OUTBOUND_HUMAN', 'x', ${h.admin('OPS_MANAGER').id}::uuid, ${`ops:${randomUUID()}`})`.execute(
        h.it$.db,
      );
      expect(rows(s.id)).toBe('OUTBOUND_HUMAN|OPS_CONSOLE|x');
    });

    describe('the Telegram push (architect ruling P4a Q3, docs/08 Module 3 "delivered seamlessly")', () => {
      const outbox = (applicantId: string): string =>
        q(
          `SELECT coalesce(string_agg(channel || '|' || purpose || '|' || recipient_role || '|' || template_key || '|' || locale || '|' || status, ';'), 'none') FROM msg.outbox WHERE applicant_id = '${applicantId}'`,
        );
      const linked = (language = 'en'): { id: string; chat: string } => {
        const s = fx.student();
        // a chat id no other test row holds (the column is unique)
        const chat = String(7_000_000_000 + Math.floor(Math.random() * 1_000_000_000));
        q(
          `UPDATE identity.applicant SET telegram_chat_id = ${chat}, telegram_linked_at = now(), preferred_language = '${language}' WHERE id = '${s.id}'`,
        );
        fx.thread(s.id, true);
        return { id: s.id, chat };
      };

      it('a linked student gets ONE outbox row in the same transaction: TELEGRAM / TRANSACTIONAL, template staff.message, the student locale, a payload that names the message and holds no text, the keyed HMAC of the chat; a replay queues nothing', async () => {
        const { id, chat } = linked('ru');
        const body = { client_message_id: randomUUID(), content: 'Please upload the transcript today.' };
        const res = await send('OPS_MANAGER', id, body);
        expect([res.status, res.body['delivery']], JSON.stringify(res.body)).toEqual([
          201,
          'TELEGRAM_QUEUED',
        ]);
        const messageId = String(res.body['message_id']);
        expect(outbox(id)).toBe('TELEGRAM|TRANSACTIONAL|APPLICANT|staff.message|ru|QUEUED');
        const row = q(
          `SELECT idempotency_key || '|' || payload_json::text || '|' || recipient_hmac FROM msg.outbox WHERE applicant_id = '${id}'`,
        );
        expect(row).toBe(
          `staff-tg:${messageId}|{"conversation_message_id": "${messageId}"}|${IT_RECIPIENT_HASHER.hash(`telegram:${chat}`)}`,
        );
        // no text and no chat id anywhere on the row
        const whole = q(`SELECT o::text FROM msg.outbox o WHERE applicant_id = '${id}'`);
        expect(whole).not.toContain('transcript');
        expect(whole).not.toContain(chat);
        const again = await send('OPS_MANAGER', id, body);
        expect([again.status, again.body['replay'], again.body['delivery']]).toEqual([200, true, null]);
        expect(Number(q(`SELECT count(*) FROM msg.outbox WHERE applicant_id = '${id}'`))).toBe(1);
        // control: a second, different message is a second row
        expect(
          (await send('OPS_MANAGER', id, { client_message_id: randomUUID(), content: 'ok' })).status,
        ).toBe(201);
        expect(Number(q(`SELECT count(*) FROM msg.outbox WHERE applicant_id = '${id}'`))).toBe(2);
      });

      it('an unlinked student, and a linked one whose deletion was requested, get no row: the reply is WEB_ONLY', async () => {
        const unlinked = fx.student();
        fx.thread(unlinked.id, true);
        const res = await send('OPS_MANAGER', unlinked.id, {
          client_message_id: randomUUID(),
          content: 'hi',
        });
        expect([res.status, res.body['delivery']]).toEqual([201, 'WEB_ONLY']);
        expect(outbox(unlinked.id)).toBe('none');
        const leaving = linked();
        q(`UPDATE identity.applicant SET deletion_requested_at = now() WHERE id = '${leaving.id}'`);
        const out = await send('OPS_MANAGER', leaving.id, { client_message_id: randomUUID(), content: 'hi' });
        expect([out.status, out.body['delivery']]).toEqual([201, 'WEB_ONLY']);
        expect(outbox(leaving.id)).toBe('none');
      });

      it('an audit row that cannot be written rolls the message AND the outbox row back (one transaction): 0 and 0; the same request succeeds once the fault is gone', async () => {
        const { id } = linked();
        q(`CREATE OR REPLACE FUNCTION ops.it_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'it: audit refused'; END $$;
           CREATE TRIGGER trg_it_refuse_audit BEFORE INSERT ON ops.admin_audit_log FOR EACH ROW WHEN (NEW.target_id = '${id}') EXECUTE FUNCTION ops.it_refuse_audit()`);
        const body = { client_message_id: randomUUID(), content: 'will not survive' };
        try {
          const failed = await send('OPS_MANAGER', id, body);
          expect(failed.status).toBeGreaterThanOrEqual(500);
        } finally {
          q(`DROP TRIGGER trg_it_refuse_audit ON ops.admin_audit_log; DROP FUNCTION ops.it_refuse_audit()`);
        }
        expect(rows(id)).toBe('none');
        expect(outbox(id)).toBe('none');
        const retry = await send('OPS_MANAGER', id, body);
        expect([retry.status, retry.body['delivery']]).toEqual([201, 'TELEGRAM_QUEUED']);
        expect(Number(q(`SELECT count(*) FROM msg.outbox WHERE applicant_id = '${id}'`))).toBe(1);
      });
    });

    it('WIKI_EDITOR and FINANCE_ANALYST are 403, and a body outside the strict schema is 400', async () => {
      const s = fx.student();
      fx.thread(s.id, true);
      for (const role of ['WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect((await send(role, s.id, { client_message_id: randomUUID(), content: 'hi' })).status).toBe(403);
      for (const bad of [
        {},
        { client_message_id: 'x', content: 'hi' },
        { client_message_id: randomUUID(), content: '' },
        { client_message_id: randomUUID(), content: 'hi', extra: 1 },
      ])
        expect((await send('OPS_MANAGER', s.id, bad)).status).toBe(400);
      expect(rows(s.id)).toBe('none');
    });
  });

  describe('POST /applicants/:applicantId/profile-correction (PROFILE_CORRECTION)', () => {
    const completed = () => {
      const s = fx.student();
      adminSql(
        `UPDATE identity.applicant SET profile_completed_at = now(), status = 'PROFILE_READY' WHERE id = '${s.id}'`,
      );
      return s;
    };
    const payload = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
      applicant_id: id,
      dob: '2005-02-03',
      citizenship_country: 'AZ',
      residence_country: 'GE',
      minor_notice_ack_at: null,
      minor_notice_copy_sha256: null,
      reason: 'the passport shows another birth date than the one typed at sign-up',
      ...over,
    });
    const profile = (id: string): string =>
      q(
        `SELECT dob || '|' || citizenship_country || '|' || residence_country || '|' || profile_version FROM identity.applicant WHERE id = '${id}'`,
      );

    it('OPS_MANAGER corrects a COMPLETED profile (the privileged path): the fields change, the version moves, the audit row holds none of them', async () => {
      const s = completed();
      expect(profile(s.id)).toBe('2006-05-17|AZ|AZ|1');
      const res = await h.signed(
        'OPS_MANAGER',
        'POST',
        `${base}/applicants/${s.id}/profile-correction`,
        'PROFILE_CORRECTION',
        payload(s.id),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ applicant_id: s.id, profile_version: 2 });
      expect(profile(s.id)).toBe('2005-02-03|AZ|GE|2');
      const audit = auditText('PROFILE_CORRECTION', s.id);
      for (const pii of ['2005', '2006', 'GE', M3_EMAIL_LOCAL]) expect(audit).not.toContain(pii);
      expect(audit).toContain('"profile_version": 2');
      // control: the route is the only way: a plain UPDATE of a completed profile's date of birth is refused. T8 0034: was 23514 (the table's own guard, reached through the inherited UPDATE);
      // now 42501, one layer earlier: the login holds no UPDATE on identity.applicant at all
      const error = await sql`UPDATE identity.applicant SET dob = '2001-01-01' WHERE id = ${s.id}::uuid`
        .execute(h.it$.db)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(pgErrorCode(error)).toBe('42501');
    });

    it('[reviewer P2 M-3] LIVE PROOF of the profile guard: with UPDATE(dob) granted to ops_api for this test, a raw UPDATE of a completed profile is still refused by trg_applicant_completion_guard (23514), and with the trigger disabled it goes through', async () => {
      const s = completed();
      const update = sql`UPDATE identity.applicant SET dob = '2001-01-01' WHERE id = ${s.id}::uuid`;
      const run = () =>
        update.execute(h.it$.db).then(
          () => undefined,
          (e: unknown) => e,
        );
      q('GRANT UPDATE (dob) ON identity.applicant TO ops_api');
      try {
        expect(pgErrorCode(await run())).toBe('23514');
        q('ALTER TABLE identity.applicant DISABLE TRIGGER trg_applicant_completion_guard');
        try {
          expect(await run()).toBeUndefined(); // the control: the trigger is what holds once a grant is wrong
          expect(q(`SELECT dob FROM identity.applicant WHERE id = '${s.id}'`)).toBe('2001-01-01');
        } finally {
          q('ALTER TABLE identity.applicant ENABLE TRIGGER trg_applicant_completion_guard');
        }
      } finally {
        q('REVOKE UPDATE (dob) ON identity.applicant FROM ops_api');
      }
      expect(q(`SELECT has_column_privilege('ops_api_server', 'identity.applicant', 'dob', 'UPDATE')`)).toBe(
        'f',
      );
    });

    it('STUDENT_SUPPORT, WIKI_EDITOR and FINANCE_ANALYST are 403; an unknown applicant is 404; a citizenship inside the EU is 400 and rolls the challenge back', async () => {
      const s = completed();
      for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
        expect(
          (
            await h.signed(
              role,
              'POST',
              `${base}/applicants/${s.id}/profile-correction`,
              'PROFILE_CORRECTION',
              payload(s.id),
            )
          ).status,
        ).toBe(403);
      const ghost = randomUUID();
      expect(
        (
          await h.signed(
            'SUPER_ADMIN',
            'POST',
            `${base}/applicants/${ghost}/profile-correction`,
            'PROFILE_CORRECTION',
            payload(ghost),
          )
        ).status,
      ).toBe(404);
      const eu = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${s.id}/profile-correction`,
        'PROFILE_CORRECTION',
        payload(s.id, { citizenship_country: 'DE' }),
      );
      expect(eu.status, JSON.stringify(eu.body)).toBe(400);
      expect(profile(s.id)).toBe('2006-05-17|AZ|AZ|1');
      expect(unconsumed(h.admin('SUPER_ADMIN').id, 'PROFILE_CORRECTION')).toBeGreaterThan(0);
    });

    it('control: a signature for ONE applicant sent for ANOTHER, or edited after signing, is refused and changes nothing', async () => {
      const a = completed();
      const b = completed();
      const wrong = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${b.id}/profile-correction`,
        'PROFILE_CORRECTION',
        payload(a.id),
      );
      expect([400, 403]).toContain(wrong.status);
      const edited = await h.signed(
        'SUPER_ADMIN',
        'POST',
        `${base}/applicants/${a.id}/profile-correction`,
        'PROFILE_CORRECTION',
        payload(a.id),
        payload(a.id, { dob: '1990-01-01' }),
      );
      expect(edited.status).toBe(403);
      expect(profile(a.id)).toBe('2006-05-17|AZ|AZ|1');
      expect(profile(b.id)).toBe('2006-05-17|AZ|AZ|1');
    });
  });
});
