import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { sql } from 'kysely';
import { ApiError, ProfileCompletionForm, ProfileView } from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';
import { pgErrorCode } from '@prometheus/db';
import { EU27_ISO2 } from '@prometheus/kernel';
import { PROFILE_GATE_EXEMPTIONS, isMinor } from '../src/modules/identity/index.js';
import { acquireVoiceSlot } from '../src/modules/intake/index.js';
import {
  call,
  completedAccount,
  completionBody,
  minorAck,
  signInEmail,
  signInOidc,
  uniqueEmail,
  openHarness,
  type Harness,
} from './support/core-it.js';

/**
 * [T3-G4] 15s Profile Gate: route-table fitness, the 7 spec cases, and the TS / SQL `<18` boundary agreement.
 */
const SPEC_EXEMPTIONS = [
  'POST /api/v1/account/delete-cancel', // ENG-T5 U-T4-1
  'GET /api/v1/me', // ENG-T7 M-0.2b: the shell's account state (deletion banner, analytics switch)
  'PATCH /api/v1/me/privacy', // ENG-T6 M-B2: the analytics opt-out belongs to the person, not to a completed profile (architect to confirm)
  'POST /api/v1/auth/*',
  'GET /api/v1/auth/sessions',
  'DELETE /api/v1/auth/sessions/:id',
  'GET /api/v1/profile/completion',
  'PUT /api/v1/profile/completion',
  'PUT /api/v1/account/consents',
  'POST /api/v1/me/consents/art9-health/withdraw', // ENG-T8 P8a H-4: withdrawing a consent is a right the person keeps whatever the profile state
  'DELETE /api/v1/account',
];

describe('[T3-G4] profile gate, EU-27 block, <18 minor ack, route-table fitness', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function rowsOf(applicantId: string): Promise<Record<string, number>> {
    const { rows } = await sql<Record<string, string>>`
      SELECT
        (SELECT count(*) FROM intake.intake_session WHERE applicant_id = ${applicantId}::uuid) AS sessions,
        (SELECT count(*) FROM intake.voice_slot WHERE applicant_id = ${applicantId}::uuid) AS slots,
        (SELECT count(*) FROM intake.slot_value WHERE applicant_id = ${applicantId}::uuid) AS slot_values,
        (SELECT count(*) FROM matching.eligibility_match WHERE applicant_id = ${applicantId}::uuid) AS matches,
        (SELECT count(*) FROM identity.idempotency_record WHERE applicant_id = ${applicantId}::uuid) AS idem,
        (SELECT count(*) FROM identity.consent_record WHERE applicant_id = ${applicantId}::uuid) AS consents,
        (SELECT count(*) FROM intake.voice_quota WHERE applicant_id = ${applicantId}::uuid) AS quota`.execute(
      h.runtime.db,
    );
    return Object.fromEntries(Object.entries(rows[0] ?? {}).map(([k, v]) => [k, Number(v)]));
  }

  it('[T6-M-C1][TC-19 F-04] fitness: the public core registers no /api/v1/admin route (the ops-api process owns them all)', () => {
    expect(h.built.routes.list().filter((r) => r.path.startsWith('/api/v1/admin'))).toEqual([]);
    expect(h.app.routes.filter((r) => r.path.startsWith('/api/v1/admin'))).toEqual([]);
  });

  it('fitness: the exemption list is exactly the spec list, and every other aud=app route is gated', () => {
    expect(PROFILE_GATE_EXEMPTIONS.map((e) => `${e.method} ${e.path}`).sort()).toEqual(
      [...SPEC_EXEMPTIONS].sort(),
    );
    const routes = h.built.routes.list();
    const exempt = (method: string, path: string) =>
      SPEC_EXEMPTIONS.some((e) => {
        const [m, p] = e.split(' ');
        return m === method && (p?.endsWith('/*') ? path.startsWith(p.slice(0, -1)) : p === path);
      });
    for (const r of routes) {
      if (r.audience !== 'app') {
        expect(r.profileGated, `${r.method} ${r.path}`).toBe(false);
        continue;
      }
      expect(r.profileGated, `${r.method} ${r.path}`).toBe(!exempt(r.method, r.path));
    }
    // no route bypasses the table: every Hono handler route (except /healthz and global middleware) is registered
    const registered = new Set(routes.map((r) => `${r.method} ${r.path}`));
    const hono = h.app.routes
      .filter((r) => r.path !== '/*' && r.path !== '*' && r.path !== '/healthz')
      .map((r) => `${r.method} ${r.path}`);
    for (const r of hono) expect(registered.has(r), r).toBe(true);
    expect(routes.filter((r) => r.audience === 'app' && r.profileGated).length).toBeGreaterThanOrEqual(10);
  });

  it('case 1: incomplete OIDC / email accounts get 403 PROFILE_COMPLETION_REQUIRED on EVERY gated route, with 0 rows', async () => {
    const oidc = await signInOidc(h, 'GOOGLE', `pg-${randomUUID()}`, uniqueEmail('pg'));
    const email = await signInEmail(h, uniqueEmail('pge'));
    const gated = h.built.routes.list().filter((r) => r.profileGated);
    for (const s of [oidc, email]) {
      for (const r of gated) {
        const path = r.path.replace(/:[a-z]+/g, randomUUID());
        const res = await call(h, r.method, path, {
          token: s.accessToken,
          idem: true,
          ...(r.method === 'GET' ? {} : { body: {} }),
        });
        expect(res.status, `${r.method} ${r.path}`).toBe(403);
        expect(res.body['code']).toBe('PROFILE_COMPLETION_REQUIRED');
        expect(res.body['detail']).toBe('/profile/completion');
      }
      expect(await rowsOf(s.applicantId)).toEqual({
        sessions: 0,
        slots: 0,
        slot_values: 0,
        matches: 0,
        idem: 0,
        consents: 0,
        quota: 0,
      });
    }
    const named = [
      '/api/v1/intake/sessions',
      '/api/v1/matches',
      '/api/v1/profile',
      '/api/v1/account/telegram-link',
    ];
    for (const p of named) {
      const method = p === '/api/v1/matches' || p === '/api/v1/profile' ? 'GET' : 'POST';
      expect(
        (
          await call(h, method, p, {
            token: oidc.accessToken,
            idem: true,
            ...(method === 'GET' ? {} : { body: {} }),
          })
        ).status,
        p,
      ).toBe(403);
    }
  });

  it('case 2: exempt routes work before completion', async () => {
    const s = await signInOidc(h, 'APPLE', `ex-${randomUUID()}`, uniqueEmail('ex'));
    const form = await call(h, 'GET', '/api/v1/profile/completion?locale=az', { token: s.accessToken });
    expect(form.status).toBe(200);
    expect(form.body['minor_notice_copy_key']).toBe('auth.signup.minor_notice');
    expect(form.body['minor_notice_copy_sha256']).toBe(copySha256('az', 'auth.signup.minor_notice'));
    expect((await call(h, 'GET', '/api/v1/auth/sessions', { token: s.accessToken })).status).toBe(200);
    const consents = await call(h, 'PUT', '/api/v1/account/consents', {
      token: s.accessToken,
      body: {
        locale: 'az',
        consents: [
          {
            kind: 'MARKETING_EMAIL',
            granted: true,
            copy_key: 'auth.consent.marketing_email',
            copy_sha256: copySha256('az', 'auth.consent.marketing_email'),
          },
        ],
      },
    });
    expect(consents.status).toBe(200);
    expect(consents.body['consents']).toMatchObject({ MARKETING_EMAIL: true });
    expect(
      (await call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } })).status,
    ).toBe(204);
  });

  it('[R1 C2 vanta] the profile read and write responses ARE the @prometheus/contracts schemas (strict: a stray or missing key fails here)', async () => {
    const s = await signInOidc(h, 'APPLE', `sc-${randomUUID()}`, uniqueEmail('sc'));
    const form = await call(h, 'GET', '/api/v1/profile/completion?locale=ru', { token: s.accessToken });
    const parsed = ProfileCompletionForm.parse(form.body);
    expect(parsed.locale).toBe('ru');
    expect(parsed.required_consents.map((c) => c.kind)).toEqual(['TERMS_PRIVACY', 'NON_EU_CONFIRM']);
    expect(parsed.optional_consents).toHaveLength(3);
    // FAILING CONTROL: the strict schema refuses a response with an extra key
    expect(ProfileCompletionForm.safeParse({ ...form.body, secret: 'x' }).success).toBe(false);
    const done = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody(),
    });
    expect(done.status).toBe(200);
    const view = ProfileView.parse(done.body);
    expect(view.profile_completed_at).not.toBeNull();
    expect(
      ProfileView.parse((await call(h, 'GET', '/api/v1/profile', { token: s.accessToken })).body),
    ).toEqual(view);
    expect(ProfileView.safeParse({ ...done.body, extra: 1 }).success).toBe(false);
  });

  it('case 3: any EU-27 citizenship or residence -> 403 EU_RESIDENCY_NOT_SUPPORTED with 0 fields persisted', async () => {
    // 54 attempts (27 x citizenship / residence) spread over accounts: completion is rate limited 10/h per applicant
    const attempts = EU27_ISO2.flatMap((cc) => [{ citizenship_country: cc }, { residence_country: cc }]);
    let s = await signInOidc(h, 'GOOGLE', `eu-${randomUUID()}`, uniqueEmail('eu'));
    const accounts = [s];
    for (const [i, over] of attempts.entries()) {
      if (i > 0 && i % 9 === 0) {
        s = await signInOidc(h, 'GOOGLE', `eu-${randomUUID()}`, uniqueEmail('eu'));
        accounts.push(s);
      }
      const r = await call(h, 'PUT', '/api/v1/profile/completion', {
        token: s.accessToken,
        body: completionBody(over),
      });
      expect(r.status, JSON.stringify(over)).toBe(403);
      expect(r.body['code']).toBe('EU_RESIDENCY_NOT_SUPPORTED');
    }
    for (const a of accounts) {
      const row = await h.runtime.db
        .selectFrom('identity.applicant')
        .select([
          'dob',
          'citizenship_country',
          'residence_country',
          'full_name_latin',
          'profile_completed_at',
          'status',
        ])
        .where('id', '=', a.applicantId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({
        dob: null,
        citizenship_country: null,
        residence_country: null,
        full_name_latin: null,
        profile_completed_at: null,
        status: 'PROFILE_INCOMPLETE',
      });
      expect((await rowsOf(a.applicantId))['consents']).toBe(0);
    }
  });

  it('case 4: <18 without minor_notice_ack -> 422; with the exact COPY-U1 hash -> 200 (+ MINOR_NOTICE consent)', async () => {
    const s = await signInOidc(h, 'GOOGLE', `mi-${randomUUID()}`, uniqueEmail('mi'));
    const noAck = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody({ dob: '2010-02-15' }),
    });
    expect(noAck.status).toBe(422);
    expect(noAck.body).toMatchObject({
      code: 'MINOR_NOTICE_ACK_REQUIRED',
      notice_copy_key: 'auth.signup.minor_notice',
    });
    const badAck = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody({ dob: '2010-02-15', minor_notice_ack: { copy_sha256: 'a'.repeat(64) } }),
    });
    expect(badAck.status).toBe(422);
    const ok = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody({ dob: '2010-02-15', minor_notice_ack: minorAck() }),
    });
    expect(ok.status).toBe(200);
    expect(ok.body['status']).toBe('INTAKE_IN_PROGRESS');
    const kinds = await h.runtime.db
      .selectFrom('identity.consent_record')
      .select(['consent_kind', 'copy_sha256'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    expect(kinds.map((k) => k.consent_kind).sort()).toEqual([
      'MINOR_NOTICE',
      'NON_EU_CONFIRM',
      'TERMS_PRIVACY',
    ]);
    expect(kinds.find((k) => k.consent_kind === 'MINOR_NOTICE')?.copy_sha256).toBe(
      copySha256('en', 'auth.signup.minor_notice'),
    );
    const again = await call(h, 'PUT', '/api/v1/profile/completion', {
      token: s.accessToken,
      body: completionBody(),
    });
    expect(again.status).toBe(409);
  });

  it('case 5: direct app_core SQL bypasses of chk_completed_* / applicant_completion_guard fail 23514', async () => {
    const done = await completedAccount(h, 'sql');
    const open = await signInOidc(h, 'GOOGLE', `sq-${randomUUID()}`, uniqueEmail('sq'));
    const expect23514 = async (work: () => Promise<unknown>) => {
      try {
        await work();
        expect.unreachable('bypass succeeded');
      } catch (error) {
        expect(pgErrorCode(error)).toBe('23514');
      }
    };
    const db = h.runtime.db;
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({ dob: '1999-01-01' })
        .where('id', '=', done.applicantId)
        .execute(),
    );
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({ citizenship_country: 'TR' })
        .where('id', '=', done.applicantId)
        .execute(),
    );
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({ profile_completed_at: null, status: 'PROFILE_INCOMPLETE' })
        .where('id', '=', done.applicantId)
        .execute(),
    );
    // incomplete row: completed without fields / minor without ack / status out of sync / EU country
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({ profile_completed_at: sql`now()`, status: 'INTAKE_IN_PROGRESS' })
        .where('id', '=', open.applicantId)
        .execute(),
    );
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({
          dob: '2012-01-01',
          citizenship_country: 'AZ',
          residence_country: 'AZ',
          profile_completed_at: sql`now()`,
          status: 'INTAKE_IN_PROGRESS',
        })
        .where('id', '=', open.applicantId)
        .execute(),
    );
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({ status: 'PROFILE_READY' })
        .where('id', '=', open.applicantId)
        .execute(),
    );
    await expect23514(() =>
      db
        .updateTable('identity.applicant')
        .set({ residence_country: 'DE' })
        .where('id', '=', open.applicantId)
        .execute(),
    );
  });

  it('case 6: DB backstop triggers reject direct INSERTs for an incomplete applicant (23514)', async () => {
    const s = await signInOidc(h, 'GOOGLE', `bk-${randomUUID()}`, uniqueEmail('bk'));
    const db = h.runtime.db;
    const inserts: Array<() => Promise<unknown>> = [
      () =>
        db
          .insertInto('intake.intake_session')
          .values({ id: randomUUID(), applicant_id: s.applicantId, modality: 'TEXT_CHAT', language: 'en' })
          .execute(),
      () =>
        db
          .insertInto('intake.voice_slot')
          .values({
            id: randomUUID(),
            applicant_id: s.applicantId,
            identity_anchor_hmac: 'a'.repeat(64),
            expires_at: sql`now() + interval '490 seconds'`,
          })
          .execute(),
      () =>
        db
          .insertInto('matching.eligibility_match')
          .values({
            id: randomUUID(),
            applicant_id: s.applicantId,
            program_season_spec_id: randomUUID(),
            profile_version: 1,
            fit_tier: 'REACH',
            match_score: 1,
          })
          .execute(),
    ];
    for (const work of inserts) {
      try {
        await work();
        expect.unreachable('insert accepted for an incomplete profile');
      } catch (error) {
        expect(pgErrorCode(error)).toBe('23514');
      }
    }
  });

  it('case 7: acquireVoiceSlot called directly re-asserts the gate (403) + isMinor TS == SQL on random instants', async () => {
    const s = await signInOidc(h, 'GOOGLE', `dv-${randomUUID()}`, uniqueEmail('dv'));
    const attempt = acquireVoiceSlot(
      h.runtime.intakeStore,
      {
        id: randomUUID(),
        applicantId: s.applicantId,
        modality: 'WEBRTC_VOICE',
        language: 'en',
        disclosureSha256: copySha256('en', 'intake.voice.ai_banner'),
        storeAudio: false,
        profile: 'NO_AUDIO',
        consents: [],
      },
      { maxConcurrent: 25, slotTtlSeconds: 490 },
    );
    await expect(attempt).rejects.toBeInstanceOf(ApiError);
    await expect(attempt).rejects.toMatchObject({ code: 'PROFILE_COMPLETION_REQUIRED', status: 403 });

    const samples = fc.sample(
      fc.record({
        now: fc.date({
          min: new Date('2000-01-01T00:00:00Z'),
          max: new Date('2040-12-31T23:59:59Z'),
          noInvalidDate: true,
        }),
        offset: fc.integer({ min: -3, max: 3 }),
        leapAnchor: fc.boolean(),
      }),
      { numRuns: 1_000, seed: 20261129 },
    );
    const cases = samples.map(({ now, offset, leapAnchor }, i) => {
      // dobs clustered on the 18th-birthday boundary (incl. Feb 29 births)
      const y = now.getUTCFullYear() - 18;
      const base = leapAnchor
        ? Date.UTC(y - (y % 4), 1, 29)
        : Date.UTC(y, now.getUTCMonth(), now.getUTCDate());
      return {
        i,
        now: now.toISOString(),
        dob: new Date(base + offset * 86_400_000).toISOString().slice(0, 10),
      };
    });
    const { rows } = await sql<{ i: number; minor: boolean }>`
      SELECT c.i,
             NOT (c.dob::date <= ((c.now::timestamptz AT TIME ZONE 'UTC')::date - INTERVAL '18 years')) AS minor
        FROM jsonb_to_recordset(${JSON.stringify(cases)}::jsonb) AS c(i int, now text, dob text)`.execute(
      h.runtime.db,
    );
    expect(rows).toHaveLength(cases.length);
    const disagreements = rows.filter((r) => {
      const c = cases[r.i];
      return c === undefined || isMinor(c.dob, new Date(c.now)) !== r.minor;
    });
    expect(disagreements).toEqual([]);
  });
});
