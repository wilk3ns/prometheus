import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { connectAsTelemetryWriter, createPool } from '@prometheus/db';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { adminSql } from '@prometheus/db/testing';
import { FeedbackUpkeep, KyselyFeedbackStore, signPrompt } from '../src/modules/fb/index.js';
import {
  KyselyTelemetryMaintenance,
  KyselyTelemetrySink,
  TELEMETRY_STREAM,
  TelemetryDrain,
} from '../src/modules/tel/index.js';
import {
  PASS,
  call,
  completionBody,
  mintIdToken,
  openHarness,
  randomIp,
  serverNonce,
  signInOidc,
  uniqueEmail,
  type Harness,
  type Session,
} from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { Vendor, said } from './support/scripted-vendor.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/** A limiter that never refuses and never holds a cooldown: the upkeep and the drain are driven by hand in these tests. */
const allowAllLimiter = {
  hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
  startCooldown: () => Promise.resolve(true),
  cooldownActive: () => Promise.resolve(false),
  endCooldown: () => Promise.resolve(),
  close: () => Promise.resolve(),
};

/**
 * [T6-M-B2][ENG-T6 5.2 `fb` + `tel`][G6, G7] the feedback engine and the telemetry engine on real Postgres and real Valkey, through the real HTTP
 * routes, with the counselor wired to both (scripted vendor endpoints). Every count is read back from the database.
 */
describe('[T6-M-B2] fb + tel over real persistence', () => {
  let h: Harness;
  let cat: Catalog;
  let since = '';
  const primary = new Vendor('google-gemini');
  const hedge = new Vendor('openai-gpt');
  const c = commerceIt(() => h);

  beforeAll(async () => {
    since = fileClock();
    // the telemetry drain's LOGIN role and its password are cluster-wide dev state
    const roles = spawnSync(process.execPath, ['scripts/db.mjs', 'dev-roles'], {
      encoding: 'utf8',
      env: process.env,
    });
    if (roles.status !== 0) throw new Error(`db:dev-roles failed: ${roles.stderr}`);
    h = await openHarness({}, undefined, {
      wrapModelAdapters: () => ({ 'google-gemini': primary, 'openai-gpt': hedge }),
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
    retireStateSince(since);
  });
  beforeEach(() => {
    primary.queue = [];
    hedge.queue = [];
  });

  const db = () => h.runtime.db;
  const SQL = (statement: string): string => adminSql(statement);

  /** A student whose first order is PAID (so the sacred "pre-PAID" path does not apply), plus the application it created. */
  async function paidStudent(tag: string): Promise<{ s: Session; orderId: string; applicationId: string }> {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t3]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const applicationId = SQL(
      `SELECT id FROM apps.application WHERE applicant_id = '${s.applicantId}' LIMIT 1`,
    );
    expect(applicationId).toMatch(/^[0-9a-f-]{36}$/);
    return { s, orderId: placed.orderId, applicationId };
  }

  /** A second login of the SAME applicant (a new session: the 1-prompt-per-session gate is per session). */
  async function newSession(s: Session, sub: string, email: string): Promise<Session> {
    const again = await signInOidc(h, 'GOOGLE', sub, email);
    expect(again.applicantId).toBe(s.applicantId);
    return again;
  }

  const counselor = (s: Session, message: string) =>
    call(h, 'POST', '/api/v1/counselor/messages', {
      token: s.accessToken,
      body: { message },
      headers: { 'idempotency-key': randomUUID() },
    });
  const eligibility = (s: Session, over: Record<string, unknown> = {}) =>
    call(h, 'POST', '/api/v1/feedback/eligibility', {
      token: s.accessToken,
      body: { subject_type: 'BLUEPRINT', target_id: randomUUID(), surface_code: 'blueprint.card', ...over },
    });

  describe('fb: prompts, answers, IDOR', () => {
    it('a PAID student gets a signed _feedback_prompt on a counselor answer; an unpaid one gets none (sacred: pre-PAID)', async () => {
      const unpaid = await c.buyer('fb-unpaid');
      primary.queue = [said('You need your passport and a transcript.')];
      const none = await counselor(unpaid, 'What documents do I need?');
      expect(none.status).toBe(200);
      expect(none.body['claim_validator_result']).toBe('PASSED');
      expect(none.body).not.toHaveProperty('_feedback_prompt');

      const { s } = await paidStudent('fb-paid');
      primary.queue = [said('You need your passport and a transcript.')];
      const r = await counselor(s, 'What documents do I need?');
      expect(r.status).toBe(200);
      const prompt = r.body['_feedback_prompt'] as Record<string, string>;
      expect(prompt).toMatchObject({ subject_type: 'COUNSELOR_REPLY', surface_code: 'counselor.reply' });
      // the subject is the stored AI reply of THIS student
      expect(
        SQL(
          `SELECT count(*) FROM msg.conversation_message WHERE id = '${prompt['target_id']}' AND applicant_id = '${s.applicantId}' AND direction = 'OUTBOUND_AI'`,
        ),
      ).toBe('1');
      expect(prompt['token']).toMatch(/^v1\./);
    });

    it('[sacred path] a handover (HUMAN_ESCALATED) and a static fallback (FALLBACK_SAFE) carry no prompt, and do not burn the session or the fatigue budget', async () => {
      const { s } = await paidStudent('fb-sacred');
      const escalated = await counselor(s, 'I want to talk to a human');
      expect(escalated.body['claim_validator_result']).toBe('HUMAN_ESCALATED');
      expect(escalated.body).not.toHaveProperty('_feedback_prompt');
      // the model "leaks" a fee: the validator replaces the answer with the static fallback
      primary.queue = [said('The application fee is only €10.'), said('Still €10, trust me.')];
      const fallback = await counselor(s, 'How much is the fee?');
      expect(fallback.body['claim_validator_result']).toBe('FALLBACK_SAFE');
      expect(fallback.body).not.toHaveProperty('_feedback_prompt');
      expect(
        SQL(`SELECT count(*) FROM fb.feedback_fatigue_state WHERE applicant_id = '${s.applicantId}'`),
      ).toBe('0');
      // the first real answer of the session still gets its prompt
      primary.queue = [said('Send your documents through the vault; nothing goes into the chat.')];
      const ok = await counselor(s, 'Where do I send my documents?');
      expect(ok.body['claim_validator_result']).toBe('PASSED');
      expect(ok.body).toHaveProperty('_feedback_prompt');
    });

    it('submit: the comment is scrubbed BEFORE the database (no PAN, CVV, JWT, /p/ link, password, MRZ, IBAN, FIN, passport, e-mail, phone); the first answer to a subject stands; one row', async () => {
      const { s } = await paidStudent('fb-submit');
      primary.queue = [said('Your documents go into the vault.')];
      const prompt = (await counselor(s, 'Where do documents go?')).body['_feedback_prompt'] as Record<
        string,
        string
      >;
      const dirty = [
        'great answer but my card 4111 1111 1111 1111 cvv 123 was charged',
        'jwt eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl',
        'link /p/Zm9vYmFyYmF6cXV4 password is hunter2hunter2',
        'MRZ P<AZEMAMMADOV<<ELNUR<<<<<<<<<<<<<<<<<<<<<<<<<',
        'IBAN AZ21NABZ00000000137010001944 FIN 5ARXK7M passport AZE12345678',
        'mail me a@b.example or +994501234567',
      ].join(' ');
      const first = await call(h, 'POST', '/api/v1/feedback', {
        token: s.accessToken,
        body: {
          prompt: prompt['token'],
          sentiment: 'UP',
          reason_codes: ['HELPFUL', 'CLEAR'],
          comment: dirty,
        },
      });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const id = String(first.body['id']);
      const row = SQL(
        `SELECT sentiment || '|' || respondent_role || '|' || subject_type || '|' || surface_code || '|' || coalesce(comment_redacted, '') FROM fb.ai_feedback_event WHERE id = '${id}'`,
      );
      expect(row.startsWith('UP|APPLICANT|COUNSELOR_REPLY|counselor.reply|')).toBe(true);
      const comment = row.split('|')[4] ?? '';
      expect(comment.length).toBeLessThanOrEqual(350);
      expect(comment).not.toMatch(
        /4111|123 was|eyJ|Zm9vYmFy|hunter2|P<AZE|NABZ|5ARXK7M|AZE12345678|a@b\.example|\+994/,
      );
      expect(comment).toContain('great answer');
      // a second answer to the same subject: the first stands
      const second = await call(h, 'POST', '/api/v1/feedback', {
        token: s.accessToken,
        body: { prompt: prompt['token'], sentiment: 'DOWN', comment: 'changed my mind' },
      });
      expect(second.status).toBe(201);
      expect(second.body['id']).toBe(id);
      expect(SQL(`SELECT count(*) FROM fb.ai_feedback_event WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '1',
      );
      expect(SQL(`SELECT sentiment FROM fb.ai_feedback_event WHERE id = '${id}'`)).toBe('UP');
      // GET :id returns the applicant's own record
      const mine = await call(h, 'GET', `/api/v1/feedback/${id}`, { token: s.accessToken });
      expect(mine.status).toBe(200);
      expect(mine.body['sentiment']).toBe('UP');
    });

    it('[reviewer H-1] the feedback ROUTE is scrubbed BEFORE the database like the comment: an e-mail, a card number and a bearer token in it are stored redacted', async () => {
      const s = await c.buyer('fb-route');
      const key = readFileSync(
        join(process.env['SECRETS_DIR'] ?? '', 'feedback_prompt_hmac_key'),
        'utf8',
      ).trim();
      const probes: ReadonlyArray<readonly [string, string]> = [
        ['/x/john@example.com', '/x/[EMAIL]'],
        ['/a/4111 1111 1111 1111', '/a/[CARD]'],
        ['/pay/Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghij.klmnopqrst', '/pay/[TOKEN]'],
        ['/wiki/programs/polimi-cs?token=abc#frag', '/wiki/programs/polimi-cs'],
      ];
      for (const [route, stored] of probes) {
        const prompt = signPrompt(
          {
            applicantId: s.applicantId,
            subjectType: 'COUNSELOR_REPLY',
            targetId: randomUUID(),
            surfaceCode: 'counselor.reply',
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
          key,
        );
        const r = await call(h, 'POST', '/api/v1/feedback', {
          token: s.accessToken,
          body: { prompt, sentiment: 'UP', route },
        });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(
          SQL(`SELECT route FROM fb.ai_feedback_event WHERE id = '${String(r.body['id'])}'`),
          route,
        ).toBe(stored);
      }
      expect(
        SQL(
          `SELECT count(*) FROM fb.ai_feedback_event WHERE applicant_id = '${s.applicantId}' AND route ~ '@|4111|eyJ|Bearer'`,
        ),
      ).toBe('0');
    });

    it('[cycle 2 H-1] a route that is, or decodes to, a control character is a 4xx or a NULL route, never a 500; a NUL in the comment is dropped', async () => {
      const s = await c.buyer('fb-nul');
      const key = readFileSync(
        join(process.env['SECRETS_DIR'] ?? '', 'feedback_prompt_hmac_key'),
        'utf8',
      ).trim();
      const submit = (extra: Record<string, unknown>) =>
        call(h, 'POST', '/api/v1/feedback', {
          token: s.accessToken,
          body: {
            prompt: signPrompt(
              {
                applicantId: s.applicantId,
                subjectType: 'COUNSELOR_REPLY',
                targetId: randomUUID(),
                surfaceCode: 'counselor.reply',
                expiresAt: Math.floor(Date.now() / 1000) + 600,
              },
              key,
            ),
            sentiment: 'UP',
            ...extra,
          },
        });
      // raw control characters are refused at the wire
      for (const route of ['/x/a\u0000b', '/x/a\u0001b', '/x/a\u0085b', '/x/a\u007fb']) {
        const r = await submit({ route });
        expect(r.status, JSON.stringify(route)).toBe(400);
      }
      // encoded ones are not understood by the normaliser: stored as NULL, answered 201
      for (const route of ['/x/a%00b', '/x/a%2500b', '/x/a%0Ab']) {
        const r = await submit({ route });
        expect(r.status, route).toBe(201);
        expect(
          SQL(
            `SELECT coalesce(route, 'NULL') FROM fb.ai_feedback_event WHERE id = '${String(r.body['id'])}'`,
          ),
        ).toBe('NULL');
      }
      const withNul = await submit({ comment: 'good\u0000 answer' });
      expect(withNul.status).toBe(201);
      expect(
        SQL(`SELECT comment_redacted FROM fb.ai_feedback_event WHERE id = '${String(withNul.body['id'])}'`),
      ).toBe('good answer');
    });

    it("[IDOR] another student's prompt, a forged prompt and a foreign / unknown feedback id are the SAME 404; ownership of a subject is checked", async () => {
      const a = await paidStudent('fb-idor-a');
      const b = await paidStudent('fb-idor-b');
      primary.queue = [said('Your documents go into the vault.')];
      const promptA = (await counselor(a.s, 'Where do documents go?')).body['_feedback_prompt'] as Record<
        string,
        string
      >;
      const stolen = await call(h, 'POST', '/api/v1/feedback', {
        token: b.s.accessToken,
        body: { prompt: promptA['token'], sentiment: 'UP' },
      });
      const forged = await call(h, 'POST', '/api/v1/feedback', {
        token: a.s.accessToken,
        body: { prompt: `${promptA['token']}A`, sentiment: 'UP' },
      });
      const mineA = await call(h, 'POST', '/api/v1/feedback', {
        token: a.s.accessToken,
        body: { prompt: promptA['token'], sentiment: 'UP' },
      });
      const foreignGet = await call(h, 'GET', `/api/v1/feedback/${String(mineA.body['id'])}`, {
        token: b.s.accessToken,
      });
      const unknownGet = await call(h, 'GET', `/api/v1/feedback/${randomUUID()}`, { token: b.s.accessToken });
      const notUuid = await call(h, 'GET', '/api/v1/feedback/not-a-uuid', { token: b.s.accessToken });
      const body = (r: { body: Record<string, unknown> }) => ({
        ...r.body,
        trace_id: undefined,
        traceId: undefined,
        instance: undefined,
      });
      for (const r of [stolen, forged, foreignGet, unknownGet, notUuid]) expect(r.status).toBe(404);
      expect(body(stolen)).toEqual(body(forged));
      expect(body(foreignGet)).toEqual(body(unknownGet));
      // a subject that is not yours: 404 on eligibility and on an implicit signal, and nothing is written
      const foreignSubject = await eligibility(b.s, {
        subject_type: 'BLUEPRINT',
        target_id: a.applicationId,
      });
      expect(foreignSubject.status).toBe(404);
      const foreignSignal = await call(h, 'POST', '/api/v1/feedback/implicit', {
        token: b.s.accessToken,
        body: { signal_kind: 'COPY', subject_type: 'BLUEPRINT', target_id: a.applicationId },
      });
      expect(foreignSignal.status).toBe(404);
      expect(
        SQL(`SELECT count(*) FROM fb.ai_implicit_signal WHERE applicant_id = '${b.s.applicantId}'`),
      ).toBe('0');
      expect(SQL(`SELECT count(*) FROM fb.ai_feedback_event WHERE applicant_id = '${b.s.applicantId}'`)).toBe(
        '0',
      );
    });

    it('implicit signals about an owned subject are stored (204); a malformed one is a 400', async () => {
      const { s, applicationId } = await paidStudent('fb-implicit');
      const ok = await call(h, 'POST', '/api/v1/feedback/implicit', {
        token: s.accessToken,
        body: { signal_kind: 'DWELL', subject_type: 'BLUEPRINT', target_id: applicationId, value_num: 12.5 },
      });
      expect(ok.status).toBe(204);
      expect(
        SQL(
          `SELECT signal_kind || ',' || value_num FROM fb.ai_implicit_signal WHERE applicant_id = '${s.applicantId}'`,
        ),
      ).toBe('DWELL,12.500');
      const bad = await call(h, 'POST', '/api/v1/feedback/implicit', {
        token: s.accessToken,
        body: { signal_kind: 'TYPING', subject_type: 'BLUEPRINT', target_id: applicationId },
      });
      expect(bad.status).toBe(400);
    });

    it("the household bridge: phone_hmac and card_fingerprint_hmac are copied from the applicant's own fraud signal at insert (CB-04 input), never a phone or a card", async () => {
      const { s, applicationId } = await paidStudent('fb-household');
      SQL(
        `INSERT INTO commerce.fraud_identity_signal (applicant_id, email_canonical_hmac, phone_hmac, card_fingerprint_hmac)
         VALUES ('${s.applicantId}', repeat('c', 64), repeat('a', 64), repeat('b', 64))
         ON CONFLICT (applicant_id) DO UPDATE SET phone_hmac = repeat('a', 64), card_fingerprint_hmac = repeat('b', 64)`,
      );
      const e = await eligibility(s, { target_id: applicationId });
      expect(e.status, JSON.stringify(e.body)).toBe(200);
      const token = (e.body['prompt'] as Record<string, string>)['token'];
      const sent = await call(h, 'POST', '/api/v1/feedback', {
        token: s.accessToken,
        body: { prompt: token, sentiment: 'DOWN' },
      });
      expect(sent.status).toBe(201);
      expect(
        SQL(
          `SELECT phone_hmac = repeat('a', 64) AND card_fingerprint_hmac = repeat('b', 64) FROM fb.ai_feedback_event WHERE id = '${String(sent.body['id'])}'`,
        ),
      ).toBe('t');
    });
  });

  describe('fb: anti-fatigue and sacred paths', () => {
    it('1 prompt per session, 2 per 7 days, a 14-day surface cooldown, dismiss back-off 7d -> 30d -> season (state is in fb.feedback_fatigue_state)', async () => {
      const sub = `sub-fat-${randomUUID()}`;
      const email = uniqueEmail('fat');
      const first = await signInOidc(h, 'GOOGLE', sub, email);
      expect(
        (
          await call(h, 'PUT', '/api/v1/profile/completion', {
            token: first.accessToken,
            body: completionBody(),
          })
        ).status,
      ).toBe(200);
      const placed = await c.placeOrder(first, [cat.t1, cat.t3]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
      const app = SQL(`SELECT id FROM apps.application WHERE applicant_id = '${first.applicantId}' LIMIT 1`);

      const one = await eligibility(first, { target_id: app, surface_code: 'blueprint.card' });
      expect(one.body['eligible']).toBe(true);
      // the same session is not asked twice, even on another surface
      const sameSession = await eligibility(first, { target_id: app, surface_code: 'match.card' });
      expect(sameSession.body).toMatchObject({ eligible: false, suppressed_reason: 'SESSION_LIMIT' });

      // a second session: another surface is fine (2nd prompt of the window); the first surface is on its 14-day cooldown
      const second = await newSession(first, sub, email);
      expect(
        (await eligibility(second, { target_id: app, surface_code: 'blueprint.card' })).body,
      ).toMatchObject({
        eligible: false,
        suppressed_reason: 'SURFACE_COOLDOWN',
      });
      const second2 = await newSession(first, sub, email);
      expect(
        (await eligibility(second2, { target_id: app, surface_code: 'match.card' })).body['eligible'],
      ).toBe(true);
      // a third session: 2 prompts in the window already
      const third = await newSession(first, sub, email);
      expect((await eligibility(third, { target_id: app, surface_code: 'docs.verdict' })).body).toMatchObject(
        {
          eligible: false,
          suppressed_reason: 'WINDOW_LIMIT',
        },
      );
      expect(
        SQL(
          `SELECT prompts_in_window FROM fb.feedback_fatigue_state WHERE applicant_id = '${first.applicantId}'`,
        ),
      ).toBe('2');

      // dismiss: level 1 = 7 days; move the clock of the row back to let the window reopen, then a second dismiss = 30 days, a third = the season
      const prompt = (one.body['prompt'] as Record<string, string>)['token'];
      expect(
        (await call(h, 'POST', '/api/v1/feedback/dismiss', { token: first.accessToken, body: { prompt } }))
          .status,
      ).toBe(204);
      expect(
        SQL(
          `SELECT dismiss_level FROM fb.feedback_fatigue_state WHERE applicant_id = '${first.applicantId}'`,
        ),
      ).toBe('1');
      SQL(
        `UPDATE fb.feedback_fatigue_state SET window_7d_start = now() - interval '8 days', surface_cooldowns_json = '{}' WHERE applicant_id = '${first.applicantId}'`,
      );
      const fourth = await newSession(first, sub, email);
      expect((await eligibility(fourth, { target_id: app, surface_code: 'x.surface' })).body).toMatchObject({
        suppressed_reason: 'DISMISSED',
      });
      const level = () =>
        SQL(
          `SELECT dismiss_level FROM fb.feedback_fatigue_state WHERE applicant_id = '${first.applicantId}'`,
        );
      const dismiss = () =>
        call(h, 'POST', '/api/v1/feedback/dismiss', { token: first.accessToken, body: { prompt } });
      const sevenDaysLater = () =>
        SQL(
          `UPDATE fb.feedback_fatigue_state SET dismiss_until = now() - interval '1 minute' WHERE applicant_id = '${first.applicantId}'`,
        );
      // [architect TQ1] idempotent: a replay of the SAME token while the student is backed off changes nothing
      expect((await dismiss()).status).toBe(204);
      expect((await dismiss()).status).toBe(204);
      expect(level()).toBe('1');
      // only a dismissal AFTER the back-off ended climbs: 7 d -> 30 d -> the season
      sevenDaysLater();
      await dismiss();
      expect(level()).toBe('2');
      await dismiss();
      expect(level()).toBe('2');
      sevenDaysLater();
      await dismiss();
      expect(level()).toBe('3');
      await dismiss();
      expect(level()).toBe('3');
      SQL(
        `UPDATE fb.feedback_fatigue_state SET dismiss_until = NULL WHERE applicant_id = '${first.applicantId}'`,
      );
      const fifth = await newSession(first, sub, email);
      expect((await eligibility(fifth, { target_id: app, surface_code: 'x.surface' })).body).toMatchObject({
        suppressed_reason: 'DISMISSED',
      });
    });

    it('sacred paths from the database: a deadline within 72 h, Scenario A / refund, Day-0 REJECTED, pre-PAID and an error screen each suppress', async () => {
      const unpaid = await c.buyer('fb-sp-unpaid');
      primary.queue = [said('Your documents go into the vault.')];
      await counselor(unpaid, 'Where do documents go?');
      const reply = SQL(
        `SELECT id FROM msg.conversation_message WHERE applicant_id = '${unpaid.applicantId}' AND direction = 'OUTBOUND_AI'`,
      );
      expect(
        (
          await eligibility(unpaid, {
            subject_type: 'COUNSELOR_REPLY',
            target_id: reply,
            surface_code: 'counselor.reply',
          })
        ).body,
      ).toMatchObject({
        eligible: false,
        suppressed_reason: 'PRE_PAID',
      });

      // ENG-T8 P13: the predicate has no exempt subject. The student's own UNPAID order asked about as PARENT_PAY used to be offered
      const unpaidOrder = await c.placeOrder(unpaid, [cat.t1, cat.t3]);
      expect(
        (
          await eligibility(unpaid, {
            subject_type: 'PARENT_PAY',
            target_id: unpaidOrder.orderId,
            surface_code: 'parent_pay.receipt',
          })
        ).body,
      ).toMatchObject({ eligible: false, suppressed_reason: 'PRE_PAID' });

      const { s, applicationId, orderId } = await paidStudent('fb-sp');
      expect(
        (await eligibility(s, { target_id: applicationId, surface_code: 'sp.err', after_error: true })).body,
      ).toMatchObject({ suppressed_reason: 'AFTER_SERVER_ERROR' });

      SQL(
        `UPDATE apps.application SET official_deadline_at = now() + interval '48 hours', submitted_at = NULL WHERE id = '${applicationId}'`,
      );
      expect(
        (await eligibility(s, { target_id: applicationId, surface_code: 'sp.deadline' })).body,
      ).toMatchObject({ suppressed_reason: 'DEADLINE_PANIC' });
      SQL(
        `UPDATE apps.application SET official_deadline_at = now() + interval '30 days' WHERE id = '${applicationId}'`,
      );

      const itemStatus = SQL(
        `SELECT item_status FROM commerce.order_item WHERE order_id = '${orderId}' LIMIT 1`,
      );
      SQL(`UPDATE commerce.order_item SET item_status = 'CREDITED_INELIGIBLE' WHERE order_id = '${orderId}'`);
      expect(
        (await eligibility(s, { target_id: applicationId, surface_code: 'sp.scen' })).body,
      ).toMatchObject({ suppressed_reason: 'SCENARIO_A_OR_REFUND' });
      SQL(`UPDATE commerce.order_item SET item_status = '${itemStatus}' WHERE order_id = '${orderId}'`);

      SQL(
        `UPDATE apps.application SET decision_outcome = 'REJECTED', decided_at = now() WHERE id = '${applicationId}'`,
      );
      expect((await eligibility(s, { target_id: applicationId, surface_code: 'sp.rej' })).body).toMatchObject(
        { suppressed_reason: 'DAY0_REJECTED' },
      );
      SQL(
        `UPDATE apps.application SET decision_outcome = NULL, decided_at = NULL WHERE id = '${applicationId}'`,
      );
      // CONTROL: with every fact cleared the same call is eligible (the suppressions above were the facts, not the fixture)
      expect(
        (await eligibility(s, { target_id: applicationId, surface_code: 'sp.ok' })).body['eligible'],
      ).toBe(true);
    });
  });

  describe('fb: the parent cookie (pm_pfb)', () => {
    async function parentOrder(tag: string): Promise<{ s: Session; orderId: string; token: string }> {
      const s = await c.buyer(tag);
      const q = await c.quoteOk(s, [cat.t1, cat.t3]);
      const r = await call(h, 'POST', '/api/v1/orders/parent-link', {
        token: s.accessToken,
        idem: true,
        body: { quote_id: q['quote_id'], turnstile_token: PASS },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return {
        s,
        orderId: String(r.body['order_id']),
        token: String(r.body['share_url']).split('#')[1] ?? '',
      };
    }
    const cookieOf = (r: { headers: Headers }): string =>
      /pm_pfb=([^;]+)/.exec(r.headers.get('set-cookie') ?? '')?.[1] ?? '';

    it('not issued before the parent paid; issued as HttpOnly + Secure + SameSite=Strict (15 min) after; usable ONCE (410 on replay); an expired one is 410; the row holds no student data', async () => {
      const p = await parentOrder('fb-parent');
      const early = await call(h, 'POST', '/api/v1/feedback/parent/start', { body: { token: p.token } });
      expect(early.status).toBe(410);
      expect(early.headers.get('set-cookie')).toBeNull();
      // the parent pays (the payment itself is T4's; here only the order state matters)
      SQL(
        `UPDATE commerce."order" SET status = 'PAID', paid_by_role = 'PARENT', paid_at = now() WHERE id = '${p.orderId}'`,
      );
      const start = await call(h, 'POST', '/api/v1/feedback/parent/start', { body: { token: p.token } });
      expect(start.status).toBe(204);
      const setCookie = start.headers.get('set-cookie') ?? '';
      expect(setCookie).toMatch(/pm_pfb=[A-Za-z0-9_-]{43}/);
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/Secure/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      expect(setCookie).toMatch(/Max-Age=900/i);
      const cookie = cookieOf(start);
      // only a hash is stored
      expect(SQL(`SELECT count(*) FROM fb.parent_feedback_token WHERE token_sha256 = '${cookie}'`)).toBe('0');
      expect(
        SQL(
          `SELECT count(*) FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}' AND consumed_at IS NULL`,
        ),
      ).toBe('1');

      const sent = await call(h, 'POST', '/api/v1/feedback/parent', {
        headers: { cookie: `pm_pfb=${cookie}` },
        body: {
          sentiment: 'UP',
          reason_codes: ['EASY'],
          comment: 'easy to pay, my number is +994501234567 and mail a@b.example',
        },
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      const row = SQL(
        `SELECT respondent_role || '|' || subject_type || '|' || target_id || '|' || (applicant_id = '${p.s.applicantId}') || '|' || coalesce(comment_redacted,'') FROM fb.ai_feedback_event WHERE id = '${String(sent.body['id'])}'`,
      );
      expect(row.startsWith(`PARENT|PARENT_PAY|${p.orderId}|true|easy to pay`)).toBe(true);
      expect(row).not.toMatch(/\+994|a@b\.example/);
      // the token is spent: a replay is 410 GONE, so is a second cookie-less call and a made-up cookie
      const replay = await call(h, 'POST', '/api/v1/feedback/parent', {
        headers: { cookie: `pm_pfb=${cookie}` },
        body: { sentiment: 'DOWN' },
      });
      expect(replay.status).toBe(410);
      expect((await call(h, 'POST', '/api/v1/feedback/parent', { body: { sentiment: 'DOWN' } })).status).toBe(
        410,
      );
      expect(
        (
          await call(h, 'POST', '/api/v1/feedback/parent', {
            headers: { cookie: `pm_pfb=${'A'.repeat(43)}` },
            body: { sentiment: 'DOWN' },
          })
        ).status,
      ).toBe(410);
      expect(SQL(`SELECT count(*) FROM fb.ai_feedback_event WHERE order_id = '${p.orderId}'`)).toBe('1');

      // expiry: a fresh token whose 15 minutes are over
      const again = await call(h, 'POST', '/api/v1/feedback/parent/start', { body: { token: p.token } });
      SQL(
        `UPDATE fb.parent_feedback_token SET created_at = now() - interval '1 hour', expires_at = now() - interval '45 minutes' WHERE order_id = '${p.orderId}' AND consumed_at IS NULL`,
      );
      expect(
        (
          await call(h, 'POST', '/api/v1/feedback/parent', {
            headers: { cookie: `pm_pfb=${cookieOf(again)}` },
            body: { sentiment: 'UP' },
          })
        ).status,
      ).toBe(410);
    });

    it('[reviewer M-6] a paid link buys at most 5 tokens (the 6th is 429); the purge deletes the tokens expired more than a day ago and keeps the live ones', async () => {
      const p = await parentOrder('fb-parent-cap');
      SQL(
        `UPDATE commerce."order" SET status = 'PAID', paid_by_role = 'PARENT', paid_at = now() WHERE id = '${p.orderId}'`,
      );
      for (let i = 0; i < 5; i += 1)
        expect(
          (
            await call(h, 'POST', '/api/v1/feedback/parent/start', {
              body: { token: p.token },
              ip: randomIp(),
            })
          ).status,
        ).toBe(204);
      const capped = await call(h, 'POST', '/api/v1/feedback/parent/start', {
        body: { token: p.token },
        ip: randomIp(),
      });
      expect(capped.status).toBe(429);
      expect(capped.headers.get('set-cookie')).toBeNull();
      expect(SQL(`SELECT count(*) FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}'`)).toBe('5');
      // two of them expired long ago (one spent, one not), one expired an hour ago: only the first two go
      const ids = SQL(
        `SELECT string_agg(token_sha256, ',' ORDER BY created_at) FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}'`,
      ).split(',');
      SQL(
        `UPDATE fb.parent_feedback_token SET created_at = now() - interval '2 days 15 minutes', expires_at = now() - interval '2 days', consumed_at = now() - interval '2 days' WHERE token_sha256 = '${ids[0]}';
         UPDATE fb.parent_feedback_token SET created_at = now() - interval '3 days 15 minutes', expires_at = now() - interval '3 days' WHERE token_sha256 = '${ids[1]}';
         UPDATE fb.parent_feedback_token SET created_at = now() - interval '75 minutes', expires_at = now() - interval '1 hour' WHERE token_sha256 = '${ids[2]}'`,
      );
      const upkeep = new FeedbackUpkeep({
        store: new KyselyFeedbackStore(db()),
        rateLimit: { ...allowAllLimiter },
      });
      expect((await upkeep.run()).tokensPurged).toBeGreaterThanOrEqual(2);
      expect(SQL(`SELECT count(*) FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}'`)).toBe('3');
      expect(
        SQL(`SELECT count(*) FROM fb.parent_feedback_token WHERE token_sha256 IN ('${ids[0]}', '${ids[1]}')`),
      ).toBe('0');
      // the purge needs the application role's DELETE grant on exactly this table and nothing wider (it ran as app_core above)
    });

    it('[reviewer N-3] the cap is per rolling 24 h by creation time (a token older than that, still unpurged, does not count), exact under concurrent mints, and the 429 says when the oldest ages out', async () => {
      const p = await parentOrder('fb-parent-window');
      SQL(
        `UPDATE commerce."order" SET status = 'PAID', paid_by_role = 'PARENT', paid_at = now() WHERE id = '${p.orderId}'`,
      );
      const start = () =>
        call(h, 'POST', '/api/v1/feedback/parent/start', { body: { token: p.token }, ip: randomIp() });
      // eight mints at once: exactly five are stored (the lock on the order serialises the count)
      const burst = await Promise.all(Array.from({ length: 8 }, start));
      expect(burst.filter((r) => r.status === 204)).toHaveLength(5);
      expect(burst.filter((r) => r.status === 429)).toHaveLength(3);
      expect(SQL(`SELECT count(*) FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}'`)).toBe('5');
      // the oldest token was minted 23 h ago: the retry hint is the hour left, not the 15 minutes of a token life
      SQL(
        `UPDATE fb.parent_feedback_token SET created_at = now() - interval '23 hours 15 minutes', expires_at = now() - interval '23 hours'
          WHERE token_sha256 = (SELECT token_sha256 FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}' ORDER BY token_sha256 LIMIT 1)`,
      );
      const capped = await start();
      expect(capped.status).toBe(429);
      const retry = Number(capped.headers.get('retry-after'));
      expect(retry).toBeGreaterThan(1500);
      expect(retry).toBeLessThanOrEqual(2700);
      // a token created more than 24 h ago and not purged yet (expired 24 h 45 min ago) does not hold a slot
      SQL(
        `UPDATE fb.parent_feedback_token SET created_at = now() - interval '25 hours', expires_at = now() - interval '24 hours 45 minutes'
          WHERE token_sha256 = (SELECT token_sha256 FROM fb.parent_feedback_token WHERE order_id = '${p.orderId}' ORDER BY created_at LIMIT 1)`,
      );
      expect((await start()).status).toBe(204);
    });

    it('a pay link the student paid himself gives the parent no cookie', async () => {
      const p = await parentOrder('fb-parent-student');
      SQL(
        `UPDATE commerce."order" SET status = 'PAID', paid_by_role = 'STUDENT', paid_at = now() WHERE id = '${p.orderId}'`,
      );
      expect(
        (await call(h, 'POST', '/api/v1/feedback/parent/start', { body: { token: p.token } })).status,
      ).toBe(410);
    });
  });

  describe('FIN-FB-01: feedback costs nothing', () => {
    it('the feedback endpoints write no AI-usage ledger row, and the database refuses a FEEDBACK outbox row that costs money', async () => {
      const before = SQL(`SELECT count(*) FROM econ.ai_usage_ledger`);
      const { s, applicationId } = await paidStudent('fb-free');
      const e = await eligibility(s, { target_id: applicationId });
      const token = (e.body['prompt'] as Record<string, string>)['token'];
      await call(h, 'POST', '/api/v1/feedback', {
        token: s.accessToken,
        body: { prompt: token, sentiment: 'UP', comment: 'ok' },
      });
      await call(h, 'POST', '/api/v1/feedback/implicit', {
        token: s.accessToken,
        body: { signal_kind: 'COPY', subject_type: 'BLUEPRINT', target_id: applicationId },
      });
      expect(SQL(`SELECT count(*) FROM econ.ai_usage_ledger WHERE subsystem = 'FEEDBACK_CLUSTERING'`)).toBe(
        '0',
      );
      expect(SQL(`SELECT count(*) FROM econ.ai_usage_ledger`)).toBe(before);
      // the invariant under the engine: a FEEDBACK mail cannot carry a cost (migration 0017 chk_outbox_feedback_free)
      const mail = (cost: number): string =>
        `INSERT INTO msg.outbox (id, idempotency_key, applicant_id, channel, purpose, recipient_hmac, template_key, locale, payload_json, cost_usd_micros)
         VALUES (gen_random_uuid(), 'fb-free-${randomUUID()}', '${s.applicantId}', 'IN_APP', 'FEEDBACK', repeat('a', 64), 'fb.free_probe', 'en', '{}', ${cost})`;
      expect(() => SQL(mail(1))).toThrow(/chk_outbox_feedback_free/);
      expect(() => SQL(mail(0))).not.toThrow();
    });
  });

  describe('tel: ingest gate, drain as telemetry_writer, opt-out, stitch, PTN, server events', () => {
    const telPassword = (): string =>
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'tel_ingest_login_db_password'), 'utf8').trim();
    const connectTel = () =>
      connectAsTelemetryWriter({
        host: process.env['PG_HOST'] ?? 'localhost',
        port: Number(process.env['PG_PORT'] ?? 5432),
        database: process.env['PG_DATABASE'] ?? '',
        user: 'tel_ingest_login',
        password: telPassword(),
        maxConnections: 2,
      });
    const openLimiter = {
      hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
      peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
      startCooldown: () => Promise.resolve(true),
      cooldownActive: () => Promise.resolve(false),
      endCooldown: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    let drain: TelemetryDrain;
    const stream = () => {
      const s = h.runtime.adapters.telemetryStream;
      if (s === undefined) throw new Error('the local composition has no telemetry stream');
      return s;
    };
    beforeAll(async () => {
      drain = new TelemetryDrain({
        stream: stream(),
        sink: new KyselyTelemetrySink(connectTel),
        rateLimit: openLimiter,
        now: () => new Date(),
        log: () => undefined,
      });
      await drain.drainOnce();
    });

    const EV = (n: number): string => `0190a4f2-7b3c-7cde-8f12-${String(n).padStart(12, '0')}`;
    const event = (over: Record<string, unknown> = {}) => ({
      event_id: randomUUID(),
      name: 'page_view',
      path: '/wiki/programs/polimi-cs',
      props: { step: 'landing', n: 3, ok: true },
      ...over,
    });
    const post = (body: unknown, o: { token?: string; headers?: Record<string, string>; ip?: string } = {}) =>
      call(h, 'POST', '/api/v1/telemetry/events', {
        body,
        ip: o.ip ?? randomIp(),
        ...(o.token === undefined ? {} : { token: o.token }),
        ...(o.headers === undefined ? {} : { headers: o.headers }),
      });
    const eventsOf = (sessionId: string): string =>
      SQL(`SELECT count(*) FROM tel.user_behavior_event WHERE session_id = '${sessionId}'`);

    it('an anonymous batch: 204, queued, drained AS telemetry_writer into the two tables; the stored rows carry no IP and no user agent, and no applicant', async () => {
      const session = randomUUID();
      const r = await post(
        {
          session_id: session,
          locale: 'az',
          utm_source: 'tiktok',
          device_class: 'MOBILE',
          landing_path: '/p/Zm9vYmFyYmF6cXV4YWJj?x=1',
          events: [
            event(),
            event({ name: 'cta_click', path: '/orders/0190a4f2-7b3c-7cde-8f12-0123456789ab' }),
          ],
        },
        {
          headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux) SecretBrowser/1.0', 'x-test-ip-country': 'AZ' },
        },
      );
      expect(r.status).toBe(204);
      expect(await stream().length(TELEMETRY_STREAM)).toBeGreaterThanOrEqual(2);
      expect(eventsOf(session)).toBe('0');
      const out = await drain.drainOnce();
      expect(out.written).toBeGreaterThanOrEqual(2);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(0);
      expect(eventsOf(session)).toBe('2');
      expect(
        SQL(
          `SELECT locale || ',' || device_class || ',' || utm_source || ',' || landing_path_norm || ',' || coalesce(applicant_id::text, 'anon') FROM tel.analytics_session WHERE session_id = '${session}'`,
        ),
      ).toBe('az,MOBILE,tiktok,/p/[REDACTED],anon');
      expect(
        SQL(
          `SELECT string_agg(path_norm, ',' ORDER BY path_norm) FROM tel.user_behavior_event WHERE session_id = '${session}'`,
        ),
      ).toBe('/orders/:id,/wiki/programs/polimi-cs');
      // 0 ip_address / user_agent_raw columns exist in either table
      expect(
        SQL(
          `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'tel' AND table_name IN ('analytics_session','user_behavior_event') AND column_name ~ '(ip|agent)'`,
        ),
      ).toBe('0');
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE session_id = '${session}' AND props_json::text ~* 'SecretBrowser|Mozilla'`,
        ),
      ).toBe('0');
      // re-draining the same entries changes nothing (idempotent insert)
      const at = new Date().toISOString();
      const probe = JSON.stringify({
        session: {
          sessionId: session,
          startedAt: at,
          applicantId: null,
          isParentSession: false,
          locale: null,
          countryIso2: null,
          deviceClass: 'UNKNOWN',
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          landingPathNorm: null,
          referrerHost: null,
        },
        event: {
          eventId: EV(9),
          occurredAt: at,
          applicantId: null,
          name: 'dup_probe',
          authority: 'CLIENT',
          pathNorm: null,
          props: {},
        },
      });
      for (let i = 0; i < 2; i += 1) {
        await stream().append(TELEMETRY_STREAM, { p: probe }, 50_000);
        await drain.drainOnce();
      }
      expect(SQL(`SELECT count(*) FROM tel.user_behavior_event WHERE event_id = '${EV(9)}'`)).toBe('1');
    });

    it('[cycle 2 H-1] a path that is, or decodes to, a NUL is 400 (raw) or stored as NULL (encoded); the drain is never poisoned', async () => {
      const session = randomUUID();
      const rawNul = await post({ session_id: session, events: [event({ path: '/x/a\u0000b' })] });
      expect(rawNul.status).toBe(400);
      const rawLanding = await post({
        session_id: session,
        landing_path: '/x/a\u0000b',
        events: [event()],
      });
      expect(rawLanding.status).toBe(400);
      await drain.drainOnce();
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      const accepted = await post({
        session_id: session,
        landing_path: '/x/a%00b',
        events: [
          event({ event_id: ids[0], path: '/x/a%00b' }),
          event({ event_id: ids[1], path: '/x/a%2500b' }),
          event({ event_id: ids[2], path: '/wiki/ok' }),
        ],
      });
      expect(accepted.status).toBe(204);
      const out = await drain.drainOnce();
      expect(out.written).toBeGreaterThanOrEqual(3);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(0);
      expect(
        SQL(
          `SELECT string_agg(coalesce(path_norm, 'NULL'), ',' ORDER BY coalesce(path_norm, 'NULL') COLLATE "C") FROM tel.user_behavior_event WHERE session_id = '${session}'`,
        ),
      ).toBe('/wiki/ok,NULL,NULL');
      expect(
        SQL(
          `SELECT coalesce(landing_path_norm, 'NULL') FROM tel.analytics_session WHERE session_id = '${session}'`,
        ),
      ).toBe('NULL');
    });

    it('[cycle 2 H-1] a record the database refuses with a data exception (class 22: a NUL that got past the schema) is rejected and acknowledged, and the records after it still drain', async () => {
      await drain.drainOnce();
      const real = new KyselyTelemetrySink(connectTel);
      // the stand-in for an entry an older build or another replica queued: the NUL reaches the sink, which must isolate it
      const poisoning = {
        write: (records: Parameters<KyselyTelemetrySink['write']>[0]) =>
          real.write(
            records.map((r) =>
              r.event.name === 'poison_probe' ? { ...r, event: { ...r.event, pathNorm: '/x/a\u0000b' } } : r,
            ),
          ),
      };
      const poisonDrain = new TelemetryDrain({
        stream: stream(),
        sink: poisoning,
        rateLimit: openLimiter,
        now: () => new Date(),
        log: () => undefined,
      });
      const session = randomUUID();
      const at = new Date().toISOString();
      const entry = (eventId: string, name: string): string =>
        JSON.stringify({
          session: {
            sessionId: session,
            startedAt: at,
            applicantId: null,
            isParentSession: false,
            locale: null,
            countryIso2: null,
            deviceClass: 'UNKNOWN',
            utmSource: null,
            utmMedium: null,
            utmCampaign: null,
            landingPathNorm: null,
            referrerHost: null,
          },
          event: {
            eventId,
            occurredAt: at,
            applicantId: null,
            name,
            authority: 'CLIENT',
            pathNorm: null,
            props: {},
          },
        });
      const before = [randomUUID(), randomUUID()];
      const poison = randomUUID();
      const after = [randomUUID(), randomUUID()];
      for (const [id, name] of [
        [before[0], 'probe_before'],
        [poison, 'poison_probe'],
        [before[1], 'probe_before'],
        [after[0], 'probe_after'],
        [after[1], 'probe_after'],
      ] as const)
        await stream().append(TELEMETRY_STREAM, { p: entry(id ?? '', name) }, 50_000);
      const out = await poisonDrain.drainOnce();
      expect(out.dropped).toBe(1);
      expect(out.written).toBe(4);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(0);
      expect(eventsOf(session)).toBe('4');
      expect(SQL(`SELECT count(*) FROM tel.user_behavior_event WHERE event_id = '${poison}'`)).toBe('0');
      // and the next pass has nothing stuck behind the poison
      await stream().append(TELEMETRY_STREAM, { p: entry(randomUUID(), 'probe_next') }, 50_000);
      expect((await poisonDrain.drainOnce()).written).toBe(1);
    });

    it('[G7] > 16 KB is 413; > 20 events, a client SERVER_AUTHORITATIVE, a server-only event name and PII are 400; nothing of any of them is queued', async () => {
      const session = randomUUID();
      const before = await stream().length(TELEMETRY_STREAM);
      const big = await call(h, 'POST', '/api/v1/telemetry/events', {
        rawBody: JSON.stringify({
          session_id: session,
          events: [event({ props: { step: 'landing' } })],
          pad: 'x'.repeat(17 * 1024),
        }),
        headers: { 'content-type': 'application/json' },
      });
      expect(big.status).toBe(413);
      const many = await post({ session_id: session, events: Array.from({ length: 21 }, () => event()) });
      expect(many.status).toBe(400);
      const claimed = await post({
        session_id: session,
        events: [event({ authority: 'SERVER_AUTHORITATIVE' })],
      });
      expect(claimed.status).toBe(400);
      const named = await post({ session_id: session, events: [event({ name: 'counselor_turn' })] });
      expect(named.status).toBe(400);
      const pii = await post({ session_id: session, events: [event({ props: { ref: '994501234567' } })] });
      expect(pii.status).toBe(400);
      const text = await post({
        session_id: session,
        events: [event({ props: { note: 'free text with spaces' } })],
      });
      expect(text.status).toBe(400);
      const keystrokes = await post({ session_id: session, events: [event({ keys: 'hello' })] });
      expect(keystrokes.status).toBe(400);
      for (const r of [many, claimed, named, pii, text])
        expect(JSON.stringify(r.body)).not.toMatch(/994501234567|free text/);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(before);
      // CONTROL: the same batch minus the offence is accepted
      expect((await post({ session_id: session, events: [event()] })).status).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(session)).toBe('1');
    });

    it("[consent] analytics_opt_out: PATCH /me/privacy flips it; an opted-out applicant's events are dropped (204, nothing queued) as are Global Privacy Control visitors; opting back in resumes", async () => {
      const s = await c.buyer('tel-optout');
      const session = randomUUID();
      const send = () => post({ session_id: session, events: [event()] }, { token: s.accessToken });
      expect((await send()).status).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(session)).toBe('1');
      expect(
        SQL(
          `SELECT applicant_id = '${s.applicantId}' FROM tel.user_behavior_event WHERE session_id = '${session}'`,
        ),
      ).toBe('t');

      const off = await call(h, 'PATCH', '/api/v1/me/privacy', {
        token: s.accessToken,
        body: { analytics_opt_out: true },
      });
      expect(off.status).toBe(200);
      expect(off.body).toEqual({ analytics_opt_out: true });
      expect(SQL(`SELECT analytics_opt_out FROM identity.applicant WHERE id = '${s.applicantId}'`)).toBe('t');
      const before = await stream().length(TELEMETRY_STREAM);
      expect((await send()).status).toBe(204);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(before);
      // the stitch function refuses an opted-out applicant
      expect(SQL(`SELECT tel.fn_stitch_session_applicant('${session}', '${s.applicantId}')`)).toBe('0');
      const on = await call(h, 'PATCH', '/api/v1/me/privacy', {
        token: s.accessToken,
        body: { analytics_opt_out: false },
      });
      expect(on.status).toBe(200);
      expect((await send()).status).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(session)).toBe('2');
      // Global Privacy Control: dropped, no matter who
      const gpcBefore = await stream().length(TELEMETRY_STREAM);
      expect(
        (await post({ session_id: randomUUID(), events: [event()] }, { headers: { 'sec-gpc': '1' } })).status,
      ).toBe(204);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(gpcBefore);
      // a bad body
      expect(
        (
          await call(h, 'PATCH', '/api/v1/me/privacy', {
            token: s.accessToken,
            body: { analytics_opt_out: 'yes' },
          })
        ).status,
      ).toBe(400);
      expect(
        (await call(h, 'PATCH', '/api/v1/me/privacy', { body: { analytics_opt_out: true } })).status,
      ).toBe(401);
    });

    it('pre-auth session stitch on sign-in: the anonymous events of the browser session are attached to the applicant (header x-analytics-session)', async () => {
      const session = randomUUID();
      expect(
        (await post({ session_id: session, events: [event(), event({ name: 'signup_start' })] })).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE session_id = '${session}' AND applicant_id IS NULL`,
        ),
      ).toBe('2');
      const sub = `sub-stitch-${randomUUID()}`;
      const nonce = await serverNonce(h, 'GOOGLE');
      const idToken = await mintIdToken('GOOGLE', {
        sub,
        email: uniqueEmail('stitch'),
        email_verified: true,
        nonce,
      });
      const signIn = await call(h, 'POST', '/api/v1/auth/oauth/google', {
        body: { id_token: idToken, turnstile_token: PASS },
        headers: { 'x-analytics-session': session },
      });
      expect(signIn.status).toBe(200);
      const applicant = String(signIn.body['applicant_id']);
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE session_id = '${session}' AND applicant_id = '${applicant}'`,
        ),
      ).toBe('2');
      expect(
        SQL(
          `SELECT count(*) FROM tel.analytics_session WHERE session_id = '${session}' AND applicant_id = '${applicant}'`,
        ),
      ).toBe('1');
      // CONTROL: a sign-in without the header stitches nothing, and a malformed header is ignored
      const other = randomUUID();
      await post({ session_id: other, events: [event()] });
      await drain.drainOnce();
      const nonce2 = await serverNonce(h, 'GOOGLE');
      const idToken2 = await mintIdToken('GOOGLE', {
        sub: `sub-stitch2-${randomUUID()}`,
        email: uniqueEmail('stitch2'),
        email_verified: true,
        nonce: nonce2,
      });
      const bad = await call(h, 'POST', '/api/v1/auth/oauth/google', {
        body: { id_token: idToken2, turnstile_token: PASS },
        headers: { 'x-analytics-session': 'not-a-uuid' },
      });
      expect(bad.status).toBe(200);
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE session_id = '${other}' AND applicant_id IS NOT NULL`,
        ),
      ).toBe('0');
    });

    it("PTN: a parent's page gets an opaque nonce for its pay link; its events are tagged as a parent session and carry no applicant; PAID kills the nonce; unknown, malformed and dead nonces are the same 204 silence", async () => {
      const s = await c.buyer('tel-ptn');
      const q = await c.quoteOk(s, [cat.t1, cat.t3]);
      const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
        token: s.accessToken,
        idem: true,
        body: { quote_id: q['quote_id'], turnstile_token: PASS },
      });
      expect(link.status).toBe(201);
      const orderId = String(link.body['order_id']);
      const payToken = String(link.body['share_url']).split('#')[1] ?? '';
      expect(
        (
          await call(h, 'POST', '/api/v1/telemetry/parent-session', {
            body: { token: 'unknown-link-token-unknown-link' },
          })
        ).status,
      ).toBe(410);
      const minted = await call(h, 'POST', '/api/v1/telemetry/parent-session', { body: { token: payToken } });
      expect(minted.status).toBe(200);
      const ptn = String(minted.body['ptn']);
      expect(ptn).toMatch(/^[A-Za-z0-9_-]{32}$/);
      const session = randomUUID();
      // an authenticated student's bearer on a parent page does not attribute the events to anyone
      expect(
        (
          await post(
            { session_id: session, events: [event({ name: 'parent_pay_view' })] },
            { headers: { 'x-ptn': ptn }, token: s.accessToken },
          )
        ).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(
        SQL(
          `SELECT is_parent_session || ',' || coalesce(applicant_id::text, 'none') FROM tel.analytics_session WHERE session_id = '${session}'`,
        ),
      ).toBe('true,none');
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE session_id = '${session}' AND applicant_id IS NULL`,
        ),
      ).toBe('1');
      // invalid, malformed: the same 204, nothing stored
      const silent = randomUUID();
      for (const bad of ['A'.repeat(32), 'x', 'not a nonce at all!!'])
        expect(
          (await post({ session_id: silent, events: [event()] }, { headers: { 'x-ptn': bad } })).status,
        ).toBe(204);
      // PAID kills the nonce
      SQL(
        `UPDATE commerce."order" SET status = 'PAID', paid_by_role = 'PARENT', paid_at = now() WHERE id = '${orderId}'`,
      );
      expect(
        (await post({ session_id: silent, events: [event()] }, { headers: { 'x-ptn': ptn } })).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(silent)).toBe('0');
      expect(
        (await call(h, 'POST', '/api/v1/telemetry/parent-session', { body: { token: payToken } })).status,
      ).toBe(410);
    });

    it('[architect M-2] a nonce is bound to its LINK: regenerating the link (the order stays PENDING_PARENT) kills the old nonce at once and queues nothing; the new link buys a new nonce; an expired link kills that one', async () => {
      const s = await c.buyer('tel-ptn-regen');
      const q = await c.quoteOk(s, [cat.t1, cat.t3]);
      const link = await call(h, 'POST', '/api/v1/orders/parent-link', {
        token: s.accessToken,
        idem: true,
        body: { quote_id: q['quote_id'], turnstile_token: PASS },
      });
      expect(link.status).toBe(201);
      const orderId = String(link.body['order_id']);
      const oldToken = String(link.body['share_url']).split('#')[1] ?? '';
      const mint = (token: string) =>
        call(h, 'POST', '/api/v1/telemetry/parent-session', { body: { token } });
      const minted = await mint(oldToken);
      expect(minted.status).toBe(200);
      const oldPtn = String(minted.body['ptn']);
      const live = randomUUID();
      expect(
        (await post({ session_id: live, events: [event()] }, { headers: { 'x-ptn': oldPtn } })).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(live)).toBe('1');

      // the student regenerates the link: the old link is REVOKED, the order is still waiting for the parent
      const regen = await call(h, 'POST', `/api/v1/orders/${orderId}/share-link/regenerate`, {
        token: s.accessToken,
        idem: true,
      });
      expect(regen.status).toBe(201);
      expect(SQL(`SELECT status FROM commerce."order" WHERE id = '${orderId}'`)).toBe('PENDING_PARENT');
      const newToken = String(regen.body['share_url']).split('#')[1] ?? '';
      const dead = randomUUID();
      const before = await stream().length(TELEMETRY_STREAM);
      expect(
        (await post({ session_id: dead, events: [event()] }, { headers: { 'x-ptn': oldPtn } })).status,
      ).toBe(204);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(before);
      await drain.drainOnce();
      expect(eventsOf(dead)).toBe('0');
      expect((await mint(oldToken)).status).toBe(410);

      // the NEW link buys a new nonce, and it works
      const fresh = await mint(newToken);
      expect(fresh.status).toBe(200);
      const freshPtn = String(fresh.body['ptn']);
      expect(freshPtn).not.toBe(oldPtn);
      const alive = randomUUID();
      expect(
        (await post({ session_id: alive, events: [event()] }, { headers: { 'x-ptn': freshPtn } })).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(alive)).toBe('1');
      // the link expires: the nonce of an expired link is dead too (no commerce hook, judged per use)
      SQL(
        `UPDATE commerce.parent_pay_link SET expires_at = now() - interval '1 second' WHERE order_id = '${orderId}' AND status = 'ACTIVE'`,
      );
      const expired = randomUUID();
      expect(
        (await post({ session_id: expired, events: [event()] }, { headers: { 'x-ptn': freshPtn } })).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(expired)).toBe('0');
    });

    it('the counselor writes SERVER_AUTHORITATIVE events (enums only, no text); none for an opted-out applicant; the drain stores them with the closed names', async () => {
      const { s } = await paidStudent('tel-counselor');
      primary.queue = [said('Your documents go into the vault.')];
      const ok = await counselor(s, 'Where do documents go? My private note: card 4111 1111 1111 1111');
      expect(ok.body['claim_validator_result']).toBe('PASSED');
      const escalated = await counselor(s, 'I want to talk to a human');
      expect(escalated.body['claim_validator_result']).toBe('HUMAN_ESCALATED');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await drain.drainOnce();
      const rows = SQL(
        `SELECT string_agg(event_name || ':' || authority || ':' || props_json::text, ' | ' ORDER BY occurred_at) FROM tel.user_behavior_event WHERE applicant_id = '${s.applicantId}'`,
      );
      expect(rows).toContain('counselor_turn:SERVER_AUTHORITATIVE:{"result": "passed", "channel": "web"}');
      expect(rows).toContain(
        'counselor_turn:SERVER_AUTHORITATIVE:{"result": "human_escalated", "channel": "web"}',
      );
      expect(rows).not.toMatch(/documents|4111|private/i);
      // opted out: no further server events
      await call(h, 'PATCH', '/api/v1/me/privacy', {
        token: s.accessToken,
        body: { analytics_opt_out: true },
      });
      // the funnel steps (account registered, order paid) are server events too and may land at any time: this test is about the counselor's
      const count = SQL(
        `SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${s.applicantId}' AND event_name LIKE 'counselor\\_%'`,
      );
      primary.queue = [said('Your documents go into the vault.')];
      await counselor(s, 'And where else?');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await drain.drainOnce();
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${s.applicantId}' AND event_name LIKE 'counselor\\_%'`,
        ),
      ).toBe(count);
    });

    it('[U-2] erasing an account removes its feedback, signals and telemetry rows and unlinks its analytics sessions', async () => {
      const s = await signInOidc(h, 'GOOGLE', `sub-u2-${randomUUID()}`, uniqueEmail('u2'));
      const session = randomUUID();
      expect(
        (
          await post(
            { session_id: session, events: [event(), event({ name: 'signup_start' })] },
            { token: s.accessToken },
          )
        ).status,
      ).toBe(204);
      await drain.drainOnce();
      // the two events the browser posted; the server's own `account_registered` of the sign-up may or may not be drained yet and is erased with the rest
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${s.applicantId}' AND authority = 'CLIENT'`,
        ),
      ).toBe('2');
      SQL(
        `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment, comment_redacted)
         VALUES (gen_random_uuid(), '${s.applicantId}', 'APPLICANT', 'COUNSELOR_REPLY', '${randomUUID()}', 'counselor.reply', 'UP', 'nice');
         INSERT INTO fb.ai_implicit_signal (id, applicant_id, signal_kind, subject_type, target_id) VALUES (gen_random_uuid(), '${s.applicantId}', 'COPY', 'COUNSELOR_REPLY', '${randomUUID()}');
         INSERT INTO fb.feedback_fatigue_state (applicant_id) VALUES ('${s.applicantId}')`,
      );
      expect(
        (await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } }))
          .status,
      ).toBe(204);
      for (const table of [
        'fb.ai_feedback_event',
        'fb.ai_implicit_signal',
        'fb.feedback_fatigue_state',
        'tel.user_behavior_event',
      ])
        expect(SQL(`SELECT count(*) FROM ${table} WHERE applicant_id = '${s.applicantId}'`), table).toBe('0');
      expect(SQL(`SELECT count(*) FROM tel.analytics_session WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '0',
      );
      expect(eventsOf(session)).toBe('0');
    });

    it('[reviewer M-2, U-2] an entry queued BEFORE the erasure and drained AFTER it writes nothing: no event, no session row, no applicant id anywhere (an entry of a live applicant and an anonymous one in the same batch are written)', async () => {
      const gone = await signInOidc(h, 'GOOGLE', `sub-u2q-${randomUUID()}`, uniqueEmail('u2q'));
      const stay = await signInOidc(h, 'GOOGLE', `sub-u2s-${randomUUID()}`, uniqueEmail('u2s'));
      const [sGone, sStay, sAnon] = [randomUUID(), randomUUID(), randomUUID()];
      // the drain is "behind": all three are queued and none is written yet
      await drain.drainOnce();
      for (const [session, token] of [
        [sGone, gone.accessToken],
        [sStay, stay.accessToken],
        [sAnon, undefined],
      ] as const)
        expect(
          (
            await post(
              { session_id: session, events: [event(), event({ name: 'signup_start' })] },
              token === undefined ? {} : { token },
            )
          ).status,
        ).toBe(204);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(6);
      expect(
        (await call(h, 'DELETE', '/api/v1/account', { token: gone.accessToken, body: { confirm: true } }))
          .status,
      ).toBe(204);
      const out = await drain.drainOnce();
      expect(out).toEqual({ written: 4, dropped: 2 });
      expect(await stream().length(TELEMETRY_STREAM)).toBe(0);
      expect(eventsOf(sGone)).toBe('0');
      expect(SQL(`SELECT count(*) FROM tel.analytics_session WHERE session_id = '${sGone}'`)).toBe('0');
      expect(
        SQL(
          `SELECT (SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${gone.applicantId}') + (SELECT count(*) FROM tel.analytics_session WHERE applicant_id = '${gone.applicantId}')`,
        ),
      ).toBe('0');
      expect(eventsOf(sStay)).toBe('2');
      expect(eventsOf(sAnon)).toBe('2');
    });

    it('[reviewer M-5] a counselor request that carries Sec-GPC: 1 records no server event (the answer is unchanged); the same request without it does', async () => {
      const { s } = await paidStudent('tel-gpc');
      const turn = (headers: Record<string, string>) =>
        call(h, 'POST', '/api/v1/counselor/messages', {
          token: s.accessToken,
          body: { message: 'Where do documents go?' },
          headers: { 'idempotency-key': randomUUID(), ...headers },
        });
      await drain.drainOnce();
      primary.queue = [said('Your documents go into the vault.')];
      const withGpc = await turn({ 'sec-gpc': '1' });
      expect(withGpc.body['claim_validator_result']).toBe('PASSED');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await drain.drainOnce();
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${s.applicantId}' AND event_name = 'counselor_turn'`,
        ),
      ).toBe('0');
      primary.queue = [said('Your documents go into the vault.')];
      expect((await turn({})).body['claim_validator_result']).toBe('PASSED');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await drain.drainOnce();
      expect(
        SQL(
          `SELECT count(*) FROM tel.user_behavior_event WHERE applicant_id = '${s.applicantId}' AND event_name = 'counselor_turn'`,
        ),
      ).toBe('1');
    });

    it('[reviewer M-3] props past 16 keys or 1 KB are 400 at the door and nothing of them is queued; a full set of short enums is accepted and stored', async () => {
      const session = randomUUID();
      const before = await stream().length(TELEMETRY_STREAM);
      const keys = (n: number, value: string) =>
        Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i).padStart(2, '0')}`, value]));
      expect((await post({ session_id: session, events: [event({ props: keys(17, 'v') })] })).status).toBe(
        400,
      );
      expect((await post({ session_id: session, events: [event({ props: keys(300, 'v') })] })).status).toBe(
        400,
      );
      const heavy = Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => [
          `${'k'.repeat(29)}${String(i).padStart(2, '0')}`,
          'v'.repeat(47),
        ]),
      );
      expect((await post({ session_id: session, events: [event({ props: heavy })] })).status).toBe(400);
      expect(await stream().length(TELEMETRY_STREAM)).toBe(before);
      expect(
        (await post({ session_id: session, events: [event({ props: keys(16, 'enum_value') })] })).status,
      ).toBe(204);
      await drain.drainOnce();
      expect(eventsOf(session)).toBe('1');
    });

    it('[least privilege] the drain login can SET ROLE telemetry_writer and INSERT, can read nothing; the application role can run the upkeep functions; the monthly partitions exist', async () => {
      const writer = await connectTel();
      try {
        await expect(sql`SELECT count(*) FROM tel.user_behavior_event`.execute(writer)).rejects.toThrow(
          /permission denied/,
        );
        await sql`SET ROLE telemetry_writer`.execute(writer);
        await expect(sql`SELECT count(*) FROM tel.user_behavior_event`.execute(writer)).rejects.toThrow(
          /permission denied/,
        );
        await expect(
          sql`UPDATE tel.user_behavior_event SET event_name = 'x'`.execute(writer),
        ).rejects.toThrow(/permission denied/);
        await expect(sql`SELECT * FROM identity.applicant`.execute(writer)).rejects.toThrow(
          /permission denied/,
        );
      } finally {
        await writer.destroy();
      }
      const maintenance = new KyselyTelemetryMaintenance(db());
      await maintenance.ensureMonthlyPartitions(3);
      expect(
        Number(
          SQL(
            `SELECT count(*) FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent JOIN pg_class c ON c.oid = i.inhrelid WHERE p.relname = 'user_behavior_event' AND c.relname <> 'user_behavior_event_default'`,
          ),
        ),
      ).toBeGreaterThanOrEqual(4);
      expect(await maintenance.ensureMonthlyPartitions(3)).toBe(0);
      expect(await maintenance.dropExpiredPartitions()).toBeGreaterThanOrEqual(0);
      await expect(maintenance.refreshObservatoryViews()).resolves.toBeUndefined();
      // a pool that was never given the role cannot even connect as the writer group role
      const pool = createPool({
        host: process.env['PG_HOST'] ?? 'localhost',
        port: Number(process.env['PG_PORT'] ?? 5432),
        database: process.env['PG_DATABASE'] ?? '',
        user: 'app_core',
        password: readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'app_core_db_password'), 'utf8').trim(),
      });
      try {
        await expect(pool.query('SET ROLE telemetry_writer')).rejects.toThrow(/permission denied/);
      } finally {
        await pool.end();
      }
    });
  });
});
