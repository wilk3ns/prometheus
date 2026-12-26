import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgErrorCode } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import {
  call,
  completedAccount,
  openHarness,
  signInOidc,
  uniqueEmail,
  type Harness,
} from './support/core-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';

/**
 * [T7 M-0.2b][ENG-T7 M-0 gap routes][guardrails: docs/11 section 4.2 PATCH /feedback, GR privacy switch + U-T4-1 deletion banner, docs/09 one pricing code, ADR-S-T7-10 same-origin API] the student-side and public routes
 * the web apps asked for: `GET /me`, `PATCH /feedback/:id`, `GET /account/referrals`, `GET /public/price-quote`. Real Postgres and Valkey, through the real HTTP routes.
 */
describe('[T7-M-0.2b] student and public gap routes', () => {
  let h: Harness;
  let since = '';
  const q = (statement: string): string => adminSql(statement);

  beforeAll(async () => {
    since = fileClock();
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
    retireStateSince(since);
  });

  describe('GET /api/v1/me', () => {
    it('is open before the profile is complete, tells the shell the analytics switch and the pending erasure, and follows the switch and the 1-tap cancel', async () => {
      const raw = await signInOidc(h, 'GOOGLE', `me-${randomUUID()}`, uniqueEmail('me'));
      const before = await call(h, 'GET', '/api/v1/me', { token: raw.accessToken });
      expect(before.status, JSON.stringify(before.body)).toBe(200);
      expect(before.body).toEqual({
        applicant_id: raw.applicantId,
        profile_completed: false,
        analytics_opt_out: false,
        deletion: { pending: false, requested_at: null },
        minor_reack_required: false,
      });
      const s = await completedAccount(h, 'me2');
      expect((await call(h, 'GET', '/api/v1/me', { token: s.accessToken })).body['profile_completed']).toBe(
        true,
      );
      // the existing write: the switch is stored negatively, the read says the same
      expect(
        (
          await call(h, 'PATCH', '/api/v1/me/privacy', {
            token: s.accessToken,
            body: { analytics_opt_out: true },
          })
        ).status,
      ).toBe(200);
      expect((await call(h, 'GET', '/api/v1/me', { token: s.accessToken })).body['analytics_opt_out']).toBe(
        true,
      );
      // a deletion request held by a D3a block: the banner state, then the 1-tap cancel clears it
      q(
        `UPDATE identity.applicant SET first_deletion_requested_at = '2026-12-01T10:00:00Z' WHERE id = '${s.applicantId}'`,
      );
      const pending = await call(h, 'GET', '/api/v1/me', { token: s.accessToken });
      expect(pending.body['deletion']).toEqual({ pending: true, requested_at: '2026-12-01T10:00:00.000Z' });
      expect(
        (await call(h, 'POST', '/api/v1/account/delete-cancel', { token: s.accessToken, idem: true })).status,
      ).toBe(200);
      expect((await call(h, 'GET', '/api/v1/me', { token: s.accessToken })).body['deletion']).toEqual({
        pending: false,
        requested_at: null,
      });
    });

    it('CONTROL: no session is 401, and the answer carries nothing of another applicant', async () => {
      expect((await call(h, 'GET', '/api/v1/me')).status).toBe(401);
      const a = await completedAccount(h, 'mea');
      const b = await completedAccount(h, 'meb');
      const view = await call(h, 'GET', '/api/v1/me', { token: a.accessToken });
      expect(view.body['applicant_id']).toBe(a.applicantId);
      expect(JSON.stringify(view.body)).not.toContain(b.applicantId);
    });
  });

  describe('PATCH /api/v1/feedback/:id (docs/11 section 4.2)', () => {
    const answer = (
      applicantId: string,
      over: { comment?: string; reasons?: string[]; ageMinutes?: number } = {},
    ): string => {
      const id = randomUUID();
      q(
        `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment, reason_codes, comment_redacted, created_at)
         VALUES ('${id}', '${applicantId}', 'APPLICANT', 'COUNSELOR_REPLY', '${randomUUID()}', 'counselor.reply', 'DOWN',
                 '{${(over.reasons ?? []).join(',')}}', ${over.comment === undefined ? 'NULL' : `'${over.comment}'`}, now() - interval '${over.ageMinutes ?? 0} minutes')`,
      );
      return id;
    };
    const row = (id: string): string =>
      q(
        `SELECT sentiment || '|' || array_to_string(reason_codes, ',') || '|' || coalesce(comment_redacted, '<null>') FROM fb.ai_feedback_event WHERE id = '${id}'`,
      );

    it('enriches the SAME answer with chips and a scrubbed note, never the sentiment, never a second answer', async () => {
      const s = await completedAccount(h, 'fbp');
      const id = answer(s.applicantId);
      const res = await call(h, 'PATCH', `/api/v1/feedback/${id}`, {
        token: s.accessToken,
        body: { reason_codes: ['WRONG_INFO'], comment: 'call me +994501234567 about it' },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ id, sentiment: 'DOWN', reason_codes: ['WRONG_INFO'] });
      expect(String(res.body['comment'])).not.toMatch(/\+994|\d{6}/);
      expect(row(id)).toMatch(/^DOWN\|WRONG_INFO\|/);
      expect(q(`SELECT count(*) FROM fb.ai_feedback_event WHERE applicant_id = '${s.applicantId}'`)).toBe(
        '1',
      );
      // an omitted field is left alone; '' clears the note; [] clears the chips
      await call(h, 'PATCH', `/api/v1/feedback/${id}`, { token: s.accessToken, body: { comment: '' } });
      expect(row(id)).toBe('DOWN|WRONG_INFO|<null>');
      await call(h, 'PATCH', `/api/v1/feedback/${id}`, { token: s.accessToken, body: { reason_codes: [] } });
      expect(row(id)).toBe('DOWN||<null>');
    });

    it("CONTROLS: someone else's answer and a missing one are the same 404; an empty body, the sentiment and an unknown key are 400; no session is 401", async () => {
      const a = await completedAccount(h, 'fbpa');
      const b = await completedAccount(h, 'fbpb');
      const id = answer(a.applicantId, { reasons: ['TOO_SLOW'] });
      const foreign = await call(h, 'PATCH', `/api/v1/feedback/${id}`, {
        token: b.accessToken,
        body: { comment: 'mine now' },
      });
      const missing = await call(h, 'PATCH', `/api/v1/feedback/${randomUUID()}`, {
        token: b.accessToken,
        body: { comment: 'x' },
      });
      expect([foreign.status, missing.status]).toEqual([404, 404]);
      expect(foreign.body['code']).toBe(missing.body['code']);
      expect(row(id)).toBe('DOWN|TOO_SLOW|<null>');
      for (const body of [
        {},
        { sentiment: 'UP' },
        { comment: 'x', surprise: 1 },
        { reason_codes: ['lowercase'] },
      ])
        expect(
          (await call(h, 'PATCH', `/api/v1/feedback/${id}`, { token: a.accessToken, body })).status,
          JSON.stringify(body),
        ).toBe(400);
      expect((await call(h, 'PATCH', `/api/v1/feedback/${id}`, { body: { comment: 'x' } })).status).toBe(401);
      expect(row(id)).toBe('DOWN|TOO_SLOW|<null>');
    });

    it('the window is 15 minutes of the database clock (409 afterwards, nothing written); a comment a moderator removed is never restored; the table is not UPDATE-able by the app role', async () => {
      const s = await completedAccount(h, 'fbpw');
      const old = answer(s.applicantId, { ageMinutes: 16, reasons: ['TOO_SLOW'] });
      const closed = await call(h, 'PATCH', `/api/v1/feedback/${old}`, {
        token: s.accessToken,
        body: { reason_codes: ['WRONG_INFO'] },
      });
      expect([closed.status, closed.body['code'], closed.body['detail']]).toEqual([
        409,
        'STATE_CONFLICT',
        'FEEDBACK_ENRICH_WINDOW_CLOSED',
      ]);
      expect(row(old)).toBe('DOWN|TOO_SLOW|<null>');
      const fresh = answer(s.applicantId, { ageMinutes: 14, comment: '[REMOVED]' });
      const restored = await call(h, 'PATCH', `/api/v1/feedback/${fresh}`, {
        token: s.accessToken,
        body: { comment: 'put it back' },
      });
      expect([restored.status, restored.body['detail']]).toEqual([409, 'FEEDBACK_COMMENT_REMOVED']);
      expect(row(fresh)).toBe('DOWN||[REMOVED]');
      // chips of the same row are still the student's to edit
      expect(
        (
          await call(h, 'PATCH', `/api/v1/feedback/${fresh}`, {
            token: s.accessToken,
            body: { reason_codes: ['OTHER'] },
          })
        ).status,
      ).toBe(200);
      // the definer is the ONLY door: a direct UPDATE as the app role is refused by the grant
      const direct =
        await sql`UPDATE fb.ai_feedback_event SET comment_redacted = 'x' WHERE id = ${fresh}::uuid`
          .execute(h.runtime.db)
          .then(
            () => undefined,
            (e: unknown) => e,
          );
      expect(pgErrorCode(direct)).toBe('42501');
    });
  });

  describe('GET /api/v1/account/referrals', () => {
    it('shows the student their own code and the rewards it earned (with the 72 h vest), and nothing of another student or of a referee', async () => {
      const a = await completedAccount(h, 'refa');
      const b = await completedAccount(h, 'refb');
      expect(
        (await call(h, 'GET', '/api/v1/account/referrals', { token: a.accessToken })).body,
      ).toMatchObject({
        code: null,
        rewards: [],
        season_cap_eur_cents: 15000,
      });
      const code = `PRM-${randomUUID()
        .replaceAll('-', '')
        .slice(0, 8)
        .toUpperCase()
        .replace(/[01IO]/g, '2')}`;
      q(
        `INSERT INTO commerce.promo_code (code, kind, owner_applicant_id) VALUES ('${code}', 'PEER_REFERRAL', '${a.applicantId}')`,
      );
      const root = randomUUID();
      q(
        `INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, season_code, reason_code, expires_at)
         VALUES ('${root}', '${a.applicantId}', 'PROMO_CREDIT', 'PENDING_VEST', 2000, '${root}', '2027-FALL', 'REFERRAL_EARNED', now() + interval '12 months')`,
      );
      const mine = await call(h, 'GET', '/api/v1/account/referrals', { token: a.accessToken });
      expect(mine.status).toBe(200);
      expect(mine.body['code']).toBe(code);
      const [reward] = mine.body['rewards'] as Record<string, unknown>[];
      expect(reward).toMatchObject({
        id: root,
        amount_eur_cents: 2000,
        status: 'PENDING_VEST',
        season_code: '2027-FALL',
      });
      expect(Date.parse(String(reward?.['vests_at'])) - Date.parse(String(reward?.['earned_at']))).toBe(
        72 * 3_600_000,
      );
      expect(Object.keys(reward ?? {}).sort()).toEqual([
        'amount_eur_cents',
        'earned_at',
        'expires_at',
        'id',
        'season_code',
        'status',
        'vests_at',
      ]);
      const other = await call(h, 'GET', '/api/v1/account/referrals', { token: b.accessToken });
      expect(JSON.stringify(other.body)).not.toContain(code);
      expect(other.body['rewards']).toEqual([]);
      expect((await call(h, 'GET', '/api/v1/account/referrals')).status).toBe(401);
    });
  });

  describe('GET /api/v1/public/price-quote', () => {
    /** The price table of the catalog the answer says it used, read from the database. */
    const priceTable = (catalog: string): Record<string, number> =>
      Object.fromEntries(
        q(
          `SELECT 'T1=' || t1_eur_cents || E'\nT2=' || t2_eur_cents || E'\nT3=' || t3_eur_cents FROM commerce.active_price_set('${catalog}')`,
        )
          .split('\n')
          .map((l) => l.split('=') as [string, string])
          .map(([t, p]) => [t, Number(p)]),
      );

    it('[R1] the anonymous quote has a per-address budget: the request over it is 429 with Retry-After, another address still gets its quote', async () => {
      const ip = `203.0.113.${100 + Math.floor(Math.random() * 100)}`;
      const statuses: number[] = [];
      for (let i = 0; i < 121; i += 1)
        statuses.push((await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1', { ip })).status);
      expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
      expect(statuses[120]).toBe(429);
      const refused = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1', { ip });
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(
        (
          await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1', {
            ip: `198.51.100.${Math.floor(Math.random() * 200)}`,
          })
        ).status,
      ).toBe(200);
    });

    it('prices the same bundle the cart would, anonymously, cacheably, with no personal field; the tier order does not matter', async () => {
      const res = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T2,T2,T2,T1');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=60');
      const body = res.body;
      const lines = body['lines'] as { pricing_tier: string; unit_price_eur_cents: number }[];
      expect(lines.map((l) => l.pricing_tier)).toEqual(['T1', 'T2', 'T2', 'T2']);
      const prices = priceTable(String(body['catalog']));
      expect(lines.map((l) => l.unit_price_eur_cents)).toEqual([
        prices['T1'],
        prices['T2'],
        prices['T2'],
        prices['T2'],
      ]);
      const list = lines.reduce((a, l) => a + l.unit_price_eur_cents, 0);
      expect(body['list_subtotal_eur_cents']).toBe(list);
      // no credits, no code: the card pays list minus the bundle / Founding Beta discount
      expect(body['gross_eur_cents']).toBe(list - Number(body['tier1_discount_eur_cents']));
      expect(body['official_portal_fees']).toEqual({ paid_separately: true });
      expect(Object.keys(body).sort()).toEqual([
        'approx_azn',
        'campaign',
        'catalog',
        'gross_eur_cents',
        'jurisdiction',
        'lines',
        'list_subtotal_eur_cents',
        'net_eur_cents',
        'official_portal_fees',
        'price_set_id',
        'tier1_discount_eur_cents',
        'tier1_kind',
        'vat_block_state',
        'vat_eur_cents',
      ]);
      const reordered = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T1,T2,T2,T2');
      expect(reordered.body).toEqual(res.body);
    });

    it("CONTROLS: a cart below the initial-order minimum is the cart's own refusal; a bad tier list, a sixth key and an unregistered VAT residence are refused; nothing needs a session", async () => {
      const below = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T1');
      expect([below.status, below.body['code']]).toEqual([422, 'MIN_CART_2_APPS_115_EUR']);
      for (const bad of [
        'tiers=T9',
        'tiers=',
        'tiers=T1,T1,T1,T1,T1,T1,T1,T1,T1,T1,T1',
        'tiers=T1,T2&extra=1',
        'tiers=T1,T2&residence=az',
      ])
        expect((await call(h, 'GET', `/api/v1/public/price-quote?${bad}`)).status, bad).toBe(400);
      const kz = await call(h, 'GET', '/api/v1/public/price-quote?tiers=T3,T3,T3&residence=KZ');
      expect([kz.status, kz.body['detail']]).toEqual([422, 'VAT_REGISTRATION_PENDING']);
    });
  });

  describe('GET /api/v1/public/campaign (ADR-S-T7-23b R4)', () => {
    it('is anonymous and cacheable, answers the seed while it has a free seat and null once full, and carries no id and no seat count', async () => {
      const seed = '5eed0000-0000-4000-8000-00000000be7a';
      const taken = Number(q(`SELECT commerce.campaign_seats_taken('${seed}'::uuid)`));
      const res = await call(h, 'GET', '/api/v1/public/campaign');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.headers.get('cache-control')).toMatch(/^public, max-age=\d+, s-maxage=\d+$/);
      expect(Object.keys(res.body)).toEqual(['campaign']);
      if (taken < 50)
        expect(res.body['campaign'], 'a seat is free: the seed is on offer').toEqual({
          code: 'FOUNDING_BETA',
          label_key: 'campaign.founding_beta',
          percent: 30,
          ends_at: null,
          seat_limited: true,
        });
      else expect(res.body['campaign'], 'every seat is taken: no card').toBeNull();
      expect(JSON.stringify(res.body)).not.toContain(seed);
      expect(JSON.stringify(res.body)).not.toMatch(/seat_cap|seats_taken|seats_left|seatsTaken/);
    });

    it('CONTROL: it has a per-address budget like the price quote (a flood from one address is a 429 with Retry-After)', async () => {
      const ip = `203.0.113.${Math.floor(Math.random() * 100)}`;
      const statuses: number[] = [];
      for (let i = 0; i < 121; i += 1)
        statuses.push((await call(h, 'GET', '/api/v1/public/campaign', { ip })).status);
      expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
      expect(statuses[120]).toBe(429);
    }, 60_000);
  });
});
